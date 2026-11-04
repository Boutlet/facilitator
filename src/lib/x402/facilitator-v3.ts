import {
  decodeEventLog,
  hashDomain,
  type Hex,
  keccak256,
  parseAbi,
  toHex,
  verifyTypedData,
} from 'viem';

import type { PaymentAssetV3 } from './assets';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResult,
  VerifyResult,
} from './types';

export const routerV2Abi = parseAbi([
  'function VERSION() view returns (uint256)',
  'function REVENUE_POLICY() view returns (uint256)',
  'function token() view returns (address)',
  'function vault() view returns (address)',
  'function facilitators(address) view returns (bool)',
  'function usedPurchaseIds(bytes32) view returns (bool)',
  'function settlementNonce(bytes32 postId, bytes32 paywallKey, bytes32 purchaseId, bytes32 checkoutId, address creator, address payer, uint256 value, uint256 validAfter, uint256 validBefore) view returns (bytes32)',
  'function settle(bytes32 postId, bytes32 paywallKey, bytes32 purchaseId, bytes32 checkoutId, address creator, (address from,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s) auth)',
  'event Settled(bytes32 indexed postId,bytes32 indexed paywallKey,address indexed payer,bytes32 purchaseId,bytes32 checkoutId,address token,address creator,uint256 value,uint256 creatorAmount,uint256 curatorAmount,uint256 treasuryAmount,bool curationActive)',
]);
export const vaultV3Abi = parseAbi([
  'function VERSION() view returns (uint256)',
  'function REVENUE_POLICY() view returns (uint256)',
  'function RESERVE_RELEASE_DURATION() view returns (uint256)',
  'function paymentAssetConfigs(address) view returns (bool enabled)',
  'function routers(address) view returns (bool)',
  'function routerForToken(address) view returns (address)',
  'function usedCheckoutIds(bytes32) view returns (bool)',
]);
const tokenAbi = parseAbi([
  'function decimals() view returns (uint8)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address,bytes32) view returns (bool)',
]);
const receiveTypes = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;
const domainTypes = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
} as const;
const id32 = (id: string) => keccak256(toHex(id));
type Call = Record<string, unknown>;
export type V3Client = {
  readContract(call: Call): Promise<any>;
  getChainId(): Promise<number>;
  getBlock(args: Call): Promise<any>;
  getBlockNumber(): Promise<bigint>;
  getLogs(args: Call): Promise<any[]>;
  getTransactionReceipt(args: Call): Promise<any>;
  waitForTransactionReceipt(args: Call): Promise<any>;
  simulateContract(args: Call): Promise<any>;
  estimateContractGas(args: Call): Promise<bigint>;
  getGasPrice(): Promise<bigint>;
};
export type V3Context = {
  client: V3Client;
  vault: Hex;
  account: { address: Hex };
  send(call: Call): Promise<Hex>;
  reserveBudget(asset: PaymentAssetV3, cost: bigint): Promise<boolean>;
  onBroadcast?: (hash: Hex) => Promise<void>;
  pendingHash?: Hex;
};

function binding(req: PaymentRequirements) {
  const x = req.extra;
  if (!x?.postId || !x.paywallKey || !x.purchaseId || !x.checkoutId || !x.creator)
    throw new Error('missing_binding_fields');
  return [
    id32(x.postId),
    id32(x.paywallKey),
    id32(x.purchaseId),
    id32(x.checkoutId),
    x.creator,
  ] as const;
}
export function settlementCallV3(
  payload: PaymentPayload,
  req: PaymentRequirements,
  asset: PaymentAssetV3,
): Call {
  const a = payload.payload.authorization;
  const s = payload.payload.signature.slice(2);
  return {
    address: asset.routerAddress,
    abi: routerV2Abi,
    functionName: 'settle',
    args: [
      ...binding(req),
      {
        from: a.from,
        value: BigInt(a.value),
        validAfter: BigInt(a.validAfter),
        validBefore: BigInt(a.validBefore),
        nonce: a.nonce,
        v: parseInt(s.slice(128, 130), 16),
        r: `0x${s.slice(0, 64)}`,
        s: `0x${s.slice(64, 128)}`,
      },
    ],
  };
}

export async function verifyPaymentV3(
  payload: PaymentPayload,
  req: PaymentRequirements,
  asset: PaymentAssetV3,
  ctx: Pick<V3Context, 'client' | 'vault' | 'account'>,
): Promise<VerifyResult> {
  const invalid = (invalidReason: string) => ({ isValid: false, invalidReason });
  if (payload.x402Version !== 1) return invalid('unsupported_x402_version');
  if (payload.scheme !== 'exact' || req.scheme !== 'exact')
    return invalid('unsupported_scheme');
  if (payload.network !== 'giwa-sepolia' || req.network !== payload.network)
    return invalid('unsupported_network');
  if (!asset.enabled) return invalid('asset_disabled');
  const a = payload.payload.authorization;
  if (
    req.asset.toLowerCase() !== asset.address ||
    req.payTo.toLowerCase() !== asset.routerAddress ||
    a.to.toLowerCase() !== asset.routerAddress
  )
    return invalid('asset_router_mismatch');
  if (!/^0x[0-9a-fA-F]{130}$/.test(payload.payload.signature))
    return invalid('invalid_signature');
  let b: ReturnType<typeof binding>;
  try {
    b = binding(req);
  } catch {
    return invalid('missing_binding_fields');
  }
  if (
    [a.value, a.validAfter, a.validBefore, req.maxAmountRequired].some(
      (s) => !/^[0-9]+$/.test(s) || BigInt(s) >= 2n ** 256n,
    )
  )
    return invalid('invalid_amount');
  const value = BigInt(a.value);
  if (value !== BigInt(req.maxAmountRequired) || value < asset.minPaymentAtomic)
    return invalid('amount_mismatch');
  if (req.extra.name !== asset.eip712Name || req.extra.version !== asset.eip712Version)
    return invalid('domain_mismatch');
  const domain = {
    name: asset.eip712Name,
    version: asset.eip712Version,
    chainId: 91342,
    verifyingContract: asset.address,
  };
  const read = (
    address: Hex,
    abi: readonly unknown[],
    functionName: string,
    args?: unknown[],
  ) => ctx.client.readContract({ address, abi, functionName, args });
  const [
    chainId,
    block,
    token,
    vault,
    version,
    allowed,
    enabled,
    registered,
    decimals,
    domainSeparator,
    used,
    purchaseUsed,
    checkoutUsed,
    balance,
    nonce,
    routerVersion,
    facilitatorAllowed,
    routerPolicy,
    vaultPolicy,
    reserveDuration,
  ] = await Promise.all([
    ctx.client.getChainId(),
    ctx.client.getBlock({ blockTag: 'latest' }),
    read(asset.routerAddress, routerV2Abi, 'token'),
    read(asset.routerAddress, routerV2Abi, 'vault'),
    read(ctx.vault, vaultV3Abi, 'VERSION'),
    read(ctx.vault, vaultV3Abi, 'routers', [asset.routerAddress]),
    read(ctx.vault, vaultV3Abi, 'paymentAssetConfigs', [asset.address]),
    read(ctx.vault, vaultV3Abi, 'routerForToken', [asset.address]),
    read(asset.address, tokenAbi, 'decimals'),
    read(asset.address, tokenAbi, 'DOMAIN_SEPARATOR'),
    read(asset.address, tokenAbi, 'authorizationState', [a.from, a.nonce]),
    read(asset.routerAddress, routerV2Abi, 'usedPurchaseIds', [b[2]]),
    read(ctx.vault, vaultV3Abi, 'usedCheckoutIds', [b[3]]),
    read(asset.address, tokenAbi, 'balanceOf', [a.from]),
    read(asset.routerAddress, routerV2Abi, 'settlementNonce', [
      ...b,
      a.from,
      value,
      BigInt(a.validAfter),
      BigInt(a.validBefore),
    ]),
    read(asset.routerAddress, routerV2Abi, 'VERSION'),
    read(asset.routerAddress, routerV2Abi, 'facilitators', [ctx.account.address]),
    read(asset.routerAddress, routerV2Abi, 'REVENUE_POLICY').catch(() => 0n),
    read(ctx.vault, vaultV3Abi, 'REVENUE_POLICY').catch(() => 0n),
    read(ctx.vault, vaultV3Abi, 'RESERVE_RELEASE_DURATION').catch(() => 0n),
  ]);
  if (
    chainId !== 91342 ||
    token.toLowerCase() !== asset.address ||
    vault.toLowerCase() !== ctx.vault.toLowerCase() ||
    BigInt(version) !== 3n ||
    BigInt(routerVersion) !== 2n ||
    BigInt(routerPolicy ?? 0) !== 2n ||
    BigInt(vaultPolicy ?? 0) !== 2n ||
    BigInt(reserveDuration ?? 0) !== 604800n ||
    !facilitatorAllowed ||
    !allowed ||
    registered.toLowerCase() !== asset.routerAddress
  )
    return invalid('deployment_mismatch');
  if (!enabled) return invalid('asset_disabled');
  if (
    Number(decimals) !== asset.decimals ||
    domainSeparator.toLowerCase() !==
      hashDomain({
        domain: { ...domain, chainId: 91342n },
        types: domainTypes,
      }).toLowerCase()
  )
    return invalid('domain_mismatch');
  if (nonce.toLowerCase() !== a.nonce.toLowerCase())
    return invalid('invalid_settlement_nonce');
  if (
    !(await verifyTypedData({
      address: a.from,
      domain,
      types: receiveTypes,
      primaryType: 'ReceiveWithAuthorization',
      message: {
        ...a,
        value,
        validAfter: BigInt(a.validAfter),
        validBefore: BigInt(a.validBefore),
      },
      signature: payload.payload.signature,
    }))
  )
    return invalid('invalid_signature');
  if (used) return invalid('nonce_already_used');
  if (purchaseUsed || checkoutUsed) return invalid('purchase_already_settled');
  const now = BigInt(block.timestamp);
  if (now <= BigInt(a.validAfter)) return invalid('authorization_not_yet_valid');
  if (now + 6n >= BigInt(a.validBefore)) return invalid('authorization_expired');
  const timeout = Math.min(req.maxTimeoutSeconds ?? 300, 3600);
  if (
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    BigInt(a.validBefore) - now > BigInt(timeout)
  )
    return invalid('validity_window_too_long');
  if (BigInt(balance) < value) return invalid('insufficient_balance');
  return { isValid: true, payer: a.from };
}

export function matchesSettlementV3(
  log: any,
  payload: PaymentPayload,
  req: PaymentRequirements,
  asset: PaymentAssetV3,
): boolean {
  if (log.address?.toLowerCase() !== asset.routerAddress) return false;
  try {
    const decoded = log.args
      ? log
      : decodeEventLog({ abi: routerV2Abi, data: log.data, topics: log.topics });
    if (decoded.eventName !== 'Settled') return false;
    const a = decoded.args;
    const b = binding(req);
    const value = BigInt(req.maxAmountRequired);
    const creatorAmount = (value * 9000n) / 10000n;
    const curatorAmount = (value * 700n) / 10000n;
    return (
      a.postId === b[0] &&
      a.paywallKey === b[1] &&
      a.purchaseId === b[2] &&
      a.checkoutId === b[3] &&
      a.payer.toLowerCase() === payload.payload.authorization.from.toLowerCase() &&
      a.creator.toLowerCase() === b[4].toLowerCase() &&
      a.token.toLowerCase() === asset.address &&
      BigInt(a.value) === value &&
      BigInt(a.creatorAmount) === creatorAmount &&
      BigInt(a.curatorAmount) === curatorAmount &&
      BigInt(a.treasuryAmount) === value - creatorAmount - curatorAmount
    );
  } catch {
    return false;
  }
}

export async function settlePaymentV3(
  payload: PaymentPayload,
  req: PaymentRequirements,
  asset: PaymentAssetV3,
  ctx: V3Context,
): Promise<SettleResult> {
  const base = { network: 'giwa-sepolia', payer: payload.payload.authorization.from };
  const resultForReceipt = (receipt: any, hash: Hex): SettleResult => ({
    ...base,
    transaction: hash,
    success:
      receipt.status === 'success' &&
      receipt.logs.some((l: any) => matchesSettlementV3(l, payload, req, asset)),
    ...(receipt.status !== 'success'
      ? { errorReason: 'transaction_reverted' }
      : !receipt.logs.some((l: any) => matchesSettlementV3(l, payload, req, asset))
        ? { errorReason: 'settlement_event_mismatch' }
        : {}),
  });
  if (ctx.pendingHash) {
    try {
      return resultForReceipt(
        await ctx.client.getTransactionReceipt({ hash: ctx.pendingHash }),
        ctx.pendingHash,
      );
    } catch {
      return {
        ...base,
        success: false,
        errorReason: 'settlement_pending',
        transaction: ctx.pendingHash,
      };
    }
  }
  const check = await verifyPaymentV3(payload, req, asset, ctx);
  if (!check.isValid) {
    if (
      check.invalidReason === 'nonce_already_used' ||
      check.invalidReason === 'purchase_already_settled'
    ) {
      const head = await ctx.client.getBlockNumber();
      const start = head > 1000n ? head - 1000n : 0n;
      for (let from = head; from >= start; ) {
        const low = from - 99n > start ? from - 99n : start;
        const logs = await ctx.client.getLogs({
          address: asset.routerAddress,
          fromBlock: low,
          toBlock: from,
        });
        const hit = logs.find((l) => matchesSettlementV3(l, payload, req, asset));
        if (hit) return { ...base, success: true, transaction: hit.transactionHash };
        if (low === start) break;
        from = low - 1n;
      }
    }
    return { ...base, success: false, errorReason: check.invalidReason };
  }
  const call = { ...settlementCallV3(payload, req, asset), account: ctx.account };
  await ctx.client.simulateContract(call);
  const estimated = await ctx.client.estimateContractGas(call);
  const gas = (estimated * 120n + 99n) / 100n;
  const gasPrice = await ctx.client.getGasPrice();
  if (gas > asset.maxGas || gasPrice > asset.maxFeePerGasWei)
    return { ...base, success: false, errorReason: 'gas_policy_exceeded' };
  if (!(await ctx.reserveBudget(asset, gas * gasPrice)))
    return { ...base, success: false, errorReason: 'gas_budget_exhausted' };
  const hash = await ctx.send({ ...call, gas, gasPrice });
  try {
    await ctx.onBroadcast?.(hash);
    return resultForReceipt(
      await ctx.client.waitForTransactionReceipt({ hash, timeout: 60_000 }),
      hash,
    );
  } catch {
    return {
      ...base,
      success: false,
      errorReason: 'settlement_pending',
      transaction: hash,
    };
  }
}
