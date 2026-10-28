import type { Address } from 'viem';
import { parseUnits } from 'viem';

import { InvalidException, UnauthorizedException } from '~/lib/exceptions';
import { dripTestUsdc, TUSDC_DECIMALS } from '~/lib/faucet';
import type { Handler } from '~/lib/module-factory';
import { env } from '~/lib/utils';

import type { dripSchema } from '../schemas/faucet-schema';

// boutlet-server 전용 내부 API. 기존 facilitator와 같은 API 키를 사용하며,
// 미설정 환경에서는 개발 편의를 위해 인증을 생략한다.
const assertApiKey = (apiKey?: string) => {
  const expected = env('FACILITATOR_API_KEY', '');
  if (expected && apiKey !== expected) {
    throw new UnauthorizedException('Invalid facilitator API key');
  }
};

export const handleDrip: Handler<typeof dripSchema> = async (request, reply) => {
  assertApiKey(request.headers['x-api-key']);

  // JSON schema가 형식/소수 자릿수를 검증하고, 여기서는 무의미한 0만 거절한다.
  if (parseUnits(request.body.amount, TUSDC_DECIMALS) === 0n) {
    throw new InvalidException('Amount must be greater than zero', 'amount');
  }

  const result = await dripTestUsdc(
    request.body.recipient as Address,
    request.body.amount,
  );

  reply.status(200).send({ success: true, ...result });
};
