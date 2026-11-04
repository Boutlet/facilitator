import { SwaggerTag } from '~/common/server';

// params, querystring, body, response의 각 필드는 JSON schema 기준으로 스키마 작성
// 정의한 스키마는 FromJsonSchema 제네릭 타입으로 타입 매칭하여 사용

const ADDRESS_PATTERN = '^0x[a-fA-F0-9]{40}$';
const BYTES32_PATTERN = '^0x[a-fA-F0-9]{64}$';
const SIGNATURE_PATTERN = '^0x[a-fA-F0-9]{130}$';
const UINT_PATTERN = '^[0-9]+$';

const authorizationSchema = {
  type: 'object',
  properties: {
    from: { type: 'string', pattern: ADDRESS_PATTERN },
    to: { type: 'string', pattern: ADDRESS_PATTERN },
    value: { type: 'string', pattern: UINT_PATTERN },
    validAfter: { type: 'string', pattern: UINT_PATTERN },
    validBefore: { type: 'string', pattern: UINT_PATTERN },
    nonce: { type: 'string', pattern: BYTES32_PATTERN },
  },
  required: ['from', 'to', 'value', 'validAfter', 'validBefore', 'nonce'],
} as const;

const paymentPayloadSchema = {
  type: 'object',
  properties: {
    x402Version: { type: 'number' },
    scheme: { type: 'string' },
    network: { type: 'string' },
    payload: {
      type: 'object',
      properties: {
        signature: { type: 'string', pattern: SIGNATURE_PATTERN },
        authorization: authorizationSchema,
      },
      required: ['signature', 'authorization'],
    },
  },
  required: ['x402Version', 'scheme', 'network', 'payload'],
} as const;

const paymentRequirementsSchema = {
  type: 'object',
  properties: {
    scheme: { type: 'string' },
    network: { type: 'string' },
    maxAmountRequired: { type: 'string', pattern: UINT_PATTERN },
    asset: { type: 'string', pattern: ADDRESS_PATTERN },
    payTo: { type: 'string', pattern: ADDRESS_PATTERN },
    resource: { type: 'string' },
    description: { type: 'string' },
    maxTimeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600 },
    extra: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        version: { type: 'string' },
        postId: { type: 'string', minLength: 1 },
        paywallKey: { type: 'string', minLength: 1 },
        purchaseId: { type: 'string', minLength: 1 },
        checkoutId: { type: 'string', minLength: 1 },
        creator: { type: 'string', pattern: ADDRESS_PATTERN },
      },
    },
  },
  required: ['scheme', 'network', 'maxAmountRequired', 'asset', 'payTo'],
} as const;

// Boutlet 정산은 식별자와 creator가 모두 nonce에 바인딩되므로 verify/settle
// 양쪽에서 같은 필드를 필수로 받는다.
const boundPaymentRequirementsSchema = {
  ...paymentRequirementsSchema,
  properties: {
    ...paymentRequirementsSchema.properties,
    extra: {
      type: 'object',
      properties: paymentRequirementsSchema.properties.extra.properties,
      required: ['postId', 'paywallKey', 'purchaseId', 'creator'],
    },
  },
  required: [...paymentRequirementsSchema.required, 'extra'],
} as const;

const apiKeyHeadersSchema = {
  type: 'object',
  properties: {
    'x-api-key': { type: 'string' },
  },
} as const;

// * GET /facilitator/supported — 지원하는 (scheme, network) 조합
export const getSupportedSchema = {
  tags: [SwaggerTag.X402],
  summary: '지원 스킴/네트워크 조회',
  description: 'facilitator가 정산 가능한 x402 scheme과 network 조합을 반환합니다.',
  response: {
    200: {
      type: 'object',
      properties: {
        assets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              address: { type: 'string' },
              symbol: { type: 'string' },
              decimals: { type: 'integer' },
              routerAddress: { type: 'string' },
              routerVersion: { type: 'integer' },
              revenuePolicy: { type: 'integer' },
              reserveReleaseDurationSeconds: { type: 'integer' },
              eip712Name: { type: 'string' },
              eip712Version: { type: 'string' },
              minPaymentAtomic: { type: 'string' },
            },
          },
        },
        kinds: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              x402Version: { type: 'number' },
              scheme: { type: 'string' },
              network: { type: 'string' },
            },
          },
        },
      },
    },
  },
} as const;

// * POST /facilitator/verify — 결제 페이로드 오프체인 검증
export const verifySchema = {
  tags: [SwaggerTag.X402],
  summary: 'x402 결제 검증',
  description:
    'EIP-3009 ReceiveWithAuthorization 서명, 잔고, nonce 재사용, 유효기간, ' +
    'payTo(RevenueRouter) 일치 여부를 온체인 제출 없이 검증합니다.',
  headers: apiKeyHeadersSchema,
  body: {
    type: 'object',
    properties: {
      paymentPayload: paymentPayloadSchema,
      paymentRequirements: boundPaymentRequirementsSchema,
    },
    required: ['paymentPayload', 'paymentRequirements'],
  },
  response: {
    200: {
      type: 'object',
      properties: {
        isValid: { type: 'boolean' },
        invalidReason: { type: 'string' },
        payer: { type: 'string' },
      },
      required: ['isValid'],
    },
  },
} as const;

// * POST /facilitator/settle — RevenueRouter.settle() 온체인 정산
export const settleSchema = {
  tags: [SwaggerTag.X402],
  summary: 'x402 결제 정산',
  description:
    '검증 통과한 결제를 RevenueRouter.settle()로 제출해 수취와 분배를 ' +
    '한 트랜잭션에서 원자적으로 처리합니다. V3 정책 2는 항상 creator/vault/treasury에 90/7/3을 분배하며, ' +
    '활성 curation이 없으면 7%를 적립하고 활성 스테이크 시간 기준 7일 동안 배분합니다. ' +
    '기존 V2 게시물은 활성 curation이 없을 때 97/3 정책을 유지합니다. ' +
    '가스는 facilitator EOA가 부담합니다. ' +
    'paymentRequirements.extra 의 postId, paywallKey, purchaseId, creator가 필수이며, ' +
    '서명 nonce 는 Router가 계산하는 전체 정산 바인딩과 일치해야 합니다. ' +
    '이미 정산된 nonce 재요청은 Settled 이벤트 조회로 성공 복구를 시도합니다.',
  headers: apiKeyHeadersSchema,
  body: {
    type: 'object',
    properties: {
      paymentPayload: paymentPayloadSchema,
      paymentRequirements: boundPaymentRequirementsSchema,
    },
    required: ['paymentPayload', 'paymentRequirements'],
  },
  response: {
    200: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        errorReason: { type: 'string' },
        transaction: { type: 'string' },
        network: { type: 'string' },
        payer: { type: 'string' },
      },
      required: ['success', 'network'],
    },
  },
} as const;
