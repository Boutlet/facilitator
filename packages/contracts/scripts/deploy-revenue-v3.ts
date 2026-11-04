/**
 * Explicit V3 deployment for new posts. Legacy RevenueRouter/CurationVault remain untouched.
 *
 * A new vault is deployed only when GIWA_CURATION_V3_VAULT_ADDRESS is empty. If a previous run
 * created the vault and stopped, set that address and run this script again. It verifies the
 * vault and applies the remaining stake, payment, and router configuration without deploying
 * another vault. Steps that already match the chain are skipped.
 *
 * Required: GIWA_PAYMENT_ASSETS_JSON, GIWA_STAKE_ASSETS_JSON, V3_STAKE_BOUNDS_JSON,
 * CURATION_SIGNER_ADDRESS, TREASURY_ADDRESS, FACILITATOR_ADDRESS.
 * Optional: GIWA_CURATION_V3_VAULT_ADDRESS, VAULT_OWNER_ADDRESS, ROUTER_OWNER_ADDRESS,
 * WITHDRAWAL_COOLDOWN_SECONDS.
 */
import { network } from 'hardhat';
import { type Address, encodeFunctionData, hashDomain, type Hex } from 'viem';

import {
  address,
  type PaymentAsset,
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

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCode(contract: Address, label: string) {
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const code = await publicClient.getCode({ address: contract });
    if (code && code !== '0x') return;
    console.info(`${label} code is not visible yet (${attempt}/10)`);
    await sleep(1_500);
  }
  throw new Error(`${label} code was not visible at ${contract}`);
}

async function readUntil<T>(
  label: string,
  read: () => Promise<T>,
  matches: (value: T) => boolean,
): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      const value = await read();
      if (matches(value)) return value;
      last = value;
    } catch (error) {
      last = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!/returned no data|Cannot decode zero data/i.test(message)) throw error;
    }
    console.info(`${label} is not settled yet (${attempt}/10)`);
    await sleep(1_500);
  }
  throw new Error(`${label} did not reach the expected state: ${String(last)}`);
}

async function readWithRetry<T>(label: string, read: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!/returned no data|Cannot decode zero data/i.test(message)) throw error;
      console.info(`${label} is not readable yet (${attempt}/10)`);
      await sleep(1_500);
    }
  }
  throw lastError;
}

async function deploymentBlock(contract: Address): Promise<bigint> {
  const latest = await publicClient.getBlockNumber();
  let low = 0n;
  let high = latest;
  try {
    while (low < high) {
      const mid = (low + high) / 2n;
      const code = await publicClient.getCode({ address: contract, blockNumber: mid });
      if (!code || code === '0x') low = mid + 1n;
      else high = mid;
    }
    return low;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.info(`could not locate deployment block, using ${latest}: ${message}`);
    return latest;
  }
}

const payments = paymentAssets(false);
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
const configuredVault = process.env.GIWA_CURATION_V3_VAULT_ADDRESS;
const resume =
  configuredVault !== undefined &&
  configuredVault !== '' &&
  configuredVault.toLowerCase() !== ZERO_ADDRESS;
if (
  !resume &&
  payments.some((asset) => asset.routerAddress && asset.routerAddress !== ZERO_ADDRESS)
) {
  throw new Error(
    'payment routerAddress is already set; set GIWA_CURATION_V3_VAULT_ADDRESS to resume that vault',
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

let vault: Awaited<ReturnType<typeof viem.deployContract<'CurationVaultV3'>>>;
let startBlock: bigint;
if (!resume) {
  startBlock = (await publicClient.getBlockNumber()) + 1n;
  vault = await viem.deployContract('CurationVaultV3', [
    signer,
    deployerAddress,
    cooldown,
  ]);
  await waitForCode(vault.address, 'CurationVaultV3');
  console.info(`CurationVaultV3: ${vault.address}`);
} else {
  const vaultAddress = address(configuredVault, 'GIWA_CURATION_V3_VAULT_ADDRESS');
  const code = await publicClient.getCode({ address: vaultAddress });
  if (!code || code === '0x') {
    throw new Error(
      `GIWA_CURATION_V3_VAULT_ADDRESS has no code yet: ${vaultAddress}. Wait for the deployment transaction before resuming.`,
    );
  }
  vault = (await viem.getContractAt('CurationVaultV3', vaultAddress)) as Awaited<
    ReturnType<typeof viem.deployContract<'CurationVaultV3'>>
  >;
  startBlock = await deploymentBlock(vaultAddress);
  console.info(`resuming CurationVaultV3: ${vault.address} from block ${startBlock}`);
}
const version = await readWithRetry('vault VERSION', () => vault.read.VERSION());
const policy = await readWithRetry('vault REVENUE_POLICY', () =>
  vault.read.REVENUE_POLICY(),
);
const releaseDuration = await readWithRetry('vault RESERVE_RELEASE_DURATION', () =>
  vault.read.RESERVE_RELEASE_DURATION(),
);
const curationSigner = await readWithRetry('vault curationSigner', () =>
  vault.read.curationSigner(),
);
if (
  version !== 3n ||
  policy !== 2n ||
  releaseDuration !== 604800n ||
  curationSigner.toLowerCase() !== signer.toLowerCase()
)
  throw new Error('vault version/policy/signer mismatch');
if (resume) {
  const onchainCooldown = await vault.read.withdrawalCooldown();
  if (onchainCooldown !== cooldown) {
    throw new Error(
      `withdrawal cooldown is ${onchainCooldown}, config asks for ${cooldown}`,
    );
  }
  const owner = (await vault.read.owner()).toLowerCase();
  if (
    owner !== deployerAddress.toLowerCase() &&
    owner !== finalVaultOwner.toLowerCase()
  ) {
    throw new Error(`deployer cannot configure vault owned by ${owner}`);
  }
}

for (const asset of stakes) {
  const range = bounds.get(asset.address.toLowerCase());
  if (!range) throw new Error(`missing range for ${asset.symbol}`);
  const config = await vault.read.stakeAssetConfigs([asset.address]);
  if (
    config[0] === asset.enabled &&
    config[1] === range.minStakeAtomic &&
    config[2] === range.maxStakePerPositionAtomic
  ) {
    console.info(`setStakeAsset ${asset.symbol}: already configured`);
  } else {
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
}
for (const asset of payments) {
  const enabled = await vault.read.paymentAssetConfigs([asset.address]);
  if (enabled === asset.enabled) {
    console.info(`setPaymentAsset ${asset.symbol}: already configured`);
  } else {
    await writeAndWait(
      vault.write.setPaymentAsset([asset.address, asset.enabled]),
      `setPaymentAsset ${asset.symbol}`,
    );
  }
}

async function findDeployerRouter(token: Address): Promise<Address | undefined> {
  const chainId = await publicClient.getChainId();
  if (chainId !== 91342) return undefined;
  const url = new URL('https://sepolia-explorer.giwa.io/api');
  url.searchParams.set('module', 'account');
  url.searchParams.set('action', 'txlist');
  url.searchParams.set('address', deployerAddress);
  url.searchParams.set('sort', 'desc');
  url.searchParams.set('page', '1');
  url.searchParams.set('offset', '40');
  const response = await fetch(url);
  if (!response.ok) return undefined;
  const body = (await response.json()) as {
    result?: Array<{ contractAddress?: string }>;
  };
  const created = [
    ...new Set(
      (body.result ?? [])
        .map((tx) => tx.contractAddress)
        .filter((value): value is string => Boolean(value) && value !== ZERO_ADDRESS),
    ),
  ];
  for (const candidate of created) {
    try {
      const router = await viem.getContractAt('RevenueRouterV2', candidate as Address);
      const [version, policy, routerToken, routerVault, routerTreasury] =
        await Promise.all([
          router.read.VERSION(),
          router.read.REVENUE_POLICY(),
          router.read.token(),
          router.read.vault(),
          router.read.treasury(),
        ]);
      if (
        version === 2n &&
        policy === 2n &&
        routerToken.toLowerCase() === token.toLowerCase() &&
        routerVault.toLowerCase() === vault.address.toLowerCase() &&
        routerTreasury.toLowerCase() === treasury.toLowerCase()
      ) {
        return candidate as Address;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

const resolvedPayments: PaymentAsset[] = [];
for (const asset of payments) {
  let routerAddress = asset.routerAddress;
  const canonical = await vault.read.routerForToken([asset.address]);
  if (canonical !== ZERO_ADDRESS) {
    if (routerAddress && routerAddress.toLowerCase() !== canonical.toLowerCase()) {
      throw new Error(
        `${asset.symbol} JSON router ${routerAddress} does not match vault router ${canonical}`,
      );
    }
    routerAddress = canonical;
    console.info(`${asset.symbol} reuses router ${routerAddress}`);
  }
  let implementationAddress: Address | undefined;
  if (!routerAddress || routerAddress === ZERO_ADDRESS) {
    const existing = await findDeployerRouter(asset.address);
    if (existing) {
      routerAddress = existing;
      console.info(`${asset.symbol} reuses deployed router ${routerAddress}`);
    }
  }
  if (!routerAddress || routerAddress === ZERO_ADDRESS) {
    const implementation = await viem.deployContract('RevenueRouterV2', [
      asset.address,
      vault.address,
    ]);
    await waitForCode(implementation.address, `${asset.symbol} router implementation`);
    const initializationData = encodeFunctionData({
      abi: implementation.abi,
      functionName: 'initialize',
      args: [treasury, deployerAddress],
    });
    const proxy = await viem.deployContract('RevenueRouterProxy', [
      implementation.address,
      initializationData,
    ]);
    await waitForCode(proxy.address, `${asset.symbol} router proxy`);
    routerAddress = proxy.address;
    implementationAddress = implementation.address;
  }
  const router = await viem.getContractAt('RevenueRouterV2', routerAddress);
  const routerVersion = await readWithRetry(`${asset.symbol} router VERSION`, () =>
    router.read.VERSION(),
  );
  const routerPolicy = await readWithRetry(`${asset.symbol} router REVENUE_POLICY`, () =>
    router.read.REVENUE_POLICY(),
  );
  const routerToken = await router.read.token();
  const routerVault = await router.read.vault();
  const routerTreasury = await router.read.treasury();
  if (
    routerVersion !== 2n ||
    routerPolicy !== 2n ||
    routerToken.toLowerCase() !== asset.address.toLowerCase() ||
    routerVault.toLowerCase() !== vault.address.toLowerCase() ||
    routerTreasury.toLowerCase() !== treasury.toLowerCase()
  ) {
    throw new Error(`router verification failed for ${asset.symbol}`);
  }
  if (await router.read.facilitators([facilitator])) {
    console.info(`setFacilitator ${asset.symbol}: already configured`);
  } else {
    await writeAndWait(
      router.write.setFacilitator([facilitator, true]),
      `setFacilitator ${asset.symbol}`,
    );
  }
  await readUntil(
    `facilitator on ${asset.symbol}`,
    () => router.read.facilitators([facilitator]),
    (allowed) => allowed,
  );
  if (asset.enabled) {
    const allowed = await vault.read.routers([routerAddress]);
    const registered = await vault.read.routerForToken([asset.address]);
    if (allowed && registered.toLowerCase() === routerAddress.toLowerCase()) {
      console.info(`setRouter ${asset.symbol}: already configured`);
    } else {
      await writeAndWait(
        vault.write.setRouter([routerAddress, true]),
        `setRouter ${asset.symbol}`,
      );
    }
  }
  resolvedPayments.push({ ...asset, routerAddress });
  console.info(
    `${asset.symbol} implementation=${implementationAddress ?? 'existing'} proxy=${routerAddress}`,
  );
  if (finalRouterOwner.toLowerCase() !== deployerAddress.toLowerCase()) {
    const owner = (await router.read.owner()).toLowerCase();
    const pending = (await router.read.pendingOwner()).toLowerCase();
    const target = finalRouterOwner.toLowerCase();
    if (owner === target) {
      console.info(`${asset.symbol} router ownership already accepted`);
    } else if (pending === target) {
      console.info(`${asset.symbol} router owner must call acceptOwnership()`);
    } else if (owner !== deployerAddress.toLowerCase()) {
      throw new Error(
        `${asset.symbol} router owner ${owner} cannot transfer to ${finalRouterOwner}`,
      );
    } else {
      await writeAndWait(
        router.write.transferOwnership([finalRouterOwner]),
        `router.transferOwnership ${asset.symbol}`,
      );
      console.info(`${asset.symbol} router owner must call acceptOwnership()`);
    }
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
  if (!asset.routerAddress) throw new Error(`missing router for ${asset.symbol}`);
  const routerAddress = asset.routerAddress;
  const enabled = await readUntil(
    `${asset.symbol} payment asset`,
    () => vault.read.paymentAssetConfigs([asset.address]),
    (value) => value === asset.enabled,
  );
  const canonical = await readUntil(
    `${asset.symbol} router registration`,
    () => vault.read.routerForToken([asset.address]),
    (value) =>
      asset.enabled
        ? value.toLowerCase() === routerAddress.toLowerCase()
        : value === ZERO_ADDRESS,
  );
  if (
    enabled !== asset.enabled ||
    (asset.enabled && canonical.toLowerCase() !== routerAddress.toLowerCase()) ||
    (!asset.enabled && canonical !== ZERO_ADDRESS)
  ) {
    throw new Error(`payment/router config drift for ${asset.symbol}`);
  }
}
if (finalVaultOwner.toLowerCase() !== deployerAddress.toLowerCase()) {
  const owner = (await vault.read.owner()).toLowerCase();
  const pending = (await vault.read.pendingOwner()).toLowerCase();
  const target = finalVaultOwner.toLowerCase();
  if (owner === target) {
    console.info('V3 vault ownership already accepted');
  } else if (pending === target) {
    console.info('V3 vault owner must call acceptOwnership()');
  } else if (owner !== deployerAddress.toLowerCase()) {
    throw new Error(`vault owner ${owner} cannot transfer to ${finalVaultOwner}`);
  } else {
    await writeAndWait(
      vault.write.transferOwnership([finalVaultOwner]),
      'vault.transferOwnership',
    );
    console.info('V3 vault owner must call acceptOwnership()');
  }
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
