import type { Address } from 'viem';
import { parseAbi } from 'viem';

import { env } from '~/lib/utils';

// * x402 스킴/네트워크 식별자
export const X402_VERSION = 1;
export const SCHEME = 'exact';
export const NETWORK = 'giwa-sepolia';
export const GIWA_SEPOLIA_CHAIN_ID = 91342;

// * 컨트랙트 주소 (lazy — 부팅 시점에 env 강제하지 않음)
export const tusdcAddress = () => env('TUSDC_ADDRESS') as Address;
export const routerAddress = () => env('ROUTER_ADDRESS') as Address;

// * EIP-712 도메인 — 배포된 FiatTokenProxy 설정과 반드시 일치해야 함
export const eip712Domain = () =>
  ({
    name: env('TUSDC_EIP712_NAME'),
    version: env('TUSDC_EIP712_VERSION'),
    chainId: GIWA_SEPOLIA_CHAIN_ID,
    verifyingContract: tusdcAddress(),
  }) as const;

// * EIP-3009 ReceiveWithAuthorization 타입 (transferWithAuthorization 은 사용 금지 —
//   수취인이 컨트랙트인 경우 제3자 프론트러닝이 가능하므로 receive 경로만 정산에 사용)
export const RECEIVE_WITH_AUTHORIZATION_TYPES = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

// * 컨트랙트 ABI (필요한 함수만)
export const tusdcAbi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);

export const revenueRouterAbi = parseAbi([
  'function settlementNonce(bytes32 postId, bytes32 paywallKey, bytes32 purchaseId, address creator, address payer, uint256 value, uint256 validAfter, uint256 validBefore) view returns (bytes32)',
  'function usedPurchaseIds(bytes32 purchaseId) view returns (bool)',
  'function settle(bytes32 postId, bytes32 paywallKey, bytes32 purchaseId, address creator, (address from, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) auth)',
  'event Settled(bytes32 indexed postId, bytes32 indexed paywallKey, address indexed payer, bytes32 purchaseId, address creator, uint256 value, uint256 creatorAmount, uint256 curatorAmount, uint256 treasuryAmount, bool curationActive)',
]);
