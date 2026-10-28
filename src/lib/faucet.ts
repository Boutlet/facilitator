import type { Address, Hex } from 'viem';
import { createWalletClient, http, parseAbi, parseUnits } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { privateKeyToAccount } from 'viem/accounts';
import { createNonceManager, jsonRpc } from 'viem/nonce';

import { env } from '~/lib/utils';
import { giwaSepolia, publicClient } from '~/lib/x402/chain';
import { NETWORK } from '~/lib/x402/constants';

export const TUSDC_DECIMALS = 6;

const faucetAbi = parseAbi(['function dripTo(address to, uint256 amount)']);

const faucetAddress = () => env('TUSDC_FAUCET_ADDRESS') as Address;

let _faucetAccount: PrivateKeyAccount | undefined;

// 현재 TestUSDCFaucet은 USDC 배포 계정이 owner이므로 같은 키로 dripTo를 호출한다.
// nonceManager는 API 요청이 동시에 들어올 때 EOA nonce 충돌을 방지한다.
const faucetAccount = () => {
  if (!_faucetAccount) {
    _faucetAccount = privateKeyToAccount(env('GIWA_DEPLOYER_PRIVATE_KEY') as Hex, {
      nonceManager: createNonceManager({ source: jsonRpc() }),
    });
  }
  return _faucetAccount;
};

const makeFaucetWalletClient = () =>
  createWalletClient({
    account: faucetAccount(),
    chain: giwaSepolia,
    transport: http(),
  });

let _faucetWalletClient: ReturnType<typeof makeFaucetWalletClient> | undefined;

const faucetWalletClient = () => {
  if (!_faucetWalletClient) {
    _faucetWalletClient = makeFaucetWalletClient();
  }
  return _faucetWalletClient;
};

export type FaucetDripResult = {
  transaction: Hex;
  recipient: Address;
  amount: string;
  amountAtomic: string;
  network: string;
};

// amount는 기존 faucet:drip 스크립트와 동일한 USDC 표시 단위 문자열이다.
export const dripTestUsdc = async (
  recipient: Address,
  amount: string,
): Promise<FaucetDripResult> => {
  const amountAtomic = parseUnits(amount, TUSDC_DECIMALS);
  const transaction = await faucetWalletClient().writeContract({
    chain: giwaSepolia,
    account: faucetAccount(),
    address: faucetAddress(),
    abi: faucetAbi,
    functionName: 'dripTo',
    args: [recipient, amountAtomic],
  });

  const receipt = await publicClient().waitForTransactionReceipt({
    hash: transaction,
  });
  if (receipt.status !== 'success') {
    throw new Error(`faucet.dripTo reverted: ${transaction}`);
  }

  return {
    transaction,
    recipient,
    amount,
    amountAtomic: amountAtomic.toString(),
    network: NETWORK,
  };
};
