import { keccak256, toHex } from 'viem';

import { getRedisJson, RedisClientOf, setRedisJson } from '~/db/redis/redis';
import { AlreadyExistsException, UnauthorizedException } from '~/lib/exceptions';
import type { Handler } from '~/lib/module-factory';
import { env } from '~/lib/utils';
import { parsePaymentAssetsV3 } from '~/lib/x402/assets';
import { NETWORK, SCHEME, X402_VERSION } from '~/lib/x402/constants';
import { settlePayment, verifyPayment } from '~/lib/x402/facilitator';
import type { PaymentPayload, PaymentRequirements } from '~/lib/x402/types';

import type {
  getSupportedSchema,
  settleSchema,
  verifySchema,
} from '../schemas/facilitator-schema';

// settle 결과 캐시 TTL (초) — 동일 정산 재요청 시 멱등 응답
const SETTLE_RESULT_TTL = 60 * 60 * 24;
// settle 진행중 락 TTL (초)
const SETTLE_LOCK_TTL = 120;

// * facilitator 는 boutlet 리소스 서버 전용 내부 API — API 키로 보호
//   (FACILITATOR_API_KEY 미설정 시 개발 편의를 위해 통과)
const assertApiKey = (apiKey?: string) => {
  const expected = env('FACILITATOR_API_KEY', '');
  if (
    (!expected && parsePaymentAssetsV3().length > 0) ||
    (expected && apiKey !== expected)
  ) {
    throw new UnauthorizedException('Invalid facilitator API key');
  }
};

// 지원 스킴/네트워크 조회
export const handleGetSupported: Handler<typeof getSupportedSchema> = async (
  _request,
  reply,
) => {
  reply.status(200).send({
    kinds: [{ x402Version: X402_VERSION, scheme: SCHEME, network: NETWORK }],
    assets: parsePaymentAssetsV3()
      .filter((asset) => asset.enabled)
      .map((asset) => ({
        address: asset.address,
        symbol: asset.symbol,
        decimals: asset.decimals,
        routerAddress: asset.routerAddress,
        routerVersion: asset.routerVersion,
        revenuePolicy: 2,
        reserveReleaseDurationSeconds: 604800,
        eip712Name: asset.eip712Name,
        eip712Version: asset.eip712Version,
        minPaymentAtomic: asset.minPaymentAtomic.toString(),
      })),
  });
};

// x402 결제 검증
export const handleVerify: Handler<typeof verifySchema> = async (request, reply) => {
  assertApiKey(request.headers['x-api-key']);

  const paymentPayload = request.body.paymentPayload as unknown as PaymentPayload;
  const paymentRequirements = request.body
    .paymentRequirements as unknown as PaymentRequirements;

  const result = await verifyPayment(paymentPayload, paymentRequirements);
  reply.status(200).send({ ...result });
};

// x402 결제 정산
export const handleSettle: Handler<typeof settleSchema> = async (request, reply) => {
  assertApiKey(request.headers['x-api-key']);

  const paymentPayload = request.body.paymentPayload as unknown as PaymentPayload;
  const paymentRequirements = request.body
    .paymentRequirements as unknown as PaymentRequirements;

  const { from, to, value, validAfter, validBefore, nonce } =
    paymentPayload.payload.authorization;
  const { postId, paywallKey, purchaseId, checkoutId, creator } =
    paymentRequirements.extra ?? {};

  // 캐시 hit도 원래 정산과 동일한 요청에만 성공을 반환해야 한다. payer+nonce만
  // 사용하면 변조된 post/purchase/creator 요청이 검증 전에 성공 캐시를 재사용할
  // 수 있으므로 온체인 nonce가 바인딩하는 의미 전체를 fingerprint한다.
  const settlementFingerprint = keccak256(
    toHex(
      JSON.stringify({
        from: from.toLowerCase(),
        to: to.toLowerCase(),
        value,
        validAfter,
        validBefore,
        nonce: nonce.toLowerCase(),
        postId,
        paywallKey,
        purchaseId,
        checkoutId,
        network: paymentRequirements.network,
        creator: creator?.toLowerCase(),
        asset: paymentRequirements.asset.toLowerCase(),
        payTo: paymentRequirements.payTo.toLowerCase(),
        maxAmountRequired: paymentRequirements.maxAmountRequired,
      }),
    ),
  );
  const resultKey = `x402:settle:${settlementFingerprint}`;
  const lockKey = `${resultKey}:lock`;

  // 멱등성: 이미 정산된 nonce 면 저장된 결과 반환
  const cached = await getRedisJson<{ transaction: `0x${string}`; payer: `0x${string}` }>(
    resultKey,
  );
  if (cached?.transaction) {
    return reply.status(200).send({
      success: true,
      transaction: cached.transaction,
      network: NETWORK,
      payer: cached.payer,
    });
  }

  // 동시 요청 가드: 같은 nonce 의 정산이 진행중이면 409
  const locked = await RedisClientOf().set(lockKey, '1', 'EX', SETTLE_LOCK_TTL, 'NX');
  if (!locked) {
    throw new AlreadyExistsException('Settlement already in flight', 'nonce');
  }

  try {
    const pendingKey = `${resultKey}:broadcast`;
    const pending = await getRedisJson<{ transaction: `0x${string}` }>(pendingKey);
    const result = await settlePayment(paymentPayload, paymentRequirements, {
      pendingHash: pending?.transaction,
      onBroadcast: async (transaction) => {
        await setRedisJson(pendingKey, { transaction });
      },
    });
    if (result.success && result.transaction) {
      await setRedisJson(
        resultKey,
        { transaction: result.transaction, payer: result.payer },
        { expireTime: SETTLE_RESULT_TTL },
      );
    }
    reply.status(200).send({ ...result });
  } finally {
    await RedisClientOf().del(lockKey);
  }
};
