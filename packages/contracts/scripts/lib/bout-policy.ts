import { type Address, type Hex, zeroAddress } from 'viem';

export interface ReferenceIdentity {
  lockHash: string;
  artifactHashes: { BOUTToken: Hex; RewardClaimGateway: Hex };
}

export function assertReferenceIdentity(
  expected: ReferenceIdentity,
  actual: ReferenceIdentity,
): void {
  if (expected.lockHash !== actual.lockHash)
    throw new Error('Pinned reference archive checksum changed');
  for (const name of ['BOUTToken', 'RewardClaimGateway'] as const) {
    if (
      expected.artifactHashes[name].toLowerCase() !==
      actual.artifactHashes[name].toLowerCase()
    ) {
      throw new Error(`Pinned reference artifact changed: ${name}`);
    }
  }
}

export function assertCanonicalManifestPath(
  actual: string,
  canonical: string,
  isLocal: boolean,
): void {
  if (!isLocal && actual !== canonical)
    throw new Error(
      'GIWA requires the canonical deployments/chain-91342/bout.json manifest; importing another file must not create a new entitlement registry',
    );
}

export interface DeploymentRoles {
  deployer: Address;
  admin: Address;
  guardian: Address;
  signer: Address;
}

export function assertDeploymentRoleSeparation(
  roles: DeploymentRoles,
  isLocal: boolean,
): void {
  if (isLocal) return;
  const entries = Object.entries(roles);
  for (let i = 0; i < entries.length; ++i) {
    for (let j = i + 1; j < entries.length; ++j) {
      if (entries[i][1].toLowerCase() === entries[j][1].toLowerCase()) {
        throw new Error(
          `GIWA requires distinct ${entries[i][0]} and ${entries[j][0]} addresses`,
        );
      }
    }
  }
}

export interface ExpectedBOUTConfig {
  admin: Address;
  guardian: Address;
  signer: Address;
  issuanceLimit: string;
}

export interface ActualBOUTConfig {
  tokenOwner: Address;
  gatewayOwner: Address;
  tokenPendingOwner: Address;
  gatewayPendingOwner: Address;
  tokenGuardian: Address;
  gatewayGuardian: Address;
  signer: Address;
  issuanceLimit: bigint;
}

/** A requested two-step handoff is a valid pending state, not configuration drift. */
export function inspectConfigDrift(
  expected: ExpectedBOUTConfig,
  actual: ActualBOUTConfig,
  deployer: Address,
  options = { allowPendingOwnership: true },
) {
  const same = (left: string, right: string) =>
    left.toLowerCase() === right.toLowerCase();
  const drift: string[] = [];
  let ownershipPending = false;
  for (const prefix of ['token', 'gateway'] as const) {
    const ownerField = `${prefix}Owner` as const;
    const pendingField = `${prefix}PendingOwner` as const;
    if (same(actual[ownerField], expected.admin)) {
      if (!same(actual[pendingField], zeroAddress)) drift.push(pendingField);
    } else {
      ownershipPending = true;
      if (!options.allowPendingOwnership || !same(actual[ownerField], deployer))
        drift.push(ownerField);
      if (!same(actual[pendingField], expected.admin)) drift.push(pendingField);
    }
  }
  if (!same(actual.tokenGuardian, expected.guardian)) drift.push('tokenGuardian');
  if (!same(actual.gatewayGuardian, expected.guardian)) drift.push('gatewayGuardian');
  if (!same(actual.signer, expected.signer)) drift.push('signer');
  if (actual.issuanceLimit !== BigInt(expected.issuanceLimit))
    drift.push('issuanceLimit');
  return { ownershipPending, drift };
}

export function deploymentStatus(state: {
  ownershipPending: boolean;
  claimsPaused: boolean;
  totalMinted: bigint;
}) {
  if (state.ownershipPending) return 'AWAITING_ADMIN_ACCEPTANCE' as const;
  if (!state.claimsPaused || state.totalMinted > 0n) return 'LIVE' as const;
  return 'READY_PAUSED' as const;
}
