/**
 * TestUSDCFaucet.dripTo — faucet owner 가 지정 주소에 tUSDC mint
 *
 * 실행:
 *   yarn faucet:drip:giwa
 *
 * 필요 env:
 *   TUSDC_FAUCET_ADDRESS — faucet 컨트랙트 주소
 *   FAUCET_RECIPIENT      — 수취 주소
 *   FAUCET_DRIP_AMOUNT    — USDC 단위 문자열 (예: "10000" → 10,000 tUSDC)
 *
 * 선택 env:
 *   TUSDC_ADDRESS — FiatTokenProxy (mint 후 잔액 확인용)
 */

import { network } from 'hardhat';
import type { Address, Hex } from 'viem';
import { formatUnits, parseUnits } from 'viem';

const { viem } = await network.create();
const [wallet] = await viem.getWalletClients();
const publicClient = await viem.getPublicClient();

const faucetAddress = process.env.TUSDC_FAUCET_ADDRESS as Address | undefined;
const usdcAddress = process.env.TUSDC_ADDRESS as Address | undefined;
const recipient = process.env.FAUCET_RECIPIENT as Address | undefined;
const amountStr = process.env.FAUCET_DRIP_AMOUNT;

if (!faucetAddress) throw new Error('TUSDC_FAUCET_ADDRESS is required');
if (!recipient) throw new Error('FAUCET_RECIPIENT is required');
if (!amountStr) throw new Error('FAUCET_DRIP_AMOUNT is required');

const amount = parseUnits(amountStr, 6);

async function writeAndWait(hashPromise: Promise<Hex>, label: string) {
  const hash = await hashPromise;
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`${label} reverted: ${hash}`);
  }
  console.info(`  ✓ ${label} (${hash.slice(0, 10)}…)`);
  return receipt;
}

async function readBalanceWithRetry(
  read: () => Promise<bigint>,
  expectedMin: bigint,
  label: string,
  maxAttempts = 10,
  delayMs = 1000,
) {
  for (let i = 0; i < maxAttempts; i++) {
    const value = await read();
    if (value >= expectedMin) return value;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`${label} check timed out (expected >= ${expectedMin})`);
}

const faucet = await viem.getContractAt('TestUSDCFaucet', faucetAddress);

const owner = await faucet.read.owner();
if (owner.toLowerCase() !== wallet.account.address.toLowerCase()) {
  throw new Error(`wallet ${wallet.account.address} is not faucet owner (${owner})`);
}

console.info('Faucet:', faucetAddress);
console.info('Recipient:', recipient);
console.info('Amount:', amountStr, 'tUSDC');

const balanceBefore = usdcAddress
  ? await viem
      .getContractAt('FiatTokenV2_2', usdcAddress)
      .then((usdc) => usdc.read.balanceOf([recipient]))
  : 0n;

await writeAndWait(faucet.write.dripTo([recipient, amount]), 'faucet.dripTo');

if (usdcAddress) {
  const usdc = await viem.getContractAt('FiatTokenV2_2', usdcAddress);
  const balance = await readBalanceWithRetry(
    () => usdc.read.balanceOf([recipient]),
    balanceBefore + amount,
    'recipient balance',
  );
  console.info(`Recipient balance: ${formatUnits(balance, 6)} tUSDC`);
}
