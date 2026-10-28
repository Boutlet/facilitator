import { stringify } from './lib/bout-claim.js';
import { deploymentStatus, inspectConfigDrift } from './lib/bout-policy.js';
import {
  attachedBOUT,
  connectBOUT,
  implementationAddress,
  readBOUTState,
  saveManifest,
  withManifestLock,
} from './lib/bout-runtime.js';

const context = await connectBOUT();
await withManifestLock(context.manifestPath, async () => {
  const { manifest, token, gateway } = await attachedBOUT(context);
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
      chainId: context.chainId,
      token: token.address,
      gateway: gateway.address,
      status,
      implementations: {
        token: await implementationAddress(context, token.address),
        gateway: await implementationAddress(context, gateway.address),
      },
      ...state,
      pendingOwnership: inspection.ownershipPending,
      drift: inspection.drift,
    }),
  );
  if (inspection.drift.length)
    throw new Error(`Configuration drift: ${inspection.drift.join(', ')}`);

  if (manifest.status !== status) {
    manifest.status = status;
    await saveManifest(context.manifestPath, manifest);
  }
});
