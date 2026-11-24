import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  hashDomain,
  type Hex,
  keccak256,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  reconcileServiceDeposit,
  type ServiceContext,
  type ServiceTransaction,
  settleServiceDeposit,
  verifyServiceDeposit,
} from './facilitator';
import {
  parseServiceTerms,
  type ServiceDeposit,
  serviceDepositNonce,
  serviceDepositTypedData,
  serviceEscrowAbi,
  type ServiceRail,
  serviceTermsHash,
} from './protocol';

const address = (value: number) => `0x${value.toString(16).padStart(40, '0')}` as Address;
const id = (value: string) => keccak256(toHex(value));
const rail: ServiceRail = {
  chainId: 91342,
  escrow: address(10),
  token: address(11),
  router: address(12),
  vault: address(13),
  tokenName: 'BOUT',
  tokenVersion: '1',
};
const payer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const raw = '0x010203' as Hex;
async function fixture() {
  const deposit: ServiceDeposit = {
    terms: {
      orderId: id('order'),
      sliceId: id('slice'),
      termsHash: id('terms'),
      anchorPostId: id('anchor'),
      payer: payer.address,
      seller: address(20),
      treasury: address(21),
      amount: 1000n,
      refundWindowSeconds: 604800,
    },
    authorization: {
      validAfter: 999n,
      validBefore: 1179n,
      nonce: id('placeholder'),
      signature: '0x',
    },
  };
  deposit.authorization.nonce = serviceDepositNonce(rail, deposit.terms, 999n, 1179n);
  deposit.authorization.signature = await payer.signTypedData(
    serviceDepositTypedData(rail, deposit),
  );
  let saved: ServiceTransaction | null = null;
  let order = { terms: deposit.terms, status: 0 };
  let broadcastCount = 0;
  let preparedCount = 0;
  const log = {
    address: rail.escrow,
    topics: encodeEventTopics({
      abi: serviceEscrowAbi,
      eventName: 'Deposited',
      args: {
        orderId: deposit.terms.orderId,
        sliceId: deposit.terms.sliceId,
        payer: deposit.terms.payer,
      },
    }),
    data: encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint32' }],
      [deposit.terms.termsHash, deposit.terms.amount, deposit.terms.refundWindowSeconds],
    ),
  };
  let receipt: any = null;
  const ctx: ServiceContext = {
    rail,
    relayer: address(30),
    confirmations: 2,
    client: {
      getChainId: async () => rail.chainId,
      getBlock: async () => ({ timestamp: 1000n, hash: id('block') }),
      getBlockNumber: async () => 102n,
      readContract: async ({ functionName }) => {
        switch (functionName) {
          case 'token':
            return rail.token;
          case 'router':
            return rail.router;
          case 'vault':
            return rail.vault;
          case 'operatorRoles':
            return 1;
          case 'depositsPaused':
            return false;
          case 'serviceEscrows':
            return true;
          case 'SERVICE_EXTENSION_VERSION':
            return 1n;
          case 'balanceOf':
            return 10000n;
          case 'authorizationState':
            return false;
          case 'getOrder':
            return order;
          case 'DOMAIN_SEPARATOR':
            return hashDomain({
              domain: {
                ...serviceDepositTypedData(rail, deposit).domain,
                chainId: 91342n,
              },
              types: {
                EIP712Domain: [
                  { name: 'name', type: 'string' },
                  { name: 'version', type: 'string' },
                  { name: 'chainId', type: 'uint256' },
                  { name: 'verifyingContract', type: 'address' },
                ],
              },
            });
        }
        throw new Error(`unexpected ${functionName}`);
      },
      simulateContract: async () => ({}),
      getTransactionReceipt: async () => {
        if (!receipt)
          throw Object.assign(new Error('not found'), {
            name: 'TransactionReceiptNotFoundError',
          });
        return receipt;
      },
    },
    load: async () => saved,
    prepareAndPersist: async (_deposit, payloadHash) => {
      preparedCount++;
      saved = {
        payloadHash,
        termsBindingHash: serviceTermsHash(deposit.terms),
        transaction: keccak256(raw),
        rawTransaction: raw,
      };
      return saved;
    },
    broadcast: async () => {
      assert.ok(saved, 'raw transaction must already be durable before broadcast');
      broadcastCount++;
      order = { ...order, status: 1 };
      receipt = {
        status: 'success',
        blockNumber: 100n,
        blockHash: id('block'),
        logs: [log],
      };
      return saved!.transaction;
    },
  };
  return {
    deposit,
    ctx,
    log,
    counts: () => ({ broadcastCount, preparedCount }),
    setReceipt: (value: any) => {
      receipt = value;
    },
    setSaved: (value: ServiceTransaction) => {
      saved = value;
    },
    setOrder: (value: any) => {
      order = value;
    },
  };
}
test('service deposit verifies the buyer signature and immutable seven-day terms', async () => {
  const { deposit, ctx } = await fixture();
  assert.deepEqual(await verifyServiceDeposit(deposit, ctx), { isValid: true });
});
test('economic recipient mutation is rejected before submission', async () => {
  const { deposit, ctx } = await fixture();
  deposit.terms.seller = address(99);
  assert.equal(
    (await verifyServiceDeposit(deposit, ctx)).error,
    'SERVICE_NONCE_MISMATCH',
  );
});
test('wrong token domain cannot be signed as BOUT', async () => {
  const { deposit, ctx } = await fixture();
  const read = ctx.client.readContract;
  ctx.client.readContract = async (call) =>
    call.functionName === 'DOMAIN_SEPARATOR' ? id('other-domain') : read(call);
  assert.equal(
    (await verifyServiceDeposit(deposit, ctx)).error,
    'SERVICE_TOKEN_DOMAIN_MISMATCH',
  );
});
test('expired and overly long buyer authorizations fail closed', async () => {
  const { deposit, ctx } = await fixture();
  deposit.authorization.validBefore = 1000n;
  assert.equal((await verifyServiceDeposit(deposit, ctx)).isValid, false);
  deposit.authorization.validBefore = 2000n;
  assert.equal((await verifyServiceDeposit(deposit, ctx)).isValid, false);
});
test('custody journal precedes broadcast; repeated settlement never charges twice', async () => {
  const { deposit, ctx, counts } = await fixture();
  assert.equal((await settleServiceDeposit(deposit, ctx)).state, 'CONFIRMED');
  assert.equal((await settleServiceDeposit(deposit, ctx)).state, 'CONFIRMED');
  assert.deepEqual(counts(), { preparedCount: 1, broadcastCount: 1 });
});
test('crash after durable signing is resumed by reconcile using identical bytes', async () => {
  const { deposit, ctx, counts, setSaved } = await fixture();
  setSaved({
    payloadHash: deposit.authorization.nonce,
    termsBindingHash: serviceTermsHash(deposit.terms),
    transaction: keccak256(raw),
    rawTransaction: raw,
  });
  assert.equal((await reconcileServiceDeposit(deposit.terms, ctx)).state, 'PENDING');
  assert.equal((await reconcileServiceDeposit(deposit.terms, ctx)).state, 'CONFIRMED');
  assert.deepEqual(counts(), { preparedCount: 0, broadcastCount: 1 });
});
test('RPC ambiguity neither fabricates success nor creates another transaction', async () => {
  const { deposit, ctx, counts, setSaved } = await fixture();
  setSaved({
    payloadHash: deposit.authorization.nonce,
    termsBindingHash: serviceTermsHash(deposit.terms),
    transaction: keccak256(raw),
    rawTransaction: raw,
  });
  ctx.client.getTransactionReceipt = async () => {
    throw new Error('RPC timeout');
  };
  assert.equal((await settleServiceDeposit(deposit, ctx)).state, 'UNKNOWN');
  assert.deepEqual(counts(), { preparedCount: 0, broadcastCount: 0 });
});
test('journal failure prevents any broadcast', async () => {
  const { deposit, ctx, counts } = await fixture();
  ctx.prepareAndPersist = async () => {
    throw new Error('storage unavailable');
  };
  await assert.rejects(settleServiceDeposit(deposit, ctx));
  assert.equal(counts().broadcastCount, 0);
});
test('insufficient confirmations retain pending state', async () => {
  const { deposit, ctx } = await fixture();
  ctx.client.getBlockNumber = async () => 101n;
  const mined = await settleServiceDeposit(deposit, ctx);
  assert.equal(mined.state, 'PENDING');
  assert.equal(mined.success, false);
  assert.equal(mined.blockHash, id('block'));
  assert.equal(mined.blockTimestamp, '1000');
  ctx.client.getBlockNumber = async () => 102n;
  assert.equal((await reconcileServiceDeposit(deposit.terms, ctx)).state, 'CONFIRMED');
});
test('reorged receipt is never treated as paid', async () => {
  const { deposit, ctx } = await fixture();
  await settleServiceDeposit(deposit, ctx);
  ctx.client.getBlock = async () => ({
    timestamp: 1000n,
    hash: id('different-canonical-block'),
  });
  assert.equal((await reconcileServiceDeposit(deposit.terms, ctx)).state, 'PENDING');
});
test('successful receipt without exact escrow deposit event cannot grant service credit', async () => {
  const { deposit, ctx, setReceipt } = await fixture();
  await settleServiceDeposit(deposit, ctx);
  setReceipt({ status: 'success', blockNumber: 100n, blockHash: id('block'), logs: [] });
  assert.equal((await reconcileServiceDeposit(deposit.terms, ctx)).state, 'UNKNOWN');
});
test('final reverted transaction does not retry with a fresh buyer charge', async () => {
  const { deposit, ctx, setReceipt, counts } = await fixture();
  await settleServiceDeposit(deposit, ctx);
  setReceipt({ status: 'reverted', blockNumber: 100n, blockHash: id('block'), logs: [] });
  assert.equal((await settleServiceDeposit(deposit, ctx)).state, 'REVERTED');
  assert.deepEqual(counts(), { preparedCount: 1, broadcastCount: 1 });
});
test('a journal from another economic payload cannot be reused', async () => {
  const { deposit, ctx, setSaved, counts } = await fixture();
  setSaved({
    payloadHash: id('other-payload'),
    termsBindingHash: serviceTermsHash(deposit.terms),
    transaction: keccak256(raw),
    rawTransaction: raw,
  });
  assert.equal(
    (await settleServiceDeposit(deposit, ctx)).error,
    'SERVICE_ORDER_PAYLOAD_CONFLICT',
  );
  assert.equal(counts().broadcastCount, 0);
});
test('terms parser rejects imprecise numeric money and unsupported refund periods', async () => {
  const { deposit } = await fixture();
  assert.throws(() => parseServiceTerms({ ...deposit.terms, amount: 1000 }));
  assert.throws(() =>
    parseServiceTerms({ ...deposit.terms, amount: '1', refundWindowSeconds: 3600 }),
  );
  assert.equal(
    parseServiceTerms({
      ...deposit.terms,
      amount: '1000',
      refundWindowSeconds: undefined,
    }).refundWindowSeconds,
    604800,
  );
  assert.notEqual(
    serviceTermsHash(deposit.terms),
    serviceTermsHash({ ...deposit.terms, treasury: address(99) }),
  );
});
