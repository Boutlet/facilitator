import {
  type Address,
  encodeFunctionData,
  getContractAddress,
  keccak256,
  zeroAddress,
} from 'viem';

import { address, stringify, uint256 } from './lib/bout-claim.js';
import {
  assertDeploymentRoleSeparation,
  deploymentStatus,
  inspectConfigDrift,
} from './lib/bout-policy.js';
import {
  attachedBOUT,
  type BOUTManifest,
  checkedArtifactHashes,
  connectBOUT,
  type ContractKey,
  deploymentReference,
  implementationAddress,
  journalTransaction,
  loadManifest,
  readBOUTState,
  requiredEnv,
  saveManifest,
  withManifestLock,
} from './lib/bout-runtime.js';

const context = await connectBOUT();
const { viem, wallet, publicClient } = context;
const deployer = wallet.account.address;
const config = {
  admin: address(requiredEnv('BOUT_ADMIN_ADDRESS')),
  guardian: address(requiredEnv('BOUT_GUARDIAN_ADDRESS')),
  signer: address(requiredEnv('BOUT_CLAIM_SIGNER_ADDRESS')),
  issuanceLimit: uint256(requiredEnv('BOUT_ISSUANCE_LIMIT_ATOMIC')).toString(),
};
if (BigInt(config.issuanceLimit) > (1n << 208n) - 1n)
  throw new Error('BOUT issuance limit exceeds the ERC20Votes uint208 safety limit');
if (config.issuanceLimit === '0')
  throw new Error('An explicit positive cumulative issuance limit is required');
await withManifestLock(context.manifestPath, async () => {
  const previous = await loadManifest(context.manifestPath);
  const completed = Boolean(previous && previous.status !== 'DEPLOYING');
  // Completed deployments are checked against their approved release, including
  // upgrades with a new FQN, rather than whichever V1 sources are in this checkout.
  const artifactHashes = completed
    ? previous!.artifactHashes
    : await checkedArtifactHashes(context);
  if (
    previous &&
    (previous.chainId !== context.chainId ||
      (!completed && previous.deployer?.toLowerCase() !== deployer.toLowerCase()) ||
      stringify(previous.config) !== stringify(config) ||
      (!completed && stringify(previous.artifactHashes) !== stringify(artifactHashes)))
  ) {
    throw new Error(
      'Existing manifest configuration/artifacts differ. Inspect the existing deployment; do not replace its journal.',
    );
  }
  assertDeploymentRoleSeparation(
    { deployer: previous?.deployer ?? deployer, ...config },
    context.local,
  );
  if (previous && !context.local && !previous.reference)
    throw new Error(
      'Existing GIWA manifest has no pinned deployment reference; reconcile rather than inventing a baseline',
    );
  const reference = await deploymentReference(
    context,
    artifactHashes,
    previous?.reference,
  );
  const manifest: BOUTManifest = previous ?? {
    schemaVersion: 1,
    chainId: context.chainId,
    network: context.networkName,
    deployer,
    createdAt: new Date().toISOString(),
    config,
    artifactHashes,
    reference,
    contracts: {},
    journal: {},
    status: 'DEPLOYING',
  };
  async function report() {
    const { token, gateway } = await attachedBOUT(context);
    const state = await readBOUTState(context, token.address, gateway.address);
    const inspection = inspectConfigDrift(manifest.config, state, manifest.deployer, {
      allowPendingOwnership: manifest.status === 'AWAITING_ADMIN_ACCEPTANCE',
    });
    if (inspection.ownershipPending && (!state.claimsPaused || state.totalMinted > 0n))
      inspection.drift.push('claimsActivatedBeforeOwnershipAcceptance');
    const status = deploymentStatus({
      ownershipPending: inspection.ownershipPending,
      claimsPaused: state.claimsPaused,
      totalMinted: state.totalMinted,
    });
    console.info(
      stringify({
        status,
        manifest: context.manifestPath,
        token: token.address,
        gateway: gateway.address,
        ownershipPending: inspection.ownershipPending,
        drift: inspection.drift,
        claimsPaused: state.claimsPaused,
        totalMinted: state.totalMinted,
        tokenDomain: state.tokenDomain,
        claimDomain: state.claimDomain,
        next: inspection.ownershipPending
          ? 'Final admin must accept ownership on BOTH proxies.'
          : status === 'LIVE'
            ? 'Existing deployment verified; no transaction was sent.'
            : 'Register approved budgets and enable claims through governance.',
      }),
    );
    if (inspection.drift.length)
      throw new Error(`Configuration drift: ${inspection.drift.join(', ')}`);
    if (manifest.status !== status) {
      manifest.status = status;
      await saveManifest(context.manifestPath, manifest);
    }
    return status;
  }
  // A completed bootstrap is inspection-only, even after unpause/mint or while
  // governance acceptance is pending. Never resend deployment/setup transactions.
  if (completed) {
    await report();
    return;
  }
  if ((await publicClient.getBalance({ address: deployer })) === 0n)
    throw new Error('Deployer has no gas balance');
  await saveManifest(context.manifestPath, manifest);
  async function deploy(
    key: ContractKey,
    artifact: string,
    send: (nonce: number) => Promise<`0x${string}`>,
  ): Promise<Address> {
    const recorded = manifest.contracts[key];
    if (recorded?.runtimeCodeHash) {
      const code = await publicClient.getCode({ address: recorded.address });
      if (!code || keccak256(code) !== recorded.runtimeCodeHash)
        throw new Error(`Deployment code mismatch: ${key}`);
      return recorded.address;
    }
    const receipt = await journalTransaction(
      context,
      manifest,
      `deploy:${key}`,
      async (nonce) => {
        const expectedAddress = getContractAddress({
          from: deployer,
          nonce: BigInt(nonce),
        });
        manifest.contracts[key] = { address: expectedAddress, artifact };
        await saveManifest(context.manifestPath, manifest);
        return send(nonce);
      },
    );
    const record = manifest.contracts[key];
    if (
      !record ||
      receipt.contractAddress?.toLowerCase() !== record.address.toLowerCase()
    )
      throw new Error(`Invalid deployment receipt: ${key}`);
    const code = await publicClient.getCode({ address: record.address });
    if (!code || code === '0x') throw new Error(`Missing deployed code: ${key}`);
    record.runtimeCodeHash = keccak256(code);
    await saveManifest(context.manifestPath, manifest);
    return record.address;
  }

  // Explicit nonces bind the persisted pre-broadcast intent to the CREATE address.
  const tokenArtifact = await context.artifacts.readArtifact('BOUTToken');
  const tokenProxyArtifact = await context.artifacts.readArtifact('BOUTTokenProxy');
  const gatewayArtifact = await context.artifacts.readArtifact('RewardClaimGateway');
  const gatewayProxyArtifact = await context.artifacts.readArtifact(
    'RewardClaimGatewayProxy',
  );
  const tokenImplementation = await deploy('tokenImplementation', 'BOUTToken', (nonce) =>
    wallet.deployContract({
      abi: tokenArtifact.abi,
      bytecode: tokenArtifact.bytecode,
      args: [],
      nonce,
    }),
  );
  const tokenABI = tokenArtifact.abi;
  const tokenInitialization = encodeFunctionData({
    abi: tokenABI,
    functionName: 'initialize',
    args: [deployer, config.guardian, BigInt(config.issuanceLimit)],
  });
  const tokenAddress = await deploy('token', 'BOUTTokenProxy', (nonce) =>
    wallet.deployContract({
      abi: tokenProxyArtifact.abi,
      bytecode: tokenProxyArtifact.bytecode,
      args: [tokenImplementation, tokenInitialization],
      nonce,
    }),
  );
  const gatewayImplementation = await deploy(
    'gatewayImplementation',
    'RewardClaimGateway',
    (nonce) =>
      wallet.deployContract({
        abi: gatewayArtifact.abi,
        bytecode: gatewayArtifact.bytecode,
        args: [],
        nonce,
      }),
  );
  const gatewayABI = gatewayArtifact.abi;
  const gatewayInitialization = encodeFunctionData({
    abi: gatewayABI,
    functionName: 'initialize',
    args: [tokenAddress, deployer, config.signer, config.guardian],
  });
  const gatewayAddress = await deploy('gateway', 'RewardClaimGatewayProxy', (nonce) =>
    wallet.deployContract({
      abi: gatewayProxyArtifact.abi,
      bytecode: gatewayProxyArtifact.bytecode,
      args: [gatewayImplementation, gatewayInitialization],
      nonce,
    }),
  );
  const token = await viem.getContractAt('BOUTToken', tokenAddress);
  const gateway = await viem.getContractAt('RewardClaimGateway', gatewayAddress);
  const boundGateway = await token.read.gateway();
  if (boundGateway === zeroAddress)
    await journalTransaction(context, manifest, 'bindGateway', (nonce) =>
      token.write.initializeGateway([gatewayAddress], { nonce }),
    );
  else if (boundGateway.toLowerCase() !== gatewayAddress.toLowerCase())
    throw new Error('Token is bound to a different permanent Gateway');

  const [tokenImpl, gatewayImpl] = await Promise.all([
    implementationAddress(context, tokenAddress),
    implementationAddress(context, gatewayAddress),
  ]);
  if (
    tokenImpl.toLowerCase() !== tokenImplementation.toLowerCase() ||
    gatewayImpl.toLowerCase() !== gatewayImplementation.toLowerCase() ||
    (await gateway.read.token()).toLowerCase() !== tokenAddress.toLowerCase() ||
    (await token.read.gateway()).toLowerCase() !== gatewayAddress.toLowerCase() ||
    (await token.read.name()) !== 'BOUT' ||
    (await token.read.decimals()) !== 18 ||
    (await token.read.totalMinted()) !== 0n ||
    (await token.read.guardian()).toLowerCase() !== config.guardian.toLowerCase() ||
    (await gateway.read.guardian()).toLowerCase() !== config.guardian.toLowerCase() ||
    (await token.read.issuanceLimit()).toString() !== config.issuanceLimit ||
    (await gateway.read.signer()).toLowerCase() !== config.signer.toLowerCase() ||
    !(await gateway.read.paused())
  )
    throw new Error('Post-deployment invariant failed');

  async function handoff(
    label: string,
    currentOwner: Address,
    pendingOwner: Address,
    send: (nonce: number) => Promise<`0x${string}`>,
  ) {
    if (currentOwner.toLowerCase() === config.admin.toLowerCase()) return;
    if (currentOwner.toLowerCase() !== deployer.toLowerCase())
      throw new Error(`Unexpected ${label} owner`);
    if (pendingOwner.toLowerCase() !== config.admin.toLowerCase()) {
      await journalTransaction(context, manifest, `handoff:${label}`, send);
    }
  }
  await handoff(
    'token',
    await token.read.owner(),
    await token.read.pendingOwner(),
    (nonce) => token.write.transferOwnership([config.admin], { nonce }),
  );
  await handoff(
    'gateway',
    await gateway.read.owner(),
    await gateway.read.pendingOwner(),
    (nonce) => gateway.write.transferOwnership([config.admin], { nonce }),
  );
  const state = await readBOUTState(context, tokenAddress, gatewayAddress);
  const inspection = inspectConfigDrift(manifest.config, state, manifest.deployer);
  if (inspection.drift.length)
    throw new Error(`Configuration drift: ${inspection.drift.join(', ')}`);
  manifest.status = deploymentStatus({
    ownershipPending: inspection.ownershipPending,
    claimsPaused: state.claimsPaused,
    totalMinted: state.totalMinted,
  });
  await saveManifest(context.manifestPath, manifest);
  await report();
});
