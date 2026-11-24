import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  isAddress,
  keccak256,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { ServiceContext, ServiceTransaction } from './facilitator';
import { serviceDepositCall, type ServiceRail, serviceTermsHash } from './protocol';

const addressEnv = (key: string): Address => {
  const value = process.env[key];
  if (!value || !isAddress(value) || /^0x0+$/i.test(value))
    throw new Error('SERVICE_RAIL_NOT_CONFIGURED');
  return getAddress(value);
};
let context: ServiceContext | undefined;
export function serviceEnabled() {
  return process.env.SERVICE_ESCROW_ENABLED === 'true';
}
export async function serviceContext(): Promise<ServiceContext> {
  if (!serviceEnabled()) throw new Error('SERVICE_ESCROW_DISABLED');
  if (context) return context;
  const privateKey = process.env.SERVICE_FACILITATOR_PRIVATE_KEY;
  if (
    !privateKey ||
    !/^0x[0-9a-f]{64}$/i.test(privateKey) ||
    privateKey.toLowerCase() === process.env.FACILITATOR_PRIVATE_KEY?.toLowerCase()
  )
    throw new Error('SERVICE_DEDICATED_RELAYER_REQUIRED');
  const account = privateKeyToAccount(privateKey as Hex);
  const rail: ServiceRail = {
    chainId: 91342,
    escrow: addressEnv('SERVICE_ESCROW_ADDRESS'),
    token: addressEnv('SERVICE_ESCROW_TOKEN_ADDRESS'),
    router: addressEnv('SERVICE_ESCROW_ROUTER_ADDRESS'),
    vault: addressEnv('SERVICE_ESCROW_VAULT_ADDRESS'),
    tokenName: process.env.SERVICE_ESCROW_TOKEN_NAME || 'BOUT',
    tokenVersion: process.env.SERVICE_ESCROW_TOKEN_VERSION || '1',
  };
  // Number of canonical blocks *after* the deposit block, also used by Worker.
  const confirmations = Number(
    process.env.PAID_SERVICE_CONFIRMATIONS ||
      Math.max(3, Number(process.env.SERVICE_ESCROW_CONFIRMATIONS || 3)),
  );
  if (!Number.isInteger(confirmations) || confirmations < 1 || confirmations > 100)
    throw new Error('SERVICE_INVALID_CONFIRMATIONS');
  const rpc = process.env.GIWA_RPC_URL;
  if (!rpc || !/^https?:\/\//.test(rpc)) throw new Error('SERVICE_RPC_REQUIRED');
  const chain = defineChain({
    id: rail.chainId,
    name: 'GIWA Sepolia',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    testnet: true,
  });
  const client = createPublicClient({
    chain,
    transport: http(rpc, { timeout: 15_000, retryCount: 0 }),
  });
  const wallet = createWalletClient({
    chain,
    account,
    transport: http(rpc, { timeout: 15_000, retryCount: 0 }),
  });
  const { serviceDepositJournalModel: getModel } =
    await import('../../db/mongoose/models/service-deposit.js');
  const journal = getModel();
  await journal.init(); // Unique order + relayer nonce indexes are a prerequisite, not an optional cache.
  const journalId = (orderId: Hex) =>
    `${rail.chainId}:${rail.escrow.toLowerCase()}:${orderId.toLowerCase()}`;
  const asTransaction = (row: any): ServiceTransaction | null =>
    row?.rawTransaction && row.transaction
      ? {
          payloadHash: row.payloadHash,
          termsBindingHash: row.termsBindingHash,
          transaction: row.transaction,
          rawTransaction: row.rawTransaction,
        }
      : null;
  const finishJournal = async (row: any): Promise<ServiceTransaction | null> => {
    if (!row) return null;
    const saved = asTransaction(row);
    if (saved) return saved;
    if (row.relayer !== account.address.toLowerCase()) {
      throw new Error('SERVICE_ORIGINAL_RELAYER_REQUIRED');
    }
    // Call data and fee/nonce are durable too: a crash between reservation and signing is recoverable.
    const rawTransaction = await wallet.signTransaction({
      account,
      chain,
      type: 'legacy',
      to: rail.escrow,
      data: row.data as Hex,
      gas: BigInt(row.gas),
      gasPrice: BigInt(row.gasPrice),
      nonce: row.nonce,
    });
    const transaction = keccak256(rawTransaction);
    await journal.updateOne(
      { _id: row._id, payloadHash: row.payloadHash, rawTransaction: { $exists: false } },
      { $set: { rawTransaction, transaction } },
    );
    const committed = asTransaction(await journal.findById(row._id).lean());
    if (!committed) throw new Error('SERVICE_JOURNAL_WRITE_FAILED');
    return committed;
  };
  const maxGasPrice = BigInt(process.env.SERVICE_MAX_GAS_PRICE_WEI || '200000000000');
  const maxGas = BigInt(process.env.SERVICE_MAX_GAS_LIMIT || '800000');
  const dailyGasBudget = BigInt(
    process.env.SERVICE_DAILY_GAS_BUDGET_WEI || '10000000000000000',
  );
  if (maxGasPrice <= 0 || maxGas <= 0 || dailyGasBudget <= 0)
    throw new Error('SERVICE_GAS_BUDGET_REQUIRED');
  context = {
    rail,
    client,
    confirmations,
    relayer: account.address,
    load: async (orderId) =>
      finishJournal(await journal.findById(journalId(orderId)).lean()),
    broadcast: (rawTransaction) =>
      client.sendRawTransaction({ serializedTransaction: rawTransaction }),
    prepareAndPersist: async (deposit, payloadHash) => {
      const id = journalId(deposit.terms.orderId);
      let row = await journal.findById(id).lean();
      if (row && row.payloadHash !== payloadHash)
        throw new Error('SERVICE_ORDER_PAYLOAD_CONFLICT');
      const saved = asTransaction(row);
      if (saved) return saved;
      const call = serviceDepositCall(rail, deposit);
      const gas =
        ((await client.estimateContractGas({ ...call, account })) * 120n) / 100n;
      const gasPrice = await client.getGasPrice();
      if (gas > maxGas || gasPrice > maxGasPrice)
        throw new Error('SERVICE_GAS_CAP_EXCEEDED');
      const { RedisClientOf } = await import('../../db/redis/redis.js');
      const { RESERVE_GAS_BUDGET_LUA } = await import('../x402/gas-budget.js');
      const budgetKey = `service:deposit:gas:${new Date().toISOString().slice(0, 10)}:${account.address.toLowerCase()}`;
      if (
        Number(
          await RedisClientOf().eval(
            RESERVE_GAS_BUDGET_LUA,
            1,
            budgetKey,
            String(gas * gasPrice),
            String(dailyGasBudget),
          ),
        ) !== 1
      )
        throw new Error('SERVICE_GAS_BUDGET_EXHAUSTED');
      for (let attempt = 0; !row && attempt < 5; attempt++) {
        const pendingNonce = await client.getTransactionCount({
          address: account.address,
          blockTag: 'pending',
        });
        const latest = await journal
          .findOne({ chainId: rail.chainId, relayer: account.address.toLowerCase() })
          .sort({ nonce: -1 })
          .lean();
        const nonce = Math.max(pendingNonce, latest ? latest.nonce + 1 : 0);
        try {
          row = (
            await journal.create({
              _id: id,
              chainId: rail.chainId,
              escrow: rail.escrow.toLowerCase(),
              orderId: deposit.terms.orderId,
              relayer: account.address.toLowerCase(),
              nonce,
              payloadHash,
              termsBindingHash: serviceTermsHash(deposit.terms),
              data: encodeFunctionData(call),
              gas: String(gas),
              gasPrice: String(gasPrice),
            })
          ).toObject();
        } catch (error: any) {
          if (error?.code !== 11000) throw error;
          row = await journal.findById(id).lean();
        }
      }
      if (!row || row.payloadHash !== payloadHash)
        throw new Error('SERVICE_JOURNAL_CONFLICT');
      // Compare-and-set makes every contender return the SAME raw bytes, including after a crash.
      const committed = await finishJournal(row);
      if (!committed) throw new Error('SERVICE_JOURNAL_WRITE_FAILED');
      return committed;
    },
  };
  return context;
}
