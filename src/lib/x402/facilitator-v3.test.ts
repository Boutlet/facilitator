import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashDomain, type Hex, keccak256, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { parsePaymentAssetsV3 } from './assets';
import {
  matchesSettlementV3,
  settlePaymentV3,
  type V3Client,
  verifyPaymentV3,
} from './facilitator-v3';
import type { PaymentPayload, PaymentRequirements } from './types';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;
const account = privateKeyToAccount(`0x${'1'.padStart(64, '0')}`);
const rawAsset = {
  symbol: 'BOUT',
  address: address(2),
  routerAddress: address(3),
  routerVersion: 2,
  enabled: true,
  decimals: 18,
  eip712Name: 'BOUT',
  eip712Version: '1',
  minPaymentAtomic: '1',
  maxGas: '500000',
  maxFeePerGasWei: '10000000000',
  dailyGasBudgetWei: '1000000000000000000',
};
const asset = parsePaymentAssetsV3(JSON.stringify([rawAsset]))[0];
const vault = address(4);
const domain = {
  name: 'BOUT',
  version: '1',
  chainId: 91342,
  verifyingContract: asset.address,
};
const domainTypes = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
} as const;
const types = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;
const id = (x: string) => keccak256(toHex(x));
async function fixture() {
  const authorization = {
    from: account.address,
    to: asset.routerAddress,
    value: '100000000000000000000',
    validAfter: '99',
    validBefore: '300',
    nonce: id('nonce'),
  };
  const signature = await account.signTypedData({
    domain,
    types,
    primaryType: 'ReceiveWithAuthorization',
    message: {
      ...authorization,
      value: BigInt(authorization.value),
      validAfter: 99n,
      validBefore: 300n,
    },
  });
  const payload: PaymentPayload = {
    x402Version: 1,
    scheme: 'exact',
    network: 'giwa-sepolia',
    payload: { authorization, signature },
  };
  const req: PaymentRequirements = {
    scheme: 'exact',
    network: 'giwa-sepolia',
    asset: asset.address,
    payTo: asset.routerAddress,
    maxAmountRequired: authorization.value,
    extra: {
      name: 'BOUT',
      version: '1',
      postId: 'post',
      paywallKey: 'wall',
      purchaseId: 'attempt',
      checkoutId: 'checkout',
      creator: address(5),
    },
  };
  const log = {
    address: asset.routerAddress,
    eventName: 'Settled',
    transactionHash: id('tx'),
    args: {
      postId: id('post'),
      paywallKey: id('wall'),
      purchaseId: id('attempt'),
      checkoutId: id('checkout'),
      token: asset.address,
      payer: account.address,
      creator: address(5),
      value: BigInt(authorization.value),
      creatorAmount: 90n * 10n ** 18n,
      curatorAmount: 7n * 10n ** 18n,
      treasuryAmount: 3n * 10n ** 18n,
      curationActive: false,
    },
  };
  const reads: Record<string, any> = {
    token: asset.address,
    vault,
    VERSION: 3n,
    routerVersion: 2n,
    REVENUE_POLICY: 2n,
    RESERVE_RELEASE_DURATION: 604800n,
    facilitators: true,
    routers: true,
    paymentAssetConfigs: true,
    routerForToken: asset.routerAddress,
    decimals: 18,
    DOMAIN_SEPARATOR: hashDomain({
      domain: { ...domain, chainId: 91342n },
      types: domainTypes,
    }),
    authorizationState: false,
    usedPurchaseIds: false,
    usedCheckoutIds: false,
    balanceOf: 1000n * 10n ** 18n,
    settlementNonce: authorization.nonce,
  };
  let sends = 0;
  const client: V3Client = {
    readContract: async (c) =>
      reads[
        c.functionName === 'VERSION' && c.address === asset.routerAddress
          ? 'routerVersion'
          : String(c.functionName)
      ],
    getChainId: async () => 91342,
    getBlock: async () => ({ timestamp: 100n }),
    getBlockNumber: async () => 100n,
    getLogs: async () => [log],
    getTransactionReceipt: async () => ({ status: 'success', logs: [log] }),
    waitForTransactionReceipt: async () => ({ status: 'success', logs: [log] }),
    simulateContract: async () => ({}),
    estimateContractGas: async () => 100000n,
    getGasPrice: async () => 1000000000n,
  };
  const ctx = {
    client,
    vault,
    account,
    send: async () => {
      sends++;
      return id('tx');
    },
    reserveBudget: async () => true,
  };
  return { payload, req, ctx, reads, log, sends: () => sends };
}
test('100 BOUT payment verifies and settles with full token binding', async () => {
  const f = await fixture();
  assert.equal((await verifyPaymentV3(f.payload, f.req, asset, f.ctx)).isValid, true);
  assert.equal((await settlePaymentV3(f.payload, f.req, asset, f.ctx)).success, true);
  assert.equal(f.sends(), 1);
});
test('inactive curation keeps 90/7/3 and treasury receives atomic rounding remainder', async () => {
  const f = await fixture();
  assert.equal(f.log.args.curationActive, false);
  assert.equal(matchesSettlementV3(f.log, f.payload, f.req, asset), true);
  const req = { ...f.req, maxAmountRequired: '101' };
  const log = {
    ...f.log,
    args: {
      ...f.log.args,
      value: 101n,
      creatorAmount: 90n,
      curatorAmount: 7n,
      treasuryAmount: 4n,
    },
  };
  assert.equal(matchesSettlementV3(log, f.payload, req, asset), true);
  assert.equal(
    matchesSettlementV3(
      { ...log, args: { ...log.args, treasuryAmount: 3n } },
      f.payload,
      req,
      asset,
    ),
    false,
  );
});
test('unreleased V3 deployments without policy getters cannot submit a payment', async () => {
  const f = await fixture();
  const read = f.ctx.client.readContract;
  f.ctx.client.readContract = async (call) => {
    if (call.functionName === 'REVENUE_POLICY') throw Error('unknown function');
    return read(call);
  };
  assert.equal(
    (await settlePaymentV3(f.payload, f.req, asset, f.ctx)).errorReason,
    'deployment_mismatch',
  );
  assert.equal(f.sends(), 0);
});
test('onchain delisting, mismatched domain, chain, router and short funds fail closed', async () => {
  for (const [field, value, reason] of [
    ['routerVersion', 1n, 'deployment_mismatch'],
    ['REVENUE_POLICY', 1n, 'deployment_mismatch'],
    ['RESERVE_RELEASE_DURATION', 86400n, 'deployment_mismatch'],
    ['facilitators', false, 'deployment_mismatch'],
    ['paymentAssetConfigs', false, 'asset_disabled'],
    ['DOMAIN_SEPARATOR', id('wrong'), 'domain_mismatch'],
    ['routerForToken', address(9), 'deployment_mismatch'],
    ['balanceOf', 1n, 'insufficient_balance'],
  ] as const) {
    const f = await fixture();
    f.reads[field] = value;
    assert.equal(
      (await verifyPaymentV3(f.payload, f.req, asset, f.ctx)).invalidReason,
      reason,
    );
  }
});
test('checkout is required and recovery rejects a different asset, amount or attempt', async () => {
  const f = await fixture();
  for (const patch of [
    { token: address(9) },
    { value: 1n },
    { checkoutId: id('other') },
    { purchaseId: id('other') },
    { creator: address(9) },
    { creatorAmount: 97n * 10n ** 18n, curatorAmount: 0n },
    { treasuryAmount: 0n },
  ])
    assert.equal(
      matchesSettlementV3(
        { ...f.log, args: { ...f.log.args, ...patch } },
        f.payload,
        f.req,
        asset,
      ),
      false,
    );
  delete f.req.extra.checkoutId;
  assert.equal(
    (await verifyPaymentV3(f.payload, f.req, asset, f.ctx)).invalidReason,
    'missing_binding_fields',
  );
});
test('used authorization recovers matching receipt without another broadcast', async () => {
  const f = await fixture();
  f.reads.authorizationState = true;
  assert.equal((await settlePaymentV3(f.payload, f.req, asset, f.ctx)).success, true);
  assert.equal(f.sends(), 0);
});
test('gas ceilings and sponsor budget prevent submission', async () => {
  const f = await fixture();
  f.ctx.client.getGasPrice = async () => asset.maxFeePerGasWei + 1n;
  assert.equal(
    (await settlePaymentV3(f.payload, f.req, asset, f.ctx)).errorReason,
    'gas_policy_exceeded',
  );
  assert.equal(f.sends(), 0);
  f.ctx.client.getGasPrice = async () => 1n;
  f.ctx.reserveBudget = async () => false;
  assert.equal(
    (await settlePaymentV3(f.payload, f.req, asset, f.ctx)).errorReason,
    'gas_budget_exhausted',
  );
  assert.equal(f.sends(), 0);
});
test('broadcast timeouts preserve hash; retry polls known hash and never resubmits', async () => {
  const f = await fixture();
  f.ctx.client.waitForTransactionReceipt = async () => {
    throw Error('timeout');
  };
  let stored: Hex | undefined;
  const pending = await settlePaymentV3(f.payload, f.req, asset, {
    ...f.ctx,
    onBroadcast: async (h) => {
      stored = h;
    },
  });
  assert.equal(pending.errorReason, 'settlement_pending');
  assert.equal(stored, pending.transaction);
  assert.equal(
    (await settlePaymentV3(f.payload, f.req, asset, { ...f.ctx, pendingHash: stored }))
      .success,
    true,
  );
  assert.equal(f.sends(), 1);
});
test('asset policy rejects duplicate rails and unsafe integer budgets', () => {
  assert.throws(
    () => parsePaymentAssetsV3(JSON.stringify([rawAsset, rawAsset])),
    /Duplicate/,
  );
  assert.throws(
    () => parsePaymentAssetsV3(JSON.stringify([{ ...rawAsset, maxGas: 500000 }])),
    /decimal string/,
  );
  assert.throws(
    () => parsePaymentAssetsV3(JSON.stringify([{ ...rawAsset, decimals: 78 }])),
    /metadata/,
  );
});
