import type { Hex } from 'viem';
import { createPublicClient, createWalletClient, defineChain, http } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { privateKeyToAccount } from 'viem/accounts';
import { createNonceManager, jsonRpc } from 'viem/nonce';

import { env } from '~/lib/utils';

import { GIWA_SEPOLIA_CHAIN_ID } from './constants';

// * GIWA Sepolia 체인 정의
export const giwaSepolia = defineChain({
  id: GIWA_SEPOLIA_CHAIN_ID,
  name: 'Giwa Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: {
    default: { http: [env('GIWA_RPC_URL', 'https://sepolia-rpc.giwa.io')] },
  },
  blockExplorers: {
    default: { name: 'Giwa Sepolia Explorer', url: 'https://sepolia-explorer.giwa.io' },
  },
  testnet: true,
});

// * 클라이언트 lazy 싱글턴 (viem의 체인별 제네릭을 유지하기 위해 반환 타입 추론 사용)
const makePublicClient = () =>
  createPublicClient({ chain: giwaSepolia, transport: http() });
const makeWalletClient = () =>
  createWalletClient({
    account: facilitatorAccount(),
    chain: giwaSepolia,
    transport: http(),
  });

let _publicClient: ReturnType<typeof makePublicClient> | undefined;
let _walletClient: ReturnType<typeof makeWalletClient> | undefined;
let _account: PrivateKeyAccount | undefined;

export const publicClient = () => {
  if (!_publicClient) {
    _publicClient = makePublicClient();
  }
  return _publicClient;
};

// * facilitator 정산 계정 — nonceManager 로 동시 settle 트랜잭션의
//   EOA nonce 충돌을 방지 (여러 결제가 병렬 정산되는 상황 대비)
export const facilitatorAccount = () => {
  if (!_account) {
    _account = privateKeyToAccount(env('FACILITATOR_PRIVATE_KEY') as Hex, {
      nonceManager: createNonceManager({ source: jsonRpc() }),
    });
  }
  return _account;
};

export const walletClient = () => {
  if (!_walletClient) {
    _walletClient = makeWalletClient();
  }
  return _walletClient;
};
