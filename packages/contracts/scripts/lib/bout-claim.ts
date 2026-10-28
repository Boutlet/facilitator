import {
  type Address,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  type Hex,
  isAddress,
  isHex,
  keccak256,
  toHex,
} from 'viem';

export const BOUT_DECIMALS = 18;
export const UINT256_MAX = (1n << 256n) - 1n;
export const RewardEnvironment = { TESTNET: 0, MAINNET: 1 } as const;
export const FundingKind = { PLATFORM_MINT: 0, USER_ESCROW: 1 } as const;
export const PayoutMethod = { MINT: 0, ESCROW_TRANSFER: 1 } as const;
export const CLAIM_SCHEMA_VERSION = 'boutlet.reward-claim.v1';
export const CLAIM_DOMAIN_NAME = 'BoutletRewardClaim';
export const CLAIM_DOMAIN_VERSION = '1';

export const rewardClaimTypes = {
  RewardClaim: [
    { name: 'domainKey32', type: 'bytes32' },
    { name: 'claimId32', type: 'bytes32' },
    { name: 'payoutId32', type: 'bytes32' },
    { name: 'fundingKey32', type: 'bytes32' },
    { name: 'fundingLegIdHash32', type: 'bytes32' },
    { name: 'fundingLegRevision', type: 'uint256' },
    { name: 'environment', type: 'uint8' },
    { name: 'fundingKind', type: 'uint8' },
    { name: 'payoutMethod', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'recipient', type: 'address' },
    { name: 'amountAtomic', type: 'uint256' },
    { name: 'claimRevision', type: 'uint256' },
    { name: 'ledgerVersion', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'signerEpoch', type: 'uint256' },
  ],
} as const;

export interface ClaimAuthorization {
  domainKey32: Hex;
  claimId32: Hex;
  payoutId32: Hex;
  fundingKey32: Hex;
  fundingLegIdHash32: Hex;
  fundingLegRevision: bigint;
  environment: number;
  fundingKind: number;
  payoutMethod: number;
  token: Address;
  recipient: Address;
  amountAtomic: bigint;
  claimRevision: bigint;
  ledgerVersion: bigint;
  nonce: Hex;
  validAfter: bigint;
  deadline: bigint;
  signerEpoch: bigint;
}

const namespace = (value: string) => keccak256(toHex(value));
const idHash = (id: string) => {
  if (!id || id.trim() !== id) throw new Error('ID must be non-empty and canonical');
  return keccak256(toHex(id));
};

function environmentCode(environment: number): 0 | 1 {
  if (environment !== 0 && environment !== 1)
    throw new Error('Unsupported reward environment');
  return environment;
}

/** Independent of wallet, nonce, amount, funding changes, chain and deployment. */
export function derivePayoutId(rewardId: string, environment: number): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint8' }],
      [
        namespace('boutlet.reward.payout.v1'),
        idHash(rewardId),
        environmentCode(environment),
      ],
    ),
  );
}

export function deriveDomainKey(seasonId: string, environment: number): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint8' }],
      [
        namespace('boutlet.reward.distribution.v1'),
        idHash(seasonId),
        environmentCode(environment),
      ],
    ),
  );
}

export function deriveFundingKey(fundingLotId: string): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }],
      [namespace('boutlet.reward.funding.v1'), idHash(fundingLotId)],
    ),
  );
}

export function hashFundingLegId(fundingLegId: string): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }],
      [namespace('boutlet.reward.funding-leg.v1'), idHash(fundingLegId)],
    ),
  );
}

export function uint256(value: string, label = 'value'): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value))
    throw new Error(`${label} must be a canonical unsigned integer string`);
  const parsed = BigInt(value);
  if (parsed > UINT256_MAX) throw new Error(`${label} exceeds uint256`);
  return parsed;
}

export function unitsToAtomic(
  units: string,
  numerator: string,
  denominator: string,
): bigint {
  const u = uint256(units, 'units');
  const n = uint256(numerator, 'numerator');
  const d = uint256(denominator, 'denominator');
  if (u === 0n || n === 0n || d === 0n)
    throw new Error('Claim amount and conversion ratio must be positive');
  const product = u * n; // arbitrary precision; only the final result must fit uint256
  if (product % d !== 0n)
    throw new Error('Conversion must be exact; rounding is forbidden');
  const atomic = product / d;
  if (atomic === 0n || atomic > UINT256_MAX)
    throw new Error('Converted amount is outside positive uint256');
  return atomic;
}

export function address(value: string, label = 'address'): Address {
  if (!isAddress(value) || /^0x0{40}$/i.test(value))
    throw new Error(`${label} must be a non-zero EVM address`);
  return getAddress(value);
}

export function bytes32(value: string, label = 'bytes32'): Hex {
  if (
    !isHex(value, { strict: true }) ||
    value.length !== 66 ||
    /^0x0{64}$/i.test(value)
  ) {
    throw new Error(`${label} must be a non-zero 32-byte hex value`);
  }
  return value.toLowerCase() as Hex;
}

export function claimTypedData(
  chainId: number,
  gateway: Address,
  claim: ClaimAuthorization,
) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('Invalid chain ID');
  return {
    domain: {
      name: CLAIM_DOMAIN_NAME,
      version: CLAIM_DOMAIN_VERSION,
      chainId,
      verifyingContract: address(gateway),
    },
    types: rewardClaimTypes,
    primaryType: 'RewardClaim' as const,
    message: claim,
  };
}

export function hashClaim(
  chainId: number,
  gateway: Address,
  claim: ClaimAuthorization,
): Hex {
  return hashTypedData(claimTypedData(chainId, gateway, claim));
}

export function stringify(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) => (typeof item === 'bigint' ? item.toString() : item),
    2,
  );
}

/** Parse a signed payload without JS Number coercion or silent narrowing. */
export function parseClaim(value: unknown): ClaimAuthorization {
  if (!value || typeof value !== 'object') throw new Error('Claim must be an object');
  const input = value as Record<string, unknown>;
  const text = (key: string) => {
    if (typeof input[key] !== 'string') throw new Error(`${key} must be a string`);
    return input[key] as string;
  };
  const code = (key: string) => {
    if (
      !Number.isInteger(input[key]) ||
      (input[key] as number) < 0 ||
      (input[key] as number) > 255
    ) {
      throw new Error(`${key} must be a uint8 number`);
    }
    return input[key] as number;
  };
  const result: ClaimAuthorization = {
    domainKey32: bytes32(text('domainKey32')),
    claimId32: bytes32(text('claimId32')),
    payoutId32: bytes32(text('payoutId32')),
    fundingKey32: bytes32(text('fundingKey32')),
    fundingLegIdHash32: bytes32(text('fundingLegIdHash32')),
    fundingLegRevision: uint256(text('fundingLegRevision')),
    environment: code('environment'),
    fundingKind: code('fundingKind'),
    payoutMethod: code('payoutMethod'),
    token: address(text('token')),
    recipient: address(text('recipient')),
    amountAtomic: uint256(text('amountAtomic')),
    claimRevision: uint256(text('claimRevision')),
    ledgerVersion: uint256(text('ledgerVersion')),
    nonce: bytes32(text('nonce')),
    validAfter: uint256(text('validAfter')),
    deadline: uint256(text('deadline')),
    signerEpoch: uint256(text('signerEpoch')),
  };
  environmentCode(result.environment);
  if (
    result.claimId32 !== result.payoutId32 ||
    result.fundingKind !== 0 ||
    result.payoutMethod !== 0
  ) {
    throw new Error('V1 requires claimId32=payoutId32 and PLATFORM_MINT/MINT');
  }
  if (
    !result.amountAtomic ||
    !result.ledgerVersion ||
    !result.signerEpoch ||
    result.validAfter >= result.deadline
  ) {
    throw new Error('Invalid claim amount, version or validity window');
  }
  return result;
}
