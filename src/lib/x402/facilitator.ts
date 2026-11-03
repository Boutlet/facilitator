import type { Hex } from 'viem';
import { keccak256, toHex, verifyTypedData } from 'viem';

import { resolvePaymentAssetV3, v3VaultAddress } from './assets';
import { facilitatorAccount, giwaSepolia, publicClient, walletClient } from './chain';
import {
  eip712Domain,
  NETWORK,
  RECEIVE_WITH_AUTHORIZATION_TYPES,
  revenueRouterAbi,
  routerAddress,
  SCHEME,
  tusdcAbi,
  tusdcAddress,
  X402_VERSION,
} from './constants';
import { settlePaymentV3, type V3Client, verifyPaymentV3 } from './facilitator-v3';
import { reserveGasBudget } from './gas-budget';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResult,
  VerifyResult,
} from './types';

// validBefore 최소 여유 — 트랜잭션이 블록에 담길 시간 확보 (GIWA 1s 블록이지만 보수적으로)
const SETTLE_TIME_BUFFER_SECONDS = 6n;
// 유효기간 상한 기본값/하드캡 — 장기 유효 서명(무기명 어음화) 방지.
// requirements 는 호출자 주입 값이므로 facilitator 자체 하드캡을 함께 강제한다.
const DEFAULT_TIMEOUT_SECONDS = 300n;
const MAX_VALIDITY_WINDOW_SECONDS = 3_600n;
// 크래시 복구 시 Settled 이벤트 조회 범위 (GIWA 1s 블록 ≈ 약 28시간)
const RECOVERY_LOOKBACK_BLOCKS = 100_000n;

// * 식별자 문자열(UUID 등) → bytes32
//   Boutlet Server의 curation authorization 및 RevenueRouter settlement와
//   반드시 동일한 규칙을 사용해야 함 (Solidity 동치: keccak256(bytes(id))).
export const toId32 = (id: string): Hex => keccak256(toHex(id));

// * /verify — 오프체인 사전 검증 (가스 소모 없이 실패 사유를 걸러냄)
export const verifyPayment = async (
  paymentPayload: PaymentPayload,
  paymentRequirements: PaymentRequirements,
): Promise<VerifyResult> => {
  const v3Asset = resolvePaymentAssetV3(
    paymentRequirements.asset,
    paymentRequirements.payTo,
  );
  if (v3Asset)
    return verifyPaymentV3(paymentPayload, paymentRequirements, v3Asset, {
      client: publicClient() as unknown as V3Client,
      vault: v3VaultAddress(),
      account: facilitatorAccount(),
    });
  if (paymentRequirements.extra?.checkoutId)
    return { isValid: false, invalidReason: 'unsupported_v3_asset' };
  const { scheme, network, payload } = paymentPayload;
  const { authorization: auth, signature } = payload ?? {};

  if (paymentPayload.x402Version !== X402_VERSION) {
    return { isValid: false, invalidReason: 'unsupported_x402_version' };
  }
  if (scheme !== SCHEME || paymentRequirements.scheme !== SCHEME) {
    return { isValid: false, invalidReason: 'unsupported_scheme' };
  }
  if (network !== NETWORK || paymentRequirements.network !== NETWORK) {
    return { isValid: false, invalidReason: 'unsupported_network' };
  }
  if (paymentRequirements.asset.toLowerCase() !== tusdcAddress().toLowerCase()) {
    return { isValid: false, invalidReason: 'asset_mismatch' };
  }
  // payTo 는 라우터여야 하고, 서명된 수취인(to)도 동일해야 함
  if (paymentRequirements.payTo.toLowerCase() !== routerAddress().toLowerCase()) {
    return { isValid: false, invalidReason: 'pay_to_must_be_revenue_router' };
  }
  if (auth.to.toLowerCase() !== paymentRequirements.payTo.toLowerCase()) {
    return { isValid: false, invalidReason: 'recipient_mismatch' };
  }
  // exact 스킴: 요구 금액과 서명 금액 일치
  const value = BigInt(auth.value);
  if (value === 0n) {
    return { isValid: false, invalidReason: 'zero_amount' };
  }
  if (value !== BigInt(paymentRequirements.maxAmountRequired)) {
    return { isValid: false, invalidReason: 'amount_mismatch' };
  }

  const { postId, paywallKey, purchaseId, creator } = paymentRequirements.extra ?? {};
  if (!postId || !paywallKey || !purchaseId || !creator) {
    return { isValid: false, invalidReason: 'missing_binding_fields' };
  }
  if (creator === '0x0000000000000000000000000000000000000000') {
    return { isValid: false, invalidReason: 'invalid_creator' };
  }

  // Router가 사용하는 block.timestamp와 동일한 기준으로 검증해 서버 시계
  // 오차 때문에 유효한 결제를 거절하거나 만료 결제를 허용하지 않도록 한다.
  const now = (await publicClient().getBlock({ blockTag: 'latest' })).timestamp;
  if (now <= BigInt(auth.validAfter)) {
    return { isValid: false, invalidReason: 'authorization_not_yet_valid' };
  }
  if (now + SETTLE_TIME_BUFFER_SECONDS >= BigInt(auth.validBefore)) {
    return { isValid: false, invalidReason: 'authorization_expired' };
  }

  // 유효기간 상한: validBefore - now <= min(maxTimeoutSeconds, 하드캡)
  const requestedTimeout = paymentRequirements.maxTimeoutSeconds
    ? BigInt(paymentRequirements.maxTimeoutSeconds)
    : DEFAULT_TIMEOUT_SECONDS;
  const maxWindow =
    requestedTimeout < MAX_VALIDITY_WINDOW_SECONDS
      ? requestedTimeout
      : MAX_VALIDITY_WINDOW_SECONDS;
  if (BigInt(auth.validBefore) - now > maxWindow) {
    return { isValid: false, invalidReason: 'validity_window_too_long' };
  }

  // EIP-712 서명 검증
  const signatureValid = await verifyTypedData({
    address: auth.from,
    domain: eip712Domain(),
    types: RECEIVE_WITH_AUTHORIZATION_TYPES,
    primaryType: 'ReceiveWithAuthorization',
    message: {
      from: auth.from,
      to: auth.to,
      value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter),
      validBefore: BigInt(auth.validBefore),
      nonce: auth.nonce,
    },
    signature,
  });
  if (!signatureValid) {
    return { isValid: false, invalidReason: 'invalid_signature' };
  }

  // 온체인 상태: 잔고, nonce 재사용 여부
  // NOTE: viem 은 tsconfig strict 모드를 전제로 타입이 설계되어 있어
  //       (https://viem.sh/docs/typescript) strictNullChecks:false 환경에서는
  //       optional 파라미터가 필수로 추론되는 이슈가 있음 → 호출 인자만 국소 캐스팅
  const purchaseId32 = toId32(purchaseId);
  const [balance, nonceUsed, purchaseUsed, expectedNonce] = (await Promise.all([
    publicClient().readContract({
      address: tusdcAddress(),
      abi: tusdcAbi,
      functionName: 'balanceOf',
      args: [auth.from],
    } as never),
    publicClient().readContract({
      address: tusdcAddress(),
      abi: tusdcAbi,
      functionName: 'authorizationState',
      args: [auth.from, auth.nonce],
    } as never),
    publicClient().readContract({
      address: routerAddress(),
      abi: revenueRouterAbi,
      functionName: 'usedPurchaseIds',
      args: [purchaseId32],
    } as never),
    publicClient().readContract({
      address: routerAddress(),
      abi: revenueRouterAbi,
      functionName: 'settlementNonce',
      args: [
        toId32(postId),
        toId32(paywallKey),
        purchaseId32,
        creator,
        auth.from,
        value,
        BigInt(auth.validAfter),
        BigInt(auth.validBefore),
      ],
    } as never),
  ])) as [bigint, boolean, boolean, Hex];
  if (auth.nonce.toLowerCase() !== expectedNonce.toLowerCase()) {
    return { isValid: false, invalidReason: 'invalid_settlement_nonce' };
  }
  // 이미 처리된 정산은 잔액이 감소한 뒤에도 멱등 복구 경로에 도달해야 하므로
  // nonce/purchase 상태를 잔액보다 먼저 판정한다.
  if (nonceUsed) {
    return { isValid: false, invalidReason: 'nonce_already_used' };
  }
  if (purchaseUsed) {
    return { isValid: false, invalidReason: 'purchase_already_settled' };
  }
  if (balance < value) {
    return { isValid: false, invalidReason: 'insufficient_balance' };
  }

  return { isValid: true, payer: auth.from };
};

// * 크래시 복구용 — 최근 블록 범위에서 동일 정산의 Settled 이벤트 탐색
const findSettledTransaction = async (
  postId32: Hex,
  paywallKey32: Hex,
  purchaseId32: Hex,
  payer: Hex,
): Promise<Hex | undefined> => {
  try {
    const latest = await publicClient().getBlockNumber();
    const fromBlock =
      latest > RECOVERY_LOOKBACK_BLOCKS ? latest - RECOVERY_LOOKBACK_BLOCKS : 0n;
    const logs = await publicClient().getLogs({
      address: routerAddress(),
      event: revenueRouterAbi.find(
        (item) => item.type === 'event' && item.name === 'Settled',
      ),
      args: { postId: postId32, paywallKey: paywallKey32, payer },
      fromBlock,
      toBlock: 'latest',
    } as never);
    const hit = (logs as { args?: { purchaseId?: string }; transactionHash: Hex }[]).find(
      (log) => log.args?.purchaseId?.toLowerCase() === purchaseId32.toLowerCase(),
    );
    return hit?.transactionHash;
  } catch {
    return undefined; // 복구 실패는 원래의 실패 응답으로 폴백 (Worker 대사가 최종 방어선)
  }
};

// * /settle — RevenueRouter.settle() 제출 (가스: facilitator EOA 부담)
export const settlePayment = async (
  paymentPayload: PaymentPayload,
  paymentRequirements: PaymentRequirements,
  options: { onBroadcast?: (hash: Hex) => Promise<void>; pendingHash?: Hex } = {},
): Promise<SettleResult> => {
  const v3Asset = resolvePaymentAssetV3(
    paymentRequirements.asset,
    paymentRequirements.payTo,
  );
  if (v3Asset)
    return settlePaymentV3(paymentPayload, paymentRequirements, v3Asset, {
      client: publicClient() as unknown as V3Client,
      vault: v3VaultAddress(),
      account: facilitatorAccount(),
      send: (call) =>
        walletClient().writeContract({ ...call, chain: giwaSepolia } as never),
      reserveBudget: reserveGasBudget,
      ...options,
    });
  const { postId, paywallKey, purchaseId, creator } = paymentRequirements.extra ?? {};
  if (!postId || !paywallKey || !purchaseId || !creator) {
    return { success: false, errorReason: 'missing_binding_fields', network: NETWORK };
  }

  // 제출 직전 재검증 (verify 이후 상태가 변했을 수 있음)
  const verification = await verifyPayment(paymentPayload, paymentRequirements);
  if (!verification.isValid) {
    // 크래시 복구: 트랜잭션 전송 후 결과 저장 전에 facilitator 가 죽은 경우,
    // 재시도의 재검증은 nonce_already_used 로 실패하지만 실제로는 정산 완료
    // 상태일 수 있다. Settled 이벤트에서 동일 (postId, paywallKey, payer,
    // purchaseId) 정산을 찾으면 성공으로 복구한다.
    if (verification.invalidReason === 'nonce_already_used') {
      const recovered = await findSettledTransaction(
        toId32(postId),
        toId32(paywallKey),
        toId32(purchaseId),
        paymentPayload.payload.authorization.from,
      );
      if (recovered) {
        return {
          success: true,
          transaction: recovered,
          network: NETWORK,
          payer: paymentPayload.payload.authorization.from,
        };
      }
    }
    return { success: false, errorReason: verification.invalidReason, network: NETWORK };
  }

  const { authorization: auth, signature } = paymentPayload.payload;

  // 서명 분해 (r, s, v)
  const sig = signature.slice(2);
  const r = `0x${sig.slice(0, 64)}` as Hex;
  const s = `0x${sig.slice(64, 128)}` as Hex;
  const v = parseInt(sig.slice(128, 130), 16);

  const txHash = await walletClient().writeContract({
    chain: giwaSepolia,
    account: facilitatorAccount(),
    address: routerAddress(),
    abi: revenueRouterAbi,
    functionName: 'settle',
    args: [
      toId32(postId),
      toId32(paywallKey),
      toId32(purchaseId),
      creator,
      {
        from: auth.from,
        value: BigInt(auth.value),
        validAfter: BigInt(auth.validAfter),
        validBefore: BigInt(auth.validBefore),
        nonce: auth.nonce,
        v,
        r,
        s,
      },
    ],
  });

  const receipt = await publicClient().waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    return {
      success: false,
      errorReason: 'transaction_reverted',
      transaction: txHash,
      network: NETWORK,
      payer: auth.from,
    };
  }

  return { success: true, transaction: txHash, network: NETWORK, payer: auth.from };
};
