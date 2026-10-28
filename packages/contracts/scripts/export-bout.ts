import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { artifacts } from 'hardhat';
import { toHex } from 'viem';

import {
  CLAIM_DOMAIN_NAME,
  CLAIM_DOMAIN_VERSION,
  CLAIM_SCHEMA_VERSION,
  deriveDomainKey,
  deriveFundingKey,
  derivePayoutId,
  hashClaim,
  hashFundingLegId,
  rewardClaimTypes,
  stringify,
} from './lib/bout-claim.js';

// Offline integration bundle: ABI, portable viem helper and fixed protocol vectors.
const destination = resolve('bundle/bout');
await mkdir(destination, { recursive: true });
for (const name of [
  'BOUTToken',
  'RewardClaimGateway',
  'BOUTGovernor',
  'BOUTTimelock',
  'BOUTGovernanceBootstrap',
] as const) {
  await writeFile(
    resolve(destination, `${name}.abi.json`),
    `${stringify((await artifacts.readArtifact(name)).abi)}\n`,
  );
}
await copyFile(
  resolve(import.meta.dirname, 'lib/bout-claim.ts'),
  resolve(destination, 'bout-claim.ts'),
);
const claimId = derivePayoutId('reward-immutable-1', 0);
const claim = {
  domainKey32: deriveDomainKey('season-0', 0),
  claimId32: claimId,
  payoutId32: claimId,
  fundingKey32: deriveFundingKey('platform-lot-0'),
  fundingLegIdHash32: hashFundingLegId('leg-1'),
  fundingLegRevision: 0n,
  environment: 0,
  fundingKind: 0,
  payoutMethod: 0,
  token: '0x2222222222222222222222222222222222222222' as const,
  recipient: '0x3333333333333333333333333333333333333333' as const,
  amountAtomic: 1250000000000000000n,
  claimRevision: 0n,
  ledgerVersion: 1n,
  nonce: toHex(123n, { size: 32 }),
  validAfter: 1700000000n,
  deadline: 1700000600n,
  signerEpoch: 1n,
};
const chainId = 91342;
const gateway = '0x1111111111111111111111111111111111111111' as const;
await writeFile(
  resolve(destination, 'protocol-vectors.json'),
  `${stringify({
    schemaVersion: CLAIM_SCHEMA_VERSION,
    fixtureOnly: true,
    domain: {
      name: CLAIM_DOMAIN_NAME,
      version: CLAIM_DOMAIN_VERSION,
      chainId,
      verifyingContract: gateway,
    },
    types: rewardClaimTypes,
    primaryType: 'RewardClaim',
    message: claim,
    digest: hashClaim(chainId, gateway, claim),
  })}\n`,
);
console.info(
  `BOUT integration bundle exported to ${destination}; vector addresses are fixtures, not deployed contracts.`,
);
