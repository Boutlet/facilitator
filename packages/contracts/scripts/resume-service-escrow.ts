/**
 * Open the deployed GIWA Sepolia ServiceEscrow for deposits and settlement.
 *
 * Sends setPaused(false, false). Releases stay blocked while releasesPaused is true,
 * and settleEscrow also reverts while the router service-release pause is set, so this
 * clears that router pause when it is still on. The Paywall pause() flag is not touched.
 *
 * Run from packages/contracts:
 *   yarn services:resume:giwa
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { network } from 'hardhat';
import { type Address, getAddress, type Hex } from 'viem';

const DEPOSITOR = 1;
const WORKER_ROLES = 2 | 4 | 8 | 16;

const manifestPath =
  process.env.SERVICE_RELEASE_MANIFEST ??
  resolve(import.meta.dirname, '../service-release.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
  chainId: number;
  token: Address;
  vault: Address;
  existingRouter: Address;
  owner: Address;
  escrow: Address;
  depositor: Address;
  worker: Address;
};

const escrowAddress = getAddress(manifest.escrow);
const routerAddress = getAddress(manifest.existingRouter);
const tokenAddress = getAddress(manifest.token);
const vaultAddress = getAddress(manifest.vault);
const ownerAddress = getAddress(manifest.owner);
const depositorAddress = getAddress(manifest.depositor);
const workerAddress = getAddress(manifest.worker);

if (manifest.chainId !== 91342)
  throw new Error('This action is restricted to GIWA Sepolia');

const { viem, networkName } = await network.create();
if (networkName !== 'giwaSepolia') {
  throw new Error(`Refusing to broadcast on network ${networkName}`);
}

const publicClient = await viem.getPublicClient();
const [wallet] = await viem.getWalletClients();
const signer = getAddress(wallet.account.address);
const chainId = await publicClient.getChainId();
if (chainId !== 91342) throw new Error(`Unexpected chain ${chainId}`);
if (signer !== ownerAddress) {
  throw new Error(`Signer ${signer} is not the manifest owner ${ownerAddress}`);
}

const escrow = await viem.getContractAt('ServiceEscrow', escrowAddress);
const router = await viem.getContractAt('RevenueRouterV2', routerAddress);

async function writeAndWait(hashPromise: Promise<Hex>, label: string) {
  const hash = await hashPromise;
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${label} reverted: ${hash}`);
  console.info(`${label}: ${hash}`);
  return receipt;
}

const [escrowCode, routerCode] = await Promise.all([
  publicClient.getCode({ address: escrowAddress }),
  publicClient.getCode({ address: routerAddress }),
]);
if (!escrowCode || escrowCode === '0x')
  throw new Error(`No escrow code at ${escrowAddress}`);
if (!routerCode || routerCode === '0x')
  throw new Error(`No router code at ${routerAddress}`);

const [
  version,
  escrowOwner,
  escrowToken,
  escrowRouter,
  depositorRoles,
  workerRoles,
  routerVersion,
  routerPolicy,
  routerExtension,
  routerToken,
  routerVault,
  routerOwner,
  escrowAllowed,
  paywallPaused,
] = await Promise.all([
  escrow.read.VERSION(),
  escrow.read.owner(),
  escrow.read.token(),
  escrow.read.router(),
  escrow.read.operatorRoles([depositorAddress]),
  escrow.read.operatorRoles([workerAddress]),
  router.read.VERSION(),
  router.read.REVENUE_POLICY(),
  router.read.SERVICE_EXTENSION_VERSION(),
  router.read.token(),
  router.read.vault(),
  router.read.owner(),
  router.read.serviceEscrows([escrowAddress]),
  router.read.paused(),
]);

if (version !== 1n) throw new Error(`Unexpected escrow version ${version}`);
if (getAddress(escrowOwner) !== ownerAddress)
  throw new Error(`Escrow owner drift: ${escrowOwner}`);
if (getAddress(escrowToken) !== tokenAddress)
  throw new Error(`Escrow token drift: ${escrowToken}`);
if (getAddress(escrowRouter) !== routerAddress)
  throw new Error(`Escrow router drift: ${escrowRouter}`);
if (Number(depositorRoles) !== DEPOSITOR) {
  throw new Error(
    `Depositor ${depositorAddress} role is ${depositorRoles}, expected ${DEPOSITOR}`,
  );
}
if ((Number(workerRoles) & WORKER_ROLES) !== WORKER_ROLES) {
  throw new Error(
    `Worker ${workerAddress} role is ${workerRoles}, expected mask ${WORKER_ROLES}`,
  );
}
if (routerVersion !== 2n || routerPolicy !== 2n || routerExtension !== 1n) {
  throw new Error('Router is not the service-capable RevenueRouterV2');
}
if (
  getAddress(routerToken) !== tokenAddress ||
  getAddress(routerVault) !== vaultAddress
) {
  throw new Error('Router token or vault does not match the manifest');
}
if (getAddress(routerOwner) !== ownerAddress)
  throw new Error(`Router owner drift: ${routerOwner}`);
if (!escrowAllowed) throw new Error('Router has not allowlisted this ServiceEscrow');
if (paywallPaused) {
  throw new Error('Router Paywall pause is set. This script does not call unpause().');
}

const serviceReleasePaused = await router.read.serviceReleasePaused();
if (serviceReleasePaused) {
  await writeAndWait(
    router.write.setServiceReleasePaused([false]),
    'router.setServiceReleasePaused(false)',
  );
}

const [depositsPaused, releasesPaused] = await Promise.all([
  escrow.read.depositsPaused(),
  escrow.read.releasesPaused(),
]);
if (depositsPaused || releasesPaused) {
  await writeAndWait(
    escrow.write.setPaused([false, false]),
    'escrow.setPaused(false, false)',
  );
} else {
  console.info('Escrow deposits and releases are already open');
}

const [depositsAfter, releasesAfter, serviceReleaseAfter] = await Promise.all([
  escrow.read.depositsPaused(),
  escrow.read.releasesPaused(),
  router.read.serviceReleasePaused(),
]);
if (depositsAfter || releasesAfter || serviceReleaseAfter) {
  throw new Error(
    `Escrow is not fully open: depositsPaused=${depositsAfter} releasesPaused=${releasesAfter} serviceReleasePaused=${serviceReleaseAfter}`,
  );
}

console.info(
  JSON.stringify(
    {
      network: networkName,
      chainId,
      escrow: escrowAddress,
      router: routerAddress,
      depositsPaused: depositsAfter,
      releasesPaused: releasesAfter,
      serviceReleasePaused: serviceReleaseAfter,
      paywallPaused,
    },
    null,
    2,
  ),
);
