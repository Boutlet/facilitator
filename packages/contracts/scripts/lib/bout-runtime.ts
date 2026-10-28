import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { artifacts, network } from 'hardhat';
import { type Address, encodeAbiParameters, type Hex, keccak256 } from 'viem';

import { address, stringify } from './bout-claim.js';
import {
  assertCanonicalManifestPath,
  assertReferenceIdentity,
  type ReferenceIdentity,
} from './bout-policy.js';
import { verifyBOUTReference } from './bout-upgrade-validation.js';

export const implementationSlot =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc' as const;
export type ContractKey =
  | 'tokenImplementation'
  | 'token'
  | 'gatewayImplementation'
  | 'gateway';
export interface JournalEntry {
  nonce: number;
  hash?: Hex;
  blockNumber?: string;
  blockHash?: Hex;
}
export interface DeploymentRecord {
  address: Address;
  artifact: string;
  runtimeCodeHash?: Hex;
}
export interface BOUTManifest {
  schemaVersion: 1;
  chainId: number;
  network: string;
  deployer: Address;
  createdAt: string;
  config: {
    admin: Address;
    guardian: Address;
    signer: Address;
    issuanceLimit: string;
  };
  artifactHashes: Record<string, Hex>;
  reference?: ReferenceIdentity & {
    directory: string;
    targets: { token: string; gateway: string };
  };
  governanceHandoffs?: {
    previousAdmin: Address;
    timelock: Address;
    governor: Address;
    proposalId: string;
    executionTx: Hex;
    blockNumber: string;
    blockHash: Hex;
  }[];
  contracts: Partial<Record<ContractKey, DeploymentRecord>>;
  journal: Record<string, JournalEntry>;
  status: 'DEPLOYING' | 'AWAITING_ADMIN_ACCEPTANCE' | 'READY_PAUSED' | 'LIVE';
}

export async function connectBOUT() {
  const connection = await network.create();
  const publicClient = await connection.viem.getPublicClient();
  const chainId = await publicClient.getChainId();
  const local = ['localhost', 'hardhatMainnet', 'hardhatOp', 'default'].includes(
    connection.networkName,
  );
  if (connection.networkName === 'giwaSepolia') {
    if (chainId !== 91342) throw new Error(`GIWA Sepolia chain mismatch: ${chainId}`);
  } else if (!local || ![31337, 1337].includes(chainId)) {
    throw new Error(
      `BOUT preparation scripts support local networks and GIWA Sepolia only: ${connection.networkName}/${chainId}`,
    );
  }
  const [wallet] = await connection.viem.getWalletClients();
  if (!wallet) throw new Error('A configured transaction account is required');
  const canonicalManifest = resolve(
    import.meta.dirname,
    '../../deployments',
    `chain-${chainId}`,
    'bout.json',
  );
  const manifestPath = process.env.BOUT_MANIFEST
    ? resolve(process.env.BOUT_MANIFEST)
    : canonicalManifest;
  assertCanonicalManifestPath(manifestPath, canonicalManifest, local);
  return {
    ...connection,
    artifacts,
    publicClient,
    wallet,
    chainId,
    local,
    manifestPath,
  };
}

export type BOUTContext = Awaited<ReturnType<typeof connectBOUT>>;

export async function loadManifest(path: string): Promise<BOUTManifest | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as BOUTManifest;
    if (value.schemaVersion !== 1 || !value.config || !value.contracts || !value.journal)
      throw new Error('Unsupported BOUT manifest');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function saveManifest<T>(path: string, manifest: T) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${stringify(manifest)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function withManifestLock<T>(
  path: string,
  action: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  const handle = await open(lockPath, 'wx');
  await handle.writeFile(`${process.pid}\n`);
  try {
    return await action();
  } finally {
    await handle.close();
    await unlink(lockPath);
  }
}

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** Verify an existing release archive before any GIWA broadcast and pin its identity. */
export async function deploymentReference(
  context: BOUTContext,
  artifactHashes: Record<string, Hex>,
  pinned?: BOUTManifest['reference'],
) {
  const directory = process.env.BOUT_REFERENCE_BUILD_INFO_DIR ?? pinned?.directory;
  if (!directory) {
    if (!context.local)
      throw new Error('BOUT_REFERENCE_BUILD_INFO_DIR is required before GIWA deployment');
    return undefined;
  }
  const verified = await verifyBOUTReference(resolve(directory));
  const reference: NonNullable<BOUTManifest['reference']> = {
    directory: resolve(directory),
    lockHash: verified.lockHash,
    targets: verified.lock.targets,
    artifactHashes: {
      BOUTToken: verified.lock.contracts[verified.lock.targets.token].artifactHash,
      RewardClaimGateway:
        verified.lock.contracts[verified.lock.targets.gateway].artifactHash,
    },
  };
  for (const name of ['BOUTToken', 'RewardClaimGateway'] as const) {
    if (
      reference.artifactHashes[name].toLowerCase() !== artifactHashes[name]?.toLowerCase()
    ) {
      throw new Error(`Reference archive does not match deployment artifact: ${name}`);
    }
  }
  if (pinned) assertReferenceIdentity(pinned, reference);
  return reference;
}

export async function attachedBOUT(context: BOUTContext) {
  const manifest = await loadManifest(context.manifestPath);
  if (!manifest || manifest.chainId !== context.chainId)
    throw new Error('No matching BOUT deployment manifest');
  if (!context.local && !manifest.reference)
    throw new Error(
      'GIWA manifest has no pinned deployment reference; reconcile it before operations',
    );
  if (manifest.reference)
    await deploymentReference(context, manifest.artifactHashes, manifest.reference);
  const tokenAddress = address(manifest.contracts.token?.address ?? '', 'manifest token');
  const gatewayAddress = address(
    manifest.contracts.gateway?.address ?? '',
    'manifest gateway',
  );
  for (const value of [tokenAddress, gatewayAddress]) {
    const code = await context.publicClient.getCode({ address: value });
    if (!code || code === '0x') throw new Error(`Missing contract at ${value}`);
  }
  for (const record of Object.values(manifest.contracts)) {
    const code = await context.publicClient.getCode({
      address: record.address,
    });
    if (!record.runtimeCodeHash || !code || keccak256(code) !== record.runtimeCodeHash)
      throw new Error(`Unapproved runtime code: ${record.address}`);
  }
  if (
    (await implementationAddress(context, tokenAddress)).toLowerCase() !==
      manifest.contracts.tokenImplementation?.address.toLowerCase() ||
    (await implementationAddress(context, gatewayAddress)).toLowerCase() !==
      manifest.contracts.gatewayImplementation?.address.toLowerCase()
  ) {
    throw new Error(
      'Unapproved implementation change. Reconcile the upgrade and manifest before further operations.',
    );
  }
  const token = await context.viem.getContractAt('BOUTToken', tokenAddress);
  const gateway = await context.viem.getContractAt('RewardClaimGateway', gatewayAddress);
  if (
    (await token.read.gateway()).toLowerCase() !== gatewayAddress.toLowerCase() ||
    (await gateway.read.token()).toLowerCase() !== tokenAddress.toLowerCase()
  )
    throw new Error('Token/Gateway wiring mismatch');
  return { manifest, token, gateway };
}

export async function readBOUTState(
  context: BOUTContext,
  tokenAddress: Address,
  gatewayAddress: Address,
) {
  const token = await context.viem.getContractAt('BOUTToken', tokenAddress);
  const gateway = await context.viem.getContractAt('RewardClaimGateway', gatewayAddress);
  const [
    name,
    symbol,
    decimals,
    totalSupply,
    totalMinted,
    issuanceLimit,
    tokenOwner,
    gatewayOwner,
    tokenPendingOwner,
    gatewayPendingOwner,
    tokenGuardian,
    gatewayGuardian,
    signer,
    signerEpoch,
    tokenPaused,
    claimsPaused,
    tokenDomain,
    claimDomain,
  ] = await Promise.all([
    token.read.name(),
    token.read.symbol(),
    token.read.decimals(),
    token.read.totalSupply(),
    token.read.totalMinted(),
    token.read.issuanceLimit(),
    token.read.owner(),
    gateway.read.owner(),
    token.read.pendingOwner(),
    gateway.read.pendingOwner(),
    token.read.guardian(),
    gateway.read.guardian(),
    gateway.read.signer(),
    gateway.read.signerEpoch(),
    token.read.paused(),
    gateway.read.paused(),
    token.read.eip712Domain(),
    gateway.read.eip712Domain(),
  ]);
  if (
    name !== 'BOUT' ||
    symbol !== 'BOUT' ||
    decimals !== 18 ||
    totalSupply > totalMinted ||
    totalMinted > issuanceLimit ||
    signerEpoch < 1n ||
    tokenDomain[1] !== 'BOUT' ||
    tokenDomain[2] !== '1' ||
    claimDomain[1] !== 'BoutletRewardClaim' ||
    claimDomain[2] !== '1' ||
    tokenDomain[3] !== BigInt(context.chainId) ||
    claimDomain[3] !== BigInt(context.chainId) ||
    tokenDomain[4].toLowerCase() !== tokenAddress.toLowerCase() ||
    claimDomain[4].toLowerCase() !== gatewayAddress.toLowerCase()
  ) {
    throw new Error('BOUT token/domain/supply invariant failed');
  }
  const votingClockMode = await token.read.CLOCK_MODE();
  if (votingClockMode !== 'mode=blocknumber&from=default')
    throw new Error('Unexpected BOUT voting clock mode');
  return {
    votingClockMode,
    totalBurned: totalMinted - totalSupply,
    tokenOwner,
    gatewayOwner,
    tokenPendingOwner,
    gatewayPendingOwner,
    tokenGuardian,
    gatewayGuardian,
    signer,
    issuanceLimit,
    totalMinted,
    totalSupply,
    signerEpoch,
    tokenPaused,
    claimsPaused,
    tokenDomain,
    claimDomain,
  };
}

/** Persist intent BEFORE broadcast. An unresolved intent is never silently sent again. */
export async function journalTransaction<
  T extends { journal: Record<string, JournalEntry> },
>(
  context: BOUTContext,
  manifest: T,
  label: string,
  send: (nonce: number) => Promise<Hex>,
) {
  let entry = manifest.journal[label];
  if (!entry) {
    const nonce = await context.publicClient.getTransactionCount({
      address: context.wallet.account.address,
      blockTag: 'pending',
    });
    entry = { nonce };
    manifest.journal[label] = entry;
    await saveManifest(context.manifestPath, manifest);
    entry.hash = await send(nonce);
    await saveManifest(context.manifestPath, manifest);
  } else if (!entry.hash) {
    throw new Error(
      `Unresolved broadcast intent ${label}, nonce ${entry.nonce}. Reconcile sender transactions before editing the journal; do not redeploy.`,
    );
  }
  const receipt = await context.publicClient.waitForTransactionReceipt({
    hash: entry.hash!,
  });
  if (receipt.transactionHash.toLowerCase() !== entry.hash!.toLowerCase())
    throw new Error(
      `${label} was replaced; reconcile the original intent before continuing`,
    );
  if (receipt.status !== 'success')
    throw new Error(
      `${label} reverted: ${entry.hash}; reconcile the journal before retrying`,
    );
  entry.blockNumber = receipt.blockNumber.toString();
  entry.blockHash = receipt.blockHash;
  await saveManifest(context.manifestPath, manifest);
  return receipt;
}

export async function implementationAddress(
  context: BOUTContext,
  proxy: Address,
): Promise<Address> {
  const slot = await context.publicClient.getStorageAt({
    address: proxy,
    slot: implementationSlot,
  });
  if (!slot || /^0x0+$/.test(slot))
    throw new Error(`Missing ERC-1967 implementation: ${proxy}`);
  return address(`0x${slot.slice(-40)}`);
}

export async function checkedArtifactHashes(
  context: BOUTContext,
): Promise<Record<string, Hex>> {
  const result: Record<string, Hex> = {};
  for (const name of [
    'BOUTToken',
    'BOUTTokenProxy',
    'RewardClaimGateway',
    'RewardClaimGatewayProxy',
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
