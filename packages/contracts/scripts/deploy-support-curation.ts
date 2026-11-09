/**
 * Independent recommendation rail; never upgrades or reconfigures revenue-sharing vaults.
 * Required: SUPPORT_CURATION_TOKEN_ADDRESS. Optional: SUPPORT_CURATION_OWNER_ADDRESS,
 * SUPPORT_CURATION_COOLDOWN_SECONDS (default 86400), SUPPORT_CURATION_VAULT_ADDRESS.
 * A configured vault is verified and reused, preventing duplicate deployment on a resumed run.
 */
import { network } from 'hardhat';
import { type Address, getAddress, isAddress, zeroAddress } from 'viem';

function address(value: string | undefined, name: string): Address {
  if (!value || !isAddress(value) || value.toLowerCase() === zeroAddress) {
    throw new Error(`${name} must be a nonzero EVM address`);
  }
  return getAddress(value);
}

const { viem, networkName } = await network.create();
const [deployer] = await viem.getWalletClients();
const client = await viem.getPublicClient();
const token = address(
  process.env.SUPPORT_CURATION_TOKEN_ADDRESS,
  'SUPPORT_CURATION_TOKEN_ADDRESS',
);
const owner = address(
  process.env.SUPPORT_CURATION_OWNER_ADDRESS ?? deployer.account.address,
  'SUPPORT_CURATION_OWNER_ADDRESS',
);
const cooldownRaw = process.env.SUPPORT_CURATION_COOLDOWN_SECONDS ?? '86400';
if (!/^\d+$/.test(cooldownRaw))
  throw new Error('SUPPORT_CURATION_COOLDOWN_SECONDS must be an integer');
const cooldown = BigInt(cooldownRaw);
if (cooldown < 3600n || cooldown > 30n * 86400n)
  throw new Error('Cooldown must be 1 hour to 30 days');
const code = await client.getCode({ address: token });
if (!code || code === '0x') throw new Error('Support stake token has no deployed code');
const configuredAddress = process.env.SUPPORT_CURATION_VAULT_ADDRESS;
const vault = configuredAddress
  ? await viem.getContractAt(
      'SupportCurationVault',
      address(configuredAddress, 'SUPPORT_CURATION_VAULT_ADDRESS'),
    )
  : await viem.deployContract('SupportCurationVault', [token, owner, cooldown]);
if (getAddress(await vault.read.token()) !== token)
  throw new Error('Existing vault token differs from configuration');
if ((await vault.read.withdrawalCooldown()) !== cooldown)
  throw new Error('Existing vault cooldown differs from configuration');
if (getAddress(await vault.read.owner()) !== owner)
  throw new Error('Existing vault owner differs from configuration');
if ((await vault.read.VERSION()) !== 1n) throw new Error('Unsupported vault version');

console.info(
  JSON.stringify(
    {
      network: networkName,
      chainId: await client.getChainId(),
      vault: vault.address,
      token,
      owner,
      withdrawalCooldownSeconds: cooldown.toString(),
      observedBlock: (await client.getBlockNumber()).toString(),
      resumed: Boolean(configuredAddress),
      stakingPaused: await vault.read.paused(),
    },
    null,
    2,
  ),
);
console.info(
  'Record the actual deployment block as the Worker event cursor start. No revenue-sharing configuration was changed.',
);
