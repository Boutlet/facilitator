import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  type Address,
  encodeAbiParameters,
  type Hex,
  keccak256,
  zeroAddress,
} from 'viem';

import { address, uint256 } from './bout-claim.js';
import {
  type BOUTContext,
  type DeploymentRecord,
  type JournalEntry,
  requiredEnv,
} from './bout-runtime.js';

export interface GovernanceConfig {
  votingDelayBlocks: string;
  votingPeriodBlocks: string;
  proposalThresholdAtomic: string;
  quorumNumeratorPercent: string;
  minDelaySeconds: string;
}

export interface GovernanceManifest {
  schemaVersion: 1;
  chainId: number;
  deployer: Address;
  token: Address;
  gateway: Address;
  config: GovernanceConfig;
  /** Explicitly adopted later settings; genesis config/configHash never changes. */
  approvedSettings?: GovernanceConfig;
  artifactHashes: Record<string, Hex>;
  bootstrap?: DeploymentRecord;
  governor?: DeploymentRecord;
  timelock?: DeploymentRecord;
  journal: Record<string, JournalEntry>;
  status: 'DEPLOYING' | 'READY';
}

export function governanceConfig(): GovernanceConfig {
  const result = {
    votingDelayBlocks: uint256(requiredEnv('BOUT_GOV_VOTING_DELAY_BLOCKS')).toString(),
    votingPeriodBlocks: uint256(requiredEnv('BOUT_GOV_VOTING_PERIOD_BLOCKS')).toString(),
    proposalThresholdAtomic: uint256(
      requiredEnv('BOUT_GOV_PROPOSAL_THRESHOLD_ATOMIC'),
    ).toString(),
    quorumNumeratorPercent: uint256(
      requiredEnv('BOUT_GOV_QUORUM_NUMERATOR_PERCENT'),
    ).toString(),
    minDelaySeconds: uint256(requiredEnv('BOUT_GOV_TIMELOCK_DELAY_SECONDS')).toString(),
  };
  if (
    Object.values(result).some((value) => BigInt(value) === 0n) ||
    BigInt(result.votingDelayBlocks) > (1n << 48n) - 1n ||
    BigInt(result.votingPeriodBlocks) > (1n << 32n) - 1n ||
    BigInt(result.proposalThresholdAtomic) > (1n << 208n) - 1n ||
    BigInt(result.quorumNumeratorPercent) > 100n ||
    BigInt(result.minDelaySeconds) > (1n << 48n) - 1n
  ) {
    throw new Error(
      'Governance parameters must be positive and within clock/vote limits; quorum is 1..100 percent',
    );
  }
  return result;
}

export function validateGovernanceCapacity(
  config: GovernanceConfig,
  clock: bigint,
  timestamp: bigint,
  issuanceLimit: bigint,
): void {
  if (BigInt(config.proposalThresholdAtomic) > issuanceLimit)
    throw new Error('Proposal threshold exceeds the BOUT lifetime issuance limit');
  if (
    clock + BigInt(config.votingDelayBlocks) + BigInt(config.votingPeriodBlocks) >
      (1n << 48n) - 1n ||
    timestamp + BigInt(config.minDelaySeconds) > (1n << 48n) - 1n
  )
    throw new Error('Governance delay exceeds its clock range');
}

/**
 * Handoff preflight, assuming every declared voter remains trusted and votes.
 * All other existing supply and the complete remaining lifetime issuance are
 * conservatively assigned to an opposing coalition, irrespective of currently
 * configured funding budgets. This is not an on-chain restriction on proposals.
 */
export function assessGovernanceHandoffMintRisk(input: {
  pastSupply: bigint;
  currentSupply: bigint;
  totalMinted: bigint;
  issuanceLimit: bigint;
  pastTrustedVotes: bigint;
  currentTrustedVotes: bigint;
}) {
  const {
    pastSupply,
    currentSupply,
    totalMinted,
    issuanceLimit,
    pastTrustedVotes,
    currentTrustedVotes,
  } = input;
  if (
    Object.values(input).some((value) => value < 0n) ||
    currentSupply > totalMinted ||
    totalMinted > issuanceLimit ||
    pastTrustedVotes > pastSupply ||
    currentTrustedVotes > currentSupply
  )
    throw new Error('Invalid governance handoff supply/voting bounds');
  const remainingIssuance = issuanceLimit - totalMinted;
  const maxFutureSupply = currentSupply + remainingIssuance;
  const assessedTrustedVotes =
    pastTrustedVotes < currentTrustedVotes ? pastTrustedVotes : currentTrustedVotes;
  const majorityRequired = maxFutureSupply / 2n + 1n;
  return {
    remainingIssuance,
    maxFutureSupply,
    pastTrustedVotes,
    currentTrustedVotes,
    assessedTrustedVotes,
    majorityRequired,
    hasDefensiveMajority: assessedTrustedVotes >= majorityRequired,
    riskPolicy:
      'Declared voters must retain a strict majority against all other supply and all remaining issuance; their continued trust and actual voting are required.',
  };
}

export function governanceManifestPath(context: BOUTContext): string {
  const canonical = resolve(
    import.meta.dirname,
    '../../deployments',
    `chain-${context.chainId}`,
    'bout-governance.json',
  );
  const path = process.env.BOUT_GOVERNANCE_MANIFEST
    ? resolve(process.env.BOUT_GOVERNANCE_MANIFEST)
    : canonical;
  if (!context.local && path !== canonical)
    throw new Error('GIWA requires the canonical bout-governance.json manifest');
  return path;
}

export async function loadGovernanceManifest(
  path: string,
): Promise<GovernanceManifest | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as GovernanceManifest;
    if (
      value.schemaVersion !== 1 ||
      !value.config ||
      !value.journal ||
      !value.artifactHashes
    )
      throw new Error('Invalid governance manifest');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function governanceArtifactHashes(context: BOUTContext) {
  const result: Record<string, Hex> = {};
  for (const name of [
    'BOUTGovernor',
    'BOUTTimelock',
    'BOUTGovernanceBootstrap',
  ] as const) {
    const artifact = await context.artifacts.readArtifact(name);
    result[name] = keccak256(
      encodeAbiParameters(
        [{ type: 'bytes' }, { type: 'string' }],
        [artifact.bytecode, JSON.stringify(artifact.abi)],
      ),
    );
  }
  return result;
}

export function governanceConfigHash(
  chainId: number,
  token: Address,
  config: GovernanceConfig,
): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'uint256' },
        { type: 'address' },
        { type: 'uint48' },
        { type: 'uint32' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [
        BigInt(chainId),
        token,
        Number(config.votingDelayBlocks),
        Number(config.votingPeriodBlocks),
        BigInt(config.proposalThresholdAtomic),
        BigInt(config.quorumNumeratorPercent),
        BigInt(config.minDelaySeconds),
      ],
    ),
  );
}

/** Atomic bootstrap has no public setup/admin function. Read the immutable bindings. */
export async function attachedGovernance(
  context: BOUTContext,
  token: Address,
  gateway: Address,
) {
  const path = governanceManifestPath(context);
  const manifest = await loadGovernanceManifest(path);
  if (
    !manifest ||
    manifest.chainId !== context.chainId ||
    manifest.token.toLowerCase() !== token.toLowerCase() ||
    manifest.gateway.toLowerCase() !== gateway.toLowerCase()
  )
    throw new Error('No matching governance manifest');
  for (const record of [manifest.bootstrap, manifest.governor, manifest.timelock]) {
    if (!record?.runtimeCodeHash) throw new Error('Governance deployment is incomplete');
    const code = await context.publicClient.getCode({
      address: record.address,
    });
    if (!code || keccak256(code) !== record.runtimeCodeHash)
      throw new Error(`Governance runtime changed: ${record.address}`);
  }
  const bootstrap = await context.viem.getContractAt(
    'BOUTGovernanceBootstrap',
    manifest.bootstrap!.address,
  );
  const governor = await context.viem.getContractAt(
    'BOUTGovernor',
    manifest.governor!.address,
  );
  const timelock = await context.viem.getContractAt(
    'BOUTTimelock',
    manifest.timelock!.address,
  );
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const expected = manifest.approvedSettings ?? manifest.config;
  const [boundToken, boundGovernor, boundTimelock, configHash] = await Promise.all([
    bootstrap.read.token(),
    bootstrap.read.governor(),
    bootstrap.read.timelock(),
    bootstrap.read.configHash(),
  ]);
  if (
    !same(boundToken, token) ||
    !same(boundGovernor, governor.address) ||
    !same(boundTimelock, timelock.address) ||
    configHash !== governanceConfigHash(context.chainId, token, manifest.config) ||
    !same(await governor.read.token(), token) ||
    !same(await governor.read.timelock(), timelock.address) ||
    (await governor.read.CLOCK_MODE()) !== 'mode=blocknumber&from=default' ||
    (await governor.read.votingDelay()).toString() !== expected.votingDelayBlocks ||
    (await governor.read.votingPeriod()).toString() !== expected.votingPeriodBlocks ||
    (await governor.read.proposalThreshold()).toString() !==
      expected.proposalThresholdAtomic ||
    (await governor.read.quorumNumerator()).toString() !==
      expected.quorumNumeratorPercent ||
    (await timelock.read.getMinDelay()).toString() !== expected.minDelaySeconds
  ) {
    throw new Error(
      'Governance binding/settings drift; reconcile the approved proposal before adopting new settings',
    );
  }
  const [adminRole, proposerRole, cancelRole, executorRole] = await Promise.all([
    timelock.read.DEFAULT_ADMIN_ROLE(),
    timelock.read.PROPOSER_ROLE(),
    timelock.read.CANCELLER_ROLE(),
    timelock.read.EXECUTOR_ROLE(),
  ]);
  if (
    !(await timelock.read.governanceSealed()) ||
    !same(await timelock.read.governanceGovernor(), governor.address)
  )
    throw new Error('Governance timelock is not sealed to the approved Governor');
  for (const [role, member] of [
    [adminRole, timelock.address],
    [proposerRole, governor.address],
    [cancelRole, governor.address],
    [executorRole, zeroAddress],
  ] as const) {
    if (
      (await timelock.read.getRoleMemberCount([role])) !== 1n ||
      !same(await timelock.read.getRoleMember([role, 0n]), member)
    )
      throw new Error(
        'Governance timelock role membership differs from its exclusive policy',
      );
  }
  return { manifest, path, bootstrap, governor, timelock };
}

export function voterAddresses(): Address[] {
  const values = requiredEnv('BOUT_GOV_VOTER_ADDRESSES')
    .split(',')
    .map((item) => address(item.trim()));
  if (
    !values.length ||
    new Set(values.map((value) => value.toLowerCase())).size !== values.length
  )
    throw new Error('Initial governance voters must be non-empty and unique');
  return values;
}
