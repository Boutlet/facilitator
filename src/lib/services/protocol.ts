import {
  type Address,
  encodeAbiParameters,
  getAddress,
  type Hex,
  isAddress,
  keccak256,
  parseAbi,
  toHex,
} from 'viem';

export const serviceEscrowAbi = parseAbi([
  'struct DepositTerms { bytes32 orderId; bytes32 sliceId; bytes32 termsHash; bytes32 anchorPostId; address payer; address seller; address treasury; uint256 amount; uint32 refundWindowSeconds; }',
  'struct Authorization { uint256 validAfter; uint256 validBefore; bytes32 nonce; uint8 v; bytes32 r; bytes32 s; }',
  'struct Order { DepositTerms terms; uint8 status; bool held; uint64 stateNonce; uint64 resultReadyAt; uint64 refundUntil; uint64 releaseEligibleAt; bytes32 resultHash; bytes32 preparedOperationId; }',
  'function VERSION() view returns (uint256)',
  'function token() view returns (address)',
  'function router() view returns (address)',
  'function operatorRoles(address) view returns (uint8)',
  'function depositsPaused() view returns (bool)',
  'function getOrder(bytes32 orderId) view returns (Order)',
  'function depositNonce(DepositTerms terms,uint256 validAfter,uint256 validBefore) view returns (bytes32)',
  'function deposit(DepositTerms terms,Authorization auth)',
  'event Deposited(bytes32 indexed orderId,bytes32 indexed sliceId,address indexed payer,bytes32 termsHash,uint256 amount,uint32 refundWindowSeconds)',
]);
export const serviceRouterAbi = parseAbi([
  'function token() view returns (address)',
  'function vault() view returns (address)',
  'function serviceEscrows(address) view returns (bool)',
  'function SERVICE_EXTENSION_VERSION() view returns (uint256)',
]);
export const serviceTokenAbi = parseAbi([
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address,bytes32) view returns (bool)',
]);
export const serviceTermsParameter = {
  name: 'terms',
  type: 'tuple',
  components: [
    { name: 'orderId', type: 'bytes32' },
    { name: 'sliceId', type: 'bytes32' },
    { name: 'termsHash', type: 'bytes32' },
    { name: 'anchorPostId', type: 'bytes32' },
    { name: 'payer', type: 'address' },
    { name: 'seller', type: 'address' },
    { name: 'treasury', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'refundWindowSeconds', type: 'uint32' },
  ],
} as const;
export type ServiceTerms = {
  orderId: Hex;
  sliceId: Hex;
  termsHash: Hex;
  anchorPostId: Hex;
  payer: Address;
  seller: Address;
  treasury: Address;
  amount: bigint;
  refundWindowSeconds: number;
};
export type ServiceAuthorization = {
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
  signature: Hex;
};
export type ServiceDeposit = { terms: ServiceTerms; authorization: ServiceAuthorization };
export type ServiceRail = {
  chainId: number;
  escrow: Address;
  token: Address;
  router: Address;
  vault: Address;
  tokenName: string;
  tokenVersion: string;
};
export const serviceOrderId32 = (id: string) =>
  keccak256(toHex(`boutlet:paid-service:order:${id}`));
export const serviceSliceId32 = (id: string) =>
  keccak256(toHex(`boutlet:paid-service:slice:${id}`));
export const serviceDepositTag = keccak256(toHex('BOUTLET_SERVICE_DEPOSIT_V1'));

export function parseServiceTerms(input: unknown): ServiceTerms {
  if (!input || typeof input !== 'object') throw new Error('INVALID_SERVICE_TERMS');
  const value = input as Record<string, unknown>;
  const terms = {} as ServiceTerms;
  for (const field of ['orderId', 'sliceId', 'termsHash', 'anchorPostId'] as const) {
    if (
      typeof value[field] !== 'string' ||
      !/^0x[0-9a-f]{64}$/i.test(value[field]) ||
      /^0x0+$/i.test(value[field])
    )
      throw new Error('INVALID_SERVICE_ID');
    terms[field] = value[field].toLowerCase() as Hex;
  }
  for (const field of ['payer', 'seller', 'treasury'] as const) {
    if (
      typeof value[field] !== 'string' ||
      !isAddress(value[field]) ||
      /^0x0+$/i.test(value[field])
    )
      throw new Error('INVALID_SERVICE_ADDRESS');
    terms[field] = getAddress(value[field]);
  }
  if (typeof value.amount !== 'string' || !/^[1-9][0-9]{0,77}$/.test(value.amount))
    throw new Error('INVALID_SERVICE_AMOUNT');
  terms.amount = BigInt(value.amount);
  if (terms.amount >= 2n ** 256n) throw new Error('INVALID_SERVICE_AMOUNT');
  const window = value.refundWindowSeconds ?? 604800;
  if (
    typeof window !== 'number' ||
    !Number.isInteger(window) ||
    window < 259200 ||
    window > 604800 ||
    window % 86400 !== 0
  )
    throw new Error('INVALID_REFUND_WINDOW');
  terms.refundWindowSeconds = window;
  return terms;
}
export function parseServiceDeposit(input: unknown): ServiceDeposit {
  const body = input as { terms?: unknown; authorization?: Record<string, unknown> };
  const terms = parseServiceTerms(body?.terms);
  const a = body.authorization;
  if (
    !a ||
    typeof a.validAfter !== 'string' ||
    !/^[0-9]{1,13}$/.test(a.validAfter) ||
    typeof a.validBefore !== 'string' ||
    !/^[0-9]{1,13}$/.test(a.validBefore) ||
    typeof a.nonce !== 'string' ||
    !/^0x[0-9a-f]{64}$/i.test(a.nonce) ||
    typeof a.signature !== 'string' ||
    !/^0x[0-9a-f]{130}$/i.test(a.signature)
  )
    throw new Error('INVALID_SERVICE_AUTHORIZATION');
  return {
    terms,
    authorization: {
      validAfter: BigInt(a.validAfter),
      validBefore: BigInt(a.validBefore),
      nonce: a.nonce as Hex,
      signature: a.signature as Hex,
    },
  };
}
export function serviceTermsHash(terms: ServiceTerms): Hex {
  return keccak256(encodeAbiParameters([serviceTermsParameter], [terms]));
}
export function serviceDepositNonce(
  rail: ServiceRail,
  terms: ServiceTerms,
  validAfter: bigint,
  validBefore: bigint,
): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'address' },
        { type: 'address' },
        { type: 'address' },
        serviceTermsParameter,
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [
        serviceDepositTag,
        BigInt(rail.chainId),
        rail.escrow,
        rail.token,
        rail.router,
        rail.vault,
        terms,
        validAfter,
        validBefore,
      ],
    ),
  );
}
export function serviceDepositTypedData(
  rail: ServiceRail,
  deposit: Pick<ServiceDeposit, 'terms'> & {
    authorization: Pick<ServiceAuthorization, 'validAfter' | 'validBefore' | 'nonce'>;
  },
) {
  return {
    domain: {
      name: rail.tokenName,
      version: rail.tokenVersion,
      chainId: rail.chainId,
      verifyingContract: rail.token,
    },
    types: {
      ReceiveWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'ReceiveWithAuthorization',
    message: {
      from: deposit.terms.payer,
      to: rail.escrow,
      value: deposit.terms.amount,
      validAfter: deposit.authorization.validAfter,
      validBefore: deposit.authorization.validBefore,
      nonce: deposit.authorization.nonce,
    },
  } as const;
}
export function serviceDepositCall(rail: ServiceRail, deposit: ServiceDeposit) {
  const signature = deposit.authorization.signature.slice(2);
  let v = parseInt(signature.slice(128), 16);
  if (v < 27) v += 27;
  if (v !== 27 && v !== 28) throw new Error('INVALID_SERVICE_SIGNATURE');
  return {
    address: rail.escrow,
    abi: serviceEscrowAbi,
    functionName: 'deposit',
    args: [
      deposit.terms,
      {
        validAfter: deposit.authorization.validAfter,
        validBefore: deposit.authorization.validBefore,
        nonce: deposit.authorization.nonce,
        v,
        r: `0x${signature.slice(0, 64)}` as Hex,
        s: `0x${signature.slice(64, 128)}` as Hex,
      },
    ],
  } as const;
}
