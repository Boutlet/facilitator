import type { Address, Hex } from 'viem';

// * x402 "exact" 스킴 (EIP-3009) 페이로드 타입
// https://github.com/coinbase/x402 스펙의 구조를 따르되 GIWA 정산에 필요한 최소로 유지

export interface ExactEvmAuthorization {
  from: Address;
  to: Address; // 반드시 RevenueRouter 주소
  value: string; // token atomic integer string
  validAfter: string; // unix seconds
  validBefore: string; // unix seconds
  nonce: Hex; // bytes32, RevenueRouter.settlementNonce() 결과
}

export interface ExactEvmPayload {
  signature: Hex; // 65 bytes EIP-712 서명
  authorization: ExactEvmAuthorization;
}

export interface PaymentPayload {
  x402Version: number;
  scheme: string; // 'exact'
  network: string; // 'giwa-sepolia'
  payload: ExactEvmPayload;
}

export interface PaymentRequirements {
  scheme: string;
  network: string;
  maxAmountRequired: string; // exact 스킴: value 와 일치해야 함
  asset: Address; // tUSDC
  payTo: Address; // RevenueRouter
  resource?: string;
  description?: string;
  maxTimeoutSeconds?: number;
  extra?: {
    name?: string; // EIP-712 도메인 name (클라이언트 서명용)
    version?: string; // EIP-712 도메인 version
    postId?: string; // boutlet 포스트 UUID
    paywallKey?: string; // 결제 대상 paywall 블록 key
    purchaseId?: string; // 결제 시도 식별자 (리소스 서버 발급, 시도마다 고유)
    checkoutId?: string;
    creator?: Address; // 매출을 수령할 포스트 크리에이터
  };
}

export interface VerifyResult {
  isValid: boolean;
  invalidReason?: string;
  payer?: Address;
}

export interface SettleResult {
  success: boolean;
  errorReason?: string;
  transaction?: Hex;
  network: string;
  payer?: Address;
}
