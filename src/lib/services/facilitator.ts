import {
  type Address,
  decodeEventLog,
  hashDomain,
  type Hex,
  keccak256,
  verifyTypedData,
} from 'viem';

import {
  type ServiceDeposit,
  serviceDepositCall,
  serviceDepositNonce,
  serviceDepositTypedData,
  serviceEscrowAbi,
  type ServiceRail,
  serviceRouterAbi,
  type ServiceTerms,
  serviceTermsHash,
  serviceTokenAbi,
} from './protocol';

type Call = Record<string, unknown>;
export type ServiceChain = {
  getChainId(): Promise<number>;
  getBlock(call: Call): Promise<any>;
  getBlockNumber(): Promise<bigint>;
  readContract(call: Call): Promise<any>;
  simulateContract(call: Call): Promise<any>;
  getTransactionReceipt(call: Call): Promise<any>;
};
export type ServiceTransaction = {
  payloadHash: Hex;
  termsBindingHash: Hex;
  transaction: Hex;
  rawTransaction: Hex;
};
export type ServiceContext = {
  rail: ServiceRail;
  client: ServiceChain;
  relayer: Address;
  confirmations: number;
  load(orderId: Hex): Promise<ServiceTransaction | null>;
  // Must atomically journal raw bytes before returning. Concurrent callers reuse the recorded transaction.
  prepareAndPersist(
    deposit: ServiceDeposit,
    payloadHash: Hex,
  ): Promise<ServiceTransaction>;
  broadcast(rawTransaction: Hex): Promise<Hex>;
};
export type ServiceSettlementResult = {
  success: boolean;
  state: 'CONFIRMED' | 'PENDING' | 'UNKNOWN' | 'REVERTED' | 'NOT_FOUND';
  transaction?: Hex;
  blockNumber?: string;
  blockHash?: Hex;
  blockTimestamp?: string;
  error?: string;
};
const sameAddress = (left: string, right: string) =>
  left.toLowerCase() === right.toLowerCase();
export function servicePayloadHash(deposit: ServiceDeposit, rail: ServiceRail): Hex {
  // Nonce binds every economic field and time window; signature variations cannot create a new payment.
  return serviceDepositNonce(
    rail,
    deposit.terms,
    deposit.authorization.validAfter,
    deposit.authorization.validBefore,
  );
}

export async function verifyServiceDeposit(
  deposit: ServiceDeposit,
  ctx: ServiceContext,
): Promise<{ isValid: boolean; error?: string }> {
  const { rail, client } = ctx;
  try {
    if ((await client.getChainId()) !== rail.chainId)
      return { isValid: false, error: 'SERVICE_CHAIN_MISMATCH' };
    const block = await client.getBlock({ blockTag: 'latest' });
    const now = BigInt(block.timestamp);
    const auth = deposit.authorization;
    if (
      auth.validAfter >= now ||
      auth.validBefore <= now ||
      auth.validBefore - auth.validAfter > 600n
    )
      return { isValid: false, error: 'SERVICE_AUTHORIZATION_EXPIRED_OR_INVALID' };
    if (
      serviceDepositNonce(
        rail,
        deposit.terms,
        auth.validAfter,
        auth.validBefore,
      ).toLowerCase() !== auth.nonce.toLowerCase()
    )
      return { isValid: false, error: 'SERVICE_NONCE_MISMATCH' };
    const [token, router, roles, paused, vault, trusted, version, domain, balance, used] =
      await Promise.all([
        client.readContract({
          address: rail.escrow,
          abi: serviceEscrowAbi,
          functionName: 'token',
        }),
        client.readContract({
          address: rail.escrow,
          abi: serviceEscrowAbi,
          functionName: 'router',
        }),
        client.readContract({
          address: rail.escrow,
          abi: serviceEscrowAbi,
          functionName: 'operatorRoles',
          args: [ctx.relayer],
        }),
        client.readContract({
          address: rail.escrow,
          abi: serviceEscrowAbi,
          functionName: 'depositsPaused',
        }),
        client.readContract({
          address: rail.router,
          abi: serviceRouterAbi,
          functionName: 'vault',
        }),
        client.readContract({
          address: rail.router,
          abi: serviceRouterAbi,
          functionName: 'serviceEscrows',
          args: [rail.escrow],
        }),
        client.readContract({
          address: rail.router,
          abi: serviceRouterAbi,
          functionName: 'SERVICE_EXTENSION_VERSION',
        }),
        client.readContract({
          address: rail.token,
          abi: serviceTokenAbi,
          functionName: 'DOMAIN_SEPARATOR',
        }),
        client.readContract({
          address: rail.token,
          abi: serviceTokenAbi,
          functionName: 'balanceOf',
          args: [deposit.terms.payer],
        }),
        client.readContract({
          address: rail.token,
          abi: serviceTokenAbi,
          functionName: 'authorizationState',
          args: [deposit.terms.payer, auth.nonce],
        }),
      ]);
    if (
      !sameAddress(token, rail.token) ||
      !sameAddress(router, rail.router) ||
      !sameAddress(vault, rail.vault) ||
      BigInt(version) !== 1n ||
      !trusted ||
      (Number(roles) & 1) === 0 ||
      paused
    )
      return { isValid: false, error: 'SERVICE_RAIL_UNAVAILABLE' };
    const typed = serviceDepositTypedData(rail, deposit);
    const expectedDomain = hashDomain({
      domain: { ...typed.domain, chainId: BigInt(typed.domain.chainId) },
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
      },
    });
    if (domain.toLowerCase() !== expectedDomain.toLowerCase())
      return { isValid: false, error: 'SERVICE_TOKEN_DOMAIN_MISMATCH' };
    if (used) return { isValid: false, error: 'SERVICE_AUTHORIZATION_USED' };
    if (BigInt(balance) < deposit.terms.amount)
      return { isValid: false, error: 'SERVICE_INSUFFICIENT_BALANCE' };
    if (
      !(await verifyTypedData({
        ...typed,
        address: deposit.terms.payer,
        signature: auth.signature,
      }))
    )
      return { isValid: false, error: 'SERVICE_INVALID_SIGNATURE' };
    await client.simulateContract({
      ...serviceDepositCall(rail, deposit),
      account: ctx.relayer,
    });
    return { isValid: true };
  } catch {
    // Never reflect RPC errors, authorization bytes or provider credentials in the public error surface.
    return { isValid: false, error: 'SERVICE_VERIFICATION_UNAVAILABLE' };
  }
}

export function matchesServiceDeposit(
  log: any,
  terms: ServiceTerms,
  escrow: Address,
): boolean {
  if (!log?.address || !sameAddress(log.address, escrow)) return false;
  try {
    const event = decodeEventLog({
      abi: serviceEscrowAbi,
      data: log.data,
      topics: log.topics,
      eventName: 'Deposited',
    });
    const args = event.args;
    return (
      args.orderId === terms.orderId &&
      args.sliceId === terms.sliceId &&
      args.termsHash === terms.termsHash &&
      sameAddress(args.payer, terms.payer) &&
      args.amount === terms.amount &&
      args.refundWindowSeconds === terms.refundWindowSeconds
    );
  } catch {
    return false;
  }
}

export async function reconcileServiceDeposit(
  terms: ServiceTerms,
  ctx: ServiceContext,
  suppliedHash?: Hex,
): Promise<ServiceSettlementResult> {
  const saved = await ctx.load(terms.orderId);
  if (saved && saved.termsBindingHash !== serviceTermsHash(terms))
    return { success: false, state: 'UNKNOWN', error: 'SERVICE_ORDER_BINDING_MISMATCH' };
  if (
    saved &&
    suppliedHash &&
    saved.transaction.toLowerCase() !== suppliedHash.toLowerCase()
  )
    return { success: false, state: 'UNKNOWN', error: 'SERVICE_TRANSACTION_MISMATCH' };
  const transaction = saved?.transaction ?? suppliedHash;
  try {
    if ((await ctx.client.getChainId()) !== ctx.rail.chainId)
      return { success: false, state: 'UNKNOWN', error: 'SERVICE_CHAIN_MISMATCH' };
    const order = await ctx.client.readContract({
      address: ctx.rail.escrow,
      abi: serviceEscrowAbi,
      functionName: 'getOrder',
      args: [terms.orderId],
    });
    if (
      Number(order.status) !== 0 &&
      serviceTermsHash(order.terms) !== serviceTermsHash(terms)
    )
      return {
        success: false,
        state: 'UNKNOWN',
        transaction,
        error: 'SERVICE_ORDER_BINDING_MISMATCH',
      };
    if (!transaction)
      return Number(order.status) === 0
        ? { success: false, state: 'NOT_FOUND' }
        : { success: false, state: 'UNKNOWN', error: 'SERVICE_DEPOSIT_RECEIPT_REQUIRED' };
    let receipt: any;
    try {
      receipt = await ctx.client.getTransactionReceipt({ hash: transaction });
    } catch (error: any) {
      if (error?.name === 'TransactionReceiptNotFoundError' && saved?.rawTransaction) {
        // Reconciliation also resumes a crash after durable signing but before network submission.
        try {
          await ctx.broadcast(saved.rawTransaction);
        } catch {
          /* pending/unknown stays non-final */
        }
      }
      return {
        success: false,
        state: error?.name === 'TransactionReceiptNotFoundError' ? 'PENDING' : 'UNKNOWN',
        transaction,
      };
    }
    const [head, canonical] = await Promise.all([
      ctx.client.getBlockNumber(),
      ctx.client.getBlock({ blockNumber: receipt.blockNumber }),
    ]);
    if (!canonical || canonical.hash !== receipt.blockHash)
      return { success: false, state: 'PENDING', transaction };
    const deepEnough = head >= receipt.blockNumber + BigInt(ctx.confirmations);
    if (receipt.status === 'reverted') {
      if (!deepEnough) return { success: false, state: 'PENDING', transaction };
      return {
        success: false,
        state: 'REVERTED',
        transaction,
        blockNumber: String(receipt.blockNumber),
        error: 'SERVICE_DEPOSIT_REVERTED',
      };
    }
    if (
      receipt.status !== 'success' ||
      Number(order.status) === 0 ||
      !receipt.logs.some((log: any) => matchesServiceDeposit(log, terms, ctx.rail.escrow))
    )
      return {
        success: false,
        state: 'UNKNOWN',
        transaction,
        error: 'SERVICE_DEPOSIT_EVENT_MISMATCH',
      };
    return {
      success: deepEnough,
      state: deepEnough ? 'CONFIRMED' : 'PENDING',
      transaction,
      blockNumber: String(receipt.blockNumber),
      blockHash: canonical.hash,
      blockTimestamp: String(canonical.timestamp),
    };
  } catch {
    return {
      success: false,
      state: 'UNKNOWN',
      transaction,
      error: 'SERVICE_RECONCILIATION_UNAVAILABLE',
    };
  }
}

export async function settleServiceDeposit(
  deposit: ServiceDeposit,
  ctx: ServiceContext,
): Promise<ServiceSettlementResult> {
  const payloadHash = servicePayloadHash(deposit, ctx.rail);
  let saved = await ctx.load(deposit.terms.orderId);
  if (saved && saved.payloadHash !== payloadHash)
    return { success: false, state: 'UNKNOWN', error: 'SERVICE_ORDER_PAYLOAD_CONFLICT' };
  const prior = await reconcileServiceDeposit(deposit.terms, ctx);
  if (
    prior.state === 'CONFIRMED' ||
    prior.state === 'REVERTED' ||
    prior.state === 'UNKNOWN'
  )
    return prior;
  if (!saved) {
    const verified = await verifyServiceDeposit(deposit, ctx);
    if (!verified.isValid)
      return { success: false, state: 'NOT_FOUND', error: verified.error };
    saved = await ctx.prepareAndPersist(deposit, payloadHash);
    if (
      saved.payloadHash !== payloadHash ||
      keccak256(saved.rawTransaction) !== saved.transaction
    )
      return { success: false, state: 'UNKNOWN', error: 'SERVICE_JOURNAL_CONFLICT' };
  }
  // Never create a new transaction after an ambiguous broadcast. Replay only the durably journalled bytes.
  try {
    await ctx.broadcast(saved.rawTransaction);
  } catch {
    /* receipt/recovery decides, not transport success */
  }
  return reconcileServiceDeposit(deposit.terms, ctx);
}
