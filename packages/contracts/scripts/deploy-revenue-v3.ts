/**
 * Explicit V3 deployment for new posts. Legacy RevenueRouter/CurationVault remain untouched.
 * This is a one-shot operator script: persist its output before any retry; never rerun after
 * an interrupted broadcast without reconciling the chain and the transaction journal.
 *
 * Required: GIWA_PAYMENT_ASSETS_JSON, GIWA_STAKE_ASSETS_JSON, V3_STAKE_BOUNDS_JSON,
 * CURATION_SIGNER_ADDRESS, TREASURY_ADDRESS, FACILITATOR_ADDRESS.
 * Optional: VAULT_OWNER_ADDRESS, ROUTER_OWNER_ADDRESS, WITHDRAWAL_COOLDOWN_SECONDS.
 */
import { network } from 'hardhat';
import { encodeFunctionData, hashDomain, type Hex } from 'viem';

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
const [deployer] = await viem.getWalletClients();
const publicClient = await viem.getPublicClient();
const deployerAddress = deployer.account.address;

async function writeAndWait(hashPromise: Promise<Hex>, label: string) {
  const hash = await hashPromise;
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${label} reverted: ${hash}`);
  console.info(`${label}: ${hash}`);
  return receipt;
}

const payments = paymentAssets(false);
if (
  payments.some((asset) => asset.routerAddress && asset.routerAddress !== ZERO_ADDRESS)
) {
  throw new Error(
    'payment routerAddress is already set; use check-revenue-v3.ts instead of redeploying',
  );
}
const stakes = stakeAssets();
const bounds = stakeBounds(stakes);
const signer = address(process.env.CURATION_SIGNER_ADDRESS, 'CURATION_SIGNER_ADDRESS');
const treasury = address(process.env.TREASURY_ADDRESS, 'TREASURY_ADDRESS');
const facilitator = address(process.env.FACILITATOR_ADDRESS, 'FACILITATOR_ADDRESS');
const finalVaultOwner = process.env.VAULT_OWNER_ADDRESS
  ? address(process.env.VAULT_OWNER_ADDRESS, 'VAULT_OWNER_ADDRESS')
  : deployerAddress;
const finalRouterOwner = process.env.ROUTER_OWNER_ADDRESS
  ? address(process.env.ROUTER_OWNER_ADDRESS, 'ROUTER_OWNER_ADDRESS')
  : deployerAddress;
const cooldownRaw = process.env.WITHDRAWAL_COOLDOWN_SECONDS ?? '86400';
if (!/^\d+$/.test(cooldownRaw))
  throw new Error('WITHDRAWAL_COOLDOWN_SECONDS must be an integer');
const cooldown = BigInt(cooldownRaw);
if (cooldown < 3600n || cooldown > 30n * 86400n)
  throw new Error('withdrawal cooldown must be 1 hour to 30 days');
if (
  process.env.GIWA_CURATION_V3_VAULT_ADDRESS &&
  process.env.GIWA_CURATION_V3_VAULT_ADDRESS !== ZERO_ADDRESS
) {
  throw new Error(
    'GIWA_CURATION_V3_VAULT_ADDRESS is already set; use check-revenue-v3.ts instead of redeploying',
  );
}
const chainId = await publicClient.getChainId();
for (const asset of [...stakes, ...payments]) {
  const code = await publicClient.getCode({ address: asset.address });
  if (!code || code === '0x')
    throw new Error(
      `${asset.symbol} has no contract code on ${networkName}: ${asset.address}`,
    );
  const onchainDecimals = await publicClient.readContract({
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
  if (onchainDecimals !== asset.decimals)
    throw new Error(
      `${asset.symbol} decimal mismatch: config ${asset.decimals}, chain ${onchainDecimals}`,
    );
  const domainName = asset.eip712Name;
  const domainVersion = asset.eip712Version;
  if (domainName && domainVersion) {
    const actualDomain = await publicClient.readContract({
      address: asset.address,
      abi: domainAbi,
      functionName: 'DOMAIN_SEPARATOR',
    });
    const expectedDomain = hashDomain({
      domain: {
        name: domainName,
        version: domainVersion,
        chainId: BigInt(chainId),
        verifyingContract: asset.address,
      },
      types: domainTypes,
    });
    if (actualDomain.toLowerCase() !== expectedDomain.toLowerCase())
      throw new Error(`${asset.symbol} EIP-712 domain mismatch`);
  }
}

const startBlock = (await publicClient.getBlockNumber()) + 1n;
const vault = await viem.deployContract('CurationVaultV3', [
  signer,
  deployerAddress,
  cooldown,
]);
console.info(`CurationVaultV3: ${vault.address}`);
if (
  (await vault.read.VERSION()) !== 3n ||
  (await vault.read.REVENUE_POLICY()) !== 2n ||
  (await vault.read.RESERVE_RELEASE_DURATION()) !== 604800n ||
  (await vault.read.curationSigner()).toLowerCase() !== signer.toLowerCase()
)
  throw new Error('vault version/policy/signer mismatch');

for (const asset of stakes) {
  const range = bounds.get(asset.address.toLowerCase());
  if (!range) throw new Error(`missing range for ${asset.symbol}`);
  await writeAndWait(
    vault.write.setStakeAsset([
      asset.address,
      asset.enabled,
      range.minStakeAtomic,
      range.maxStakePerPositionAtomic,
    ]),
    `setStakeAsset ${asset.symbol}`,
  );
}
for (const asset of payments) {
  await writeAndWait(
    vault.write.setPaymentAsset([asset.address, asset.enabled]),
    `setPaymentAsset ${asset.symbol}`,
  );
}

const resolvedPayments = [];
for (const asset of payments) {
  const implementation = await viem.deployContract('RevenueRouterV2', [
    asset.address,
    vault.address,
  ]);
  const initializationData = encodeFunctionData({
    abi: implementation.abi,
    functionName: 'initialize',
    args: [treasury, deployerAddress],
  });
  const proxy = await viem.deployContract('RevenueRouterProxy', [
    implementation.address,
    initializationData,
  ]);
  const router = await viem.getContractAt('RevenueRouterV2', proxy.address);
  if (
    (await router.read.VERSION()) !== 2n ||
    (await router.read.REVENUE_POLICY()) !== 2n ||
    (await router.read.token()).toLowerCase() !== asset.address.toLowerCase() ||
    (await router.read.vault()).toLowerCase() !== vault.address.toLowerCase() ||
    (await router.read.treasury()).toLowerCase() !== treasury.toLowerCase()
  ) {
    throw new Error(`router verification failed for ${asset.symbol}`);
  }
  await writeAndWait(
    router.write.setFacilitator([facilitator, true]),
    `setFacilitator ${asset.symbol}`,
  );
  if (!(await router.read.facilitators([facilitator])))
    throw new Error(`facilitator not authorized on ${asset.symbol} router`);
  if (asset.enabled)
    await writeAndWait(
      vault.write.setRouter([router.address, true]),
      `setRouter ${asset.symbol}`,
    );
  resolvedPayments.push({ ...asset, routerAddress: router.address });
  console.info(
    `${asset.symbol} implementation=${implementation.address} proxy=${router.address}`,
  );
  if (finalRouterOwner.toLowerCase() !== deployerAddress.toLowerCase()) {
    await writeAndWait(
      router.write.transferOwnership([finalRouterOwner]),
      `router.transferOwnership ${asset.symbol}`,
    );
    console.info(`${asset.symbol} router owner must call acceptOwnership()`);
  }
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
    throw new Error(`stake config drift for ${asset.symbol}`);
}
for (const asset of resolvedPayments) {
  const enabled = await vault.read.paymentAssetConfigs([asset.address]);
  const canonical = await vault.read.routerForToken([asset.address]);
  if (
    enabled !== asset.enabled ||
    (asset.enabled && canonical.toLowerCase() !== asset.routerAddress.toLowerCase()) ||
    (!asset.enabled && canonical !== ZERO_ADDRESS)
  ) {
    throw new Error(`payment/router config drift for ${asset.symbol}`);
  }
}
if (finalVaultOwner.toLowerCase() !== deployerAddress.toLowerCase()) {
  await writeAndWait(
    vault.write.transferOwnership([finalVaultOwner]),
    'vault.transferOwnership',
  );
  console.info('V3 vault owner must call acceptOwnership()');
}

console.info('--- application configuration ---');
console.info(`GIWA_CURATION_V3_VAULT_ADDRESS=${vault.address}`);
console.info(`GIWA_CURATION_V3_START_BLOCK=${startBlock}`);
console.info('CURATION_V3_NEW_POSTS_ENABLED=false');
console.info(`GIWA_PAYMENT_ASSETS_JSON=${JSON.stringify(resolvedPayments)}`);
console.info(`GIWA_STAKE_ASSETS_JSON=${JSON.stringify(stakes)}`);
console.info(
  `V3_STAKE_BOUNDS_JSON=${JSON.stringify([...bounds.values()].map((entry) => ({ address: entry.address, minStakeAtomic: entry.minStakeAtomic.toString(), maxStakePerPositionAtomic: entry.maxStakePerPositionAtomic.toString() })))}`,
);
