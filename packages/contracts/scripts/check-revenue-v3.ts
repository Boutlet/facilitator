/** Read-only V3 contract/config drift check. */
import { network } from 'hardhat';
import { type Address, hashDomain } from 'viem';

import {
  address,
  paymentAssets,
  stakeAssets,
  stakeBounds,
  ZERO_ADDRESS,
} from './lib/revenue-v3-config.js';

const { viem, networkName } = await network.create();
const domainTypes = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
} as const;
const domainAbi = [
  {
    type: 'function',
    name: 'DOMAIN_SEPARATOR',
    inputs: [],
    outputs: [{ type: 'bytes32' }],
    stateMutability: 'view',
  },
] as const;
const publicClient = await viem.getPublicClient();
const vaultAddress = address(
  process.env.GIWA_CURATION_V3_VAULT_ADDRESS,
  'GIWA_CURATION_V3_VAULT_ADDRESS',
);
const signer = address(process.env.CURATION_SIGNER_ADDRESS, 'CURATION_SIGNER_ADDRESS');
const treasury = address(process.env.TREASURY_ADDRESS, 'TREASURY_ADDRESS');
const facilitator = address(process.env.FACILITATOR_ADDRESS, 'FACILITATOR_ADDRESS');
const expectedVaultOwner = process.env.VAULT_OWNER_ADDRESS
  ? address(process.env.VAULT_OWNER_ADDRESS, 'VAULT_OWNER_ADDRESS')
  : undefined;
const expectedRouterOwner = process.env.ROUTER_OWNER_ADDRESS
  ? address(process.env.ROUTER_OWNER_ADDRESS, 'ROUTER_OWNER_ADDRESS')
  : undefined;
const payments = paymentAssets(true);
const stakes = stakeAssets();
const bounds = stakeBounds(stakes);
const vault = await viem.getContractAt('CurationVaultV3', vaultAddress);
const code = await publicClient.getCode({ address: vaultAddress });
if (
  !code ||
  code === '0x' ||
  (await vault.read.VERSION()) !== 3n ||
  (await vault.read.REVENUE_POLICY()) !== 2n ||
  (await vault.read.RESERVE_RELEASE_DURATION()) !== 604800n
)
  throw new Error(`invalid V3 vault at ${vaultAddress}`);
if ((await vault.read.curationSigner()).toLowerCase() !== signer.toLowerCase())
  throw new Error('curation signer drift');
if (expectedVaultOwner) {
  const owner = await vault.read.owner();
  const pending = await vault.read.pendingOwner();
  if (owner.toLowerCase() !== expectedVaultOwner.toLowerCase()) {
    if (pending.toLowerCase() !== expectedVaultOwner.toLowerCase())
      throw new Error('vault owner drift');
    console.info('V3 vault ownership transfer awaits acceptOwnership()');
  }
}
const chainId = await publicClient.getChainId();
async function verifyDomain(
  token: Address,
  name: string,
  version: string,
  label: string,
) {
  const actual = await publicClient.readContract({
    address: token,
    abi: domainAbi,
    functionName: 'DOMAIN_SEPARATOR',
  });
  const expected = hashDomain({
    domain: { name, version, chainId: BigInt(chainId), verifyingContract: token },
    types: domainTypes,
  });
  if (actual.toLowerCase() !== expected.toLowerCase())
    throw new Error(`${label} EIP-712 domain drift`);
}

for (const asset of stakes) {
  const range = bounds.get(asset.address.toLowerCase());
  if (!range) throw new Error(`missing range for ${asset.symbol}`);
  const config = await vault.read.stakeAssetConfigs([asset.address]);
  if (
    config[0] !== asset.enabled ||
    config[1] !== range.minStakeAtomic ||
    config[2] !== range.maxStakePerPositionAtomic
  )
    throw new Error(`stake config drift: ${asset.symbol}`);
  const decimals = await publicClient.readContract({
    address: asset.address,
    abi: [
      {
        type: 'function',
        name: 'decimals',
        inputs: [],
        outputs: [{ type: 'uint8' }],
        stateMutability: 'view',
      },
    ],
    functionName: 'decimals',
  });
  if (decimals !== asset.decimals)
    throw new Error(`stake decimals drift: ${asset.symbol}`);
  if (asset.permit && asset.eip712Name && asset.eip712Version)
    await verifyDomain(
      asset.address,
      asset.eip712Name,
      asset.eip712Version,
      `stake ${asset.symbol}`,
    );
}
for (const asset of payments) {
  if (!asset.routerAddress) throw new Error(`missing router for ${asset.symbol}`);
  const enabled = await vault.read.paymentAssetConfigs([asset.address]);
  const routerAddress = await vault.read.routerForToken([asset.address]);
  if (
    enabled !== asset.enabled ||
    (asset.enabled &&
      routerAddress.toLowerCase() !== asset.routerAddress.toLowerCase()) ||
    (!asset.enabled && routerAddress !== ZERO_ADDRESS)
  )
    throw new Error(`payment config drift: ${asset.symbol}`);
  const routerCode = await publicClient.getCode({ address: asset.routerAddress });
  if (!routerCode || routerCode === '0x')
    throw new Error(`missing router code: ${asset.symbol}`);
  const router = await viem.getContractAt('RevenueRouterV2', asset.routerAddress);
  if (
    (await router.read.VERSION()) !== 2n ||
    (await router.read.REVENUE_POLICY()) !== 2n ||
    (await router.read.token()).toLowerCase() !== asset.address.toLowerCase() ||
    (await router.read.vault()).toLowerCase() !== vaultAddress.toLowerCase()
  )
    throw new Error(`router config drift: ${asset.symbol}`);
  if ((await router.read.treasury()).toLowerCase() !== treasury.toLowerCase())
    throw new Error(`treasury drift: ${asset.symbol}`);
  if (!(await router.read.facilitators([facilitator])))
    throw new Error(`facilitator permission drift: ${asset.symbol}`);
  if (expectedRouterOwner) {
    const owner = await router.read.owner();
    const pending = await router.read.pendingOwner();
    if (owner.toLowerCase() !== expectedRouterOwner.toLowerCase()) {
      if (pending.toLowerCase() !== expectedRouterOwner.toLowerCase())
        throw new Error(`router owner drift: ${asset.symbol}`);
      console.info(`${asset.symbol} router ownership transfer awaits acceptOwnership()`);
    }
  }
  if ((await vault.read.routers([asset.routerAddress])) !== asset.enabled)
    throw new Error(`router authorization drift: ${asset.symbol}`);
  const decimals = await publicClient.readContract({
    address: asset.address,
    abi: [
      {
        type: 'function',
        name: 'decimals',
        inputs: [],
        outputs: [{ type: 'uint8' }],
        stateMutability: 'view',
      },
    ],
    functionName: 'decimals',
  });
  if (decimals !== asset.decimals)
    throw new Error(`payment decimals drift: ${asset.symbol}`);
  await verifyDomain(
    asset.address,
    asset.eip712Name,
    asset.eip712Version,
    `payment ${asset.symbol}`,
  );
  console.info(
    `${asset.symbol}: token=${asset.address} router=${asset.routerAddress} enabled=${asset.enabled}`,
  );
}
console.info(`V3 contract/config checks passed on ${networkName}: vault=${vaultAddress}`);
