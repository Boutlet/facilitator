import { SwaggerTag } from '~/common/server';

const ADDRESS_PATTERN = '^0x[a-fA-F0-9]{40}$';
// tUSDC는 6 decimals이며 지수 표기나 음수는 받지 않는다.
const USDC_AMOUNT_PATTERN = '^(?:0|[1-9][0-9]*)(?:\\.[0-9]{1,6})?$';

const apiKeyHeadersSchema = {
  type: 'object',
  properties: {
    'x-api-key': { type: 'string' },
  },
} as const;

// * POST /faucet/drip — 요청 주소에 요청 수량만큼 tUSDC 발행
export const dripSchema = {
  tags: [SwaggerTag.FAUCET],
  summary: '테스트 USDC 발행',
  description:
    '요청한 주소에 지정 수량의 GIWA Sepolia tUSDC를 발행합니다. ' +
    'amount는 USDC 표시 단위 문자열이며 소수점 이하 최대 6자리까지 지원합니다.',
  headers: apiKeyHeadersSchema,
  body: {
    type: 'object',
    properties: {
      recipient: {
        type: 'string',
        pattern: ADDRESS_PATTERN,
        description: 'tUSDC를 받을 EVM 주소',
      },
      amount: {
        type: 'string',
        pattern: USDC_AMOUNT_PATTERN,
        description: '발행할 tUSDC 수량 (예: "10000", "1.5")',
      },
    },
    required: ['recipient', 'amount'],
    additionalProperties: false,
  },
  response: {
    200: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        transaction: { type: 'string' },
        recipient: { type: 'string' },
        amount: { type: 'string' },
        amountAtomic: { type: 'string' },
        network: { type: 'string' },
      },
      required: [
        'success',
        'transaction',
        'recipient',
        'amount',
        'amountAtomic',
        'network',
      ],
    },
  },
} as const;
