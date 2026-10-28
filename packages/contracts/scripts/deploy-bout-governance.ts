import { type Address, getContractAddress, keccak256 } from 'viem';

import { stringify } from './lib/bout-claim.js';
import {
  attachedGovernance,
  governanceArtifactHashes,
  governanceConfig,
  type GovernanceManifest,
  governanceManifestPath,
  loadGovernanceManifest,
  validateGovernanceCapacity,
} from './lib/bout-governance.js';
import {
  attachedBOUT,
  connectBOUT,
  journalTransaction,
  saveManifest,
  withManifestLock,
} from './lib/bout-runtime.js';

const context = await connectBOUT();
const { token, gateway } = await attachedBOUT(context);
const path = governanceManifestPath(context);
await withManifestLock(path, async () => {
  const previous = await loadGovernanceManifest(path);
  if (
    previous &&
    (previous.chainId !== context.chainId ||
      previous.token.toLowerCase() !== token.address.toLowerCase() ||
      previous.gateway.toLowerCase() !== gateway.address.toLowerCase())
  )
    throw new Error('Governance manifest binding differs; do not redeploy or replace it');
  if (previous?.status === 'READY') {
    const existing = await attachedGovernance(context, token.address, gateway.address);
    console.info(
      stringify({
        status: 'GOVERNANCE_READY',
        governor: existing.governor.address,
        timelock: existing.timelock.address,
        ownerChanged: false,
        transactionSent: false,
      }),
    );
    return;
  }
  const config = governanceConfig();
  if (previous && stringify(previous.config) !== stringify(config))
    throw new Error('Partial governance configuration differs');
  const artifactHashes = await governanceArtifactHashes(context);
  if (
    previous &&
    (stringify(previous.artifactHashes) !== stringify(artifactHashes) ||
      previous.deployer.toLowerCase() !== context.wallet.account.address.toLowerCase())
  )
    throw new Error('Partial governance deployment artifact/sender changed');
  const clock = BigInt(await token.read.clock());
  const now = (await context.publicClient.getBlock()).timestamp;
  validateGovernanceCapacity(config, clock, now, await token.read.issuanceLimit());
  const manifest: GovernanceManifest = previous ?? {
    schemaVersion: 1,
    chainId: context.chainId,
    deployer: context.wallet.account.address,
    token: token.address,
    gateway: gateway.address,
    config,
    artifactHashes,
    journal: {},
    status: 'DEPLOYING',
  };
  await saveManifest(path, manifest);
  // Reuse the persisted-intent journal, but keep governance and token records separate.
  const journalContext = { ...context, manifestPath: path };
  const artifact = await context.artifacts.readArtifact('BOUTGovernanceBootstrap');
  const receipt = await journalTransaction(
    journalContext,
    manifest,
    'deploy:bootstrap',
    async (nonce) => {
      manifest.bootstrap = {
        address: getContractAddress({
          from: context.wallet.account.address,
          nonce: BigInt(nonce),
        }),
        artifact: 'BOUTGovernanceBootstrap',
      };
      await saveManifest(path, manifest);
      return context.wallet.deployContract({
        abi: artifact.abi,
        bytecode: artifact.bytecode,
        args: [
          token.address,
          Number(config.votingDelayBlocks),
          Number(config.votingPeriodBlocks),
          BigInt(config.proposalThresholdAtomic),
          BigInt(config.quorumNumeratorPercent),
          BigInt(config.minDelaySeconds),
        ],
        nonce,
      });
    },
  );
  if (
    !manifest.bootstrap ||
    receipt.contractAddress?.toLowerCase() !== manifest.bootstrap.address.toLowerCase()
  )
    throw new Error('Unexpected governance bootstrap receipt');
  const bootstrap = await context.viem.getContractAt(
    'BOUTGovernanceBootstrap',
    manifest.bootstrap.address,
  );
  const [governorAddress, timelockAddress] = await Promise.all([
    bootstrap.read.governor(),
    bootstrap.read.timelock(),
  ]);
  async function record(address: Address, artifact: string) {
    const code = await context.publicClient.getCode({ address });
    if (!code || code === '0x') throw new Error(`Missing governance code: ${artifact}`);
    return { address, artifact, runtimeCodeHash: keccak256(code) };
  }
  manifest.bootstrap = await record(
    manifest.bootstrap.address,
    'BOUTGovernanceBootstrap',
  );
  manifest.governor = await record(governorAddress, 'BOUTGovernor');
  manifest.timelock = await record(timelockAddress, 'BOUTTimelock');
  manifest.status = 'READY';
  await saveManifest(path, manifest);
  await attachedGovernance(context, token.address, gateway.address);
  console.info(
    stringify({
      status: 'GOVERNANCE_READY',
      manifest: path,
      governor: governorAddress,
      timelock: timelockAddress,
      token: token.address,
      ownerChanged: false,
      next: 'Bootstrap initial rewards and delegate before preparing the explicit ownership handoff proposal.',
    }),
  );
});
