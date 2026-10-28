import { resolve } from 'node:path';

import { encodeFunctionData, type Hex, keccak256, parseAbi } from 'viem';

import { address, stringify } from './lib/bout-claim.js';
import {
  attachedBOUT,
  connectBOUT,
  implementationAddress,
  implementationSlot,
  requiredEnv,
} from './lib/bout-runtime.js';
import {
  currentImplementation,
  implementationFromBuildInfo,
  validateBOUTImplementation,
  verifyBOUTReference,
  verifyCandidateRuntime,
} from './lib/bout-upgrade-validation.js';

// READ ONLY. Candidate deployment and multisig execution are separate reviewed operations.
const target = requiredEnv('BOUT_UPGRADE_TARGET');
if (target !== 'token' && target !== 'gateway')
  throw new Error('BOUT_UPGRADE_TARGET must be token or gateway');
const candidateName = requiredEnv('BOUT_UPGRADE_CONTRACT');
const candidateAddress = address(
  requiredEnv('BOUT_UPGRADE_IMPLEMENTATION'),
  'candidate implementation',
);
const reviewedCodeHash = requiredEnv('BOUT_UPGRADE_RUNTIME_CODE_HASH');
if (!/^0x[0-9a-fA-F]{64}$/.test(reviewedCodeHash))
  throw new Error(
    'BOUT_UPGRADE_RUNTIME_CODE_HASH must be an independently reviewed bytes32 hash',
  );
const referenceDirectory = resolve(requiredEnv('BOUT_UPGRADE_REFERENCE_DIR'));
const initializerData = process.env.BOUT_UPGRADE_INITIALIZER_DATA ?? '0x';
if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(initializerData))
  throw new Error('BOUT_UPGRADE_INITIALIZER_DATA must be even-length hex calldata');

const reference = await verifyBOUTReference(referenceDirectory);
const referenceName = reference.lock.targets[target];
const referenceIdentity = reference.lock.contracts[referenceName];
const candidate = await currentImplementation(candidateName);
const context = await connectBOUT();
const { manifest, token, gateway } = await attachedBOUT(context);
if (manifest.reference && reference.lockHash !== manifest.reference.lockHash)
  throw new Error('Upgrade reference differs from the deployment-pinned archive');
const proxy = target === 'token' ? token : gateway;
const record =
  manifest.contracts[
    target === 'token' ? 'tokenImplementation' : 'gatewayImplementation'
  ];
if (!record?.runtimeCodeHash)
  throw new Error(
    'Deployment manifest must record the current implementation and runtime hash',
  );
const expectedArtifactHash =
  manifest.artifactHashes[target === 'token' ? 'BOUTToken' : 'RewardClaimGateway'];
if (referenceIdentity.artifactHash.toLowerCase() !== expectedArtifactHash?.toLowerCase())
  throw new Error(
    'Reference archive does not match the implementation release in the deployment manifest',
  );
const currentAddress = await implementationAddress(context, proxy.address);
if (currentAddress.toLowerCase() !== record.address.toLowerCase())
  throw new Error(
    'On-chain implementation differs from the recorded release; reconcile before preparing another upgrade',
  );
if (
  [proxy.address, currentAddress, token.address, gateway.address].some(
    (value) => value.toLowerCase() === candidateAddress.toLowerCase(),
  )
)
  throw new Error(
    'Candidate must be a new standalone implementation, not a proxy or current implementation',
  );
const currentCode = await context.publicClient.getCode({
  address: currentAddress,
});
if (
  !currentCode ||
  keccak256(currentCode).toLowerCase() !== record.runtimeCodeHash.toLowerCase()
)
  throw new Error(
    'Current implementation runtime does not match the deployment manifest',
  );
const deployedReference = await implementationFromBuildInfo(
  referenceDirectory,
  referenceName,
  referenceIdentity.artifactHash,
);
verifyCandidateRuntime(deployedReference, currentCode);
const candidateCode = await context.publicClient.getCode({
  address: candidateAddress,
});
if (!candidateCode || candidateCode === '0x')
  throw new Error('Candidate implementation has no code');
const candidateRuntimeCodeHash = keccak256(candidateCode);
if (candidateRuntimeCodeHash.toLowerCase() !== reviewedCodeHash.toLowerCase())
  throw new Error('Candidate runtime differs from BOUT_UPGRADE_RUNTIME_CODE_HASH');
verifyCandidateRuntime(candidate, candidateCode);
const uuid = await context.publicClient.readContract({
  address: candidateAddress,
  abi: parseAbi(['function proxiableUUID() view returns (bytes32)']),
  functionName: 'proxiableUUID',
});
if (uuid !== implementationSlot)
  throw new Error('Candidate is not a compatible UUPS/ERC-1967 implementation');
const validation = await validateBOUTImplementation(candidate, {
  directory: referenceDirectory,
  fullyQualifiedName: referenceName,
  artifactHash: referenceIdentity.artifactHash,
});
const owner = await proxy.read.owner();
if (owner.toLowerCase() !== manifest.config.admin.toLowerCase())
  throw new Error(
    'Proxy ownership has not been accepted by the configured governance admin',
  );
const data = encodeFunctionData({
  abi: parseAbi([
    'function upgradeToAndCall(address newImplementation, bytes data) payable',
  ]),
  functionName: 'upgradeToAndCall',
  args: [candidateAddress, initializerData as Hex],
});
console.info(
  stringify({
    schemaVersion: 1,
    kind: 'BOUT_UPGRADE_PROPOSAL',
    chainId: context.chainId,
    target,
    to: proxy.address,
    value: '0',
    data,
    owner,
    currentImplementation: currentAddress,
    candidateImplementation: candidateAddress,
    candidateContract: candidate.fullyQualifiedName,
    candidateArtifactHash: candidate.artifactHash,
    candidateRuntimeCodeHash,
    initializerData,
    referenceDirectory,
    referenceLockHash: reference.lockHash,
    validation,
  }),
);
