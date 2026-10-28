import { encodeFunctionData } from 'viem';

import { bytes32, stringify, uint256 } from './lib/bout-claim.js';
import { attachedBOUT, connectBOUT, requiredEnv } from './lib/bout-runtime.js';

const context = await connectBOUT();
const { token, gateway } = await attachedBOUT(context);
const domainKey = bytes32(requiredEnv('BOUT_DOMAIN_KEY32'));
const fundingKey = bytes32(requiredEnv('BOUT_FUNDING_KEY32'));
const environmentName = process.env.BOUT_REWARD_ENVIRONMENT ?? 'TESTNET';
if (
  !['TESTNET', 'MAINNET'].includes(environmentName) ||
  (!context.local && environmentName !== 'TESTNET')
) {
  throw new Error('GIWA Sepolia requires TESTNET; invalid reward environment');
}
const environment = environmentName === 'TESTNET' ? 0 : 1;
const distributionCap = uint256(requiredEnv('BOUT_DISTRIBUTION_CAP_ATOMIC'));
const fundingCap = uint256(requiredEnv('BOUT_FUNDING_CAP_ATOMIC'));
if (
  !distributionCap ||
  !fundingCap ||
  fundingCap > distributionCap ||
  distributionCap > (await token.read.issuanceLimit())
) {
  throw new Error('Require 0 < funding cap <= distribution cap <= token issuance limit');
}
const distribution = await gateway.read.distribution([domainKey]);
const funding = await gateway.read.funding([fundingKey]);
if (
  (distribution.exists && distribution.environment !== environment) ||
  (funding.exists && funding.domainKey32.toLowerCase() !== domainKey)
)
  throw new Error('Immutable funding context mismatch');
if (distributionCap < distribution.spent || fundingCap < funding.spent)
  throw new Error('Budget cannot be below cumulative spending');

const execute = process.env.BOUT_EXECUTE === '1';
if (
  execute &&
  (await gateway.read.owner()).toLowerCase() !==
    context.wallet.account.address.toLowerCase()
) {
  throw new Error(
    'Connected account must be Gateway owner; otherwise use the generated multisig calldata',
  );
}
const transactions: {
  to: string;
  data: string;
  value: string;
  label: string;
}[] = [];
async function action(
  label: string,
  data: `0x${string}`,
  send: () => Promise<`0x${string}`>,
) {
  transactions.push({ to: gateway.address, data, value: '0', label });
  if (execute) {
    const receipt = await context.publicClient.waitForTransactionReceipt({
      hash: await send(),
    });
    if (receipt.status !== 'success') throw new Error(`${label} reverted`);
    console.info(`${label}: ${receipt.transactionHash}`);
  }
}
if (
  !distribution.exists ||
  distribution.cap !== distributionCap ||
  !distribution.active
) {
  const args = [domainKey, environment, distributionCap, true] as const;
  await action(
    'configureDistribution',
    encodeFunctionData({
      abi: gateway.abi,
      functionName: 'configureDistribution',
      args,
    }),
    () => gateway.write.configureDistribution(args),
  );
}
if (!funding.exists || funding.cap !== fundingCap || !funding.active) {
  const args = [fundingKey, domainKey, fundingCap, true] as const;
  await action(
    'configureMintFunding',
    encodeFunctionData({
      abi: gateway.abi,
      functionName: 'configureMintFunding',
      args,
    }),
    () => gateway.write.configureMintFunding(args),
  );
}
if (process.env.BOUT_UNPAUSE === '1' && (await gateway.read.paused())) {
  const owner = (await gateway.read.owner()).toLowerCase();
  if (
    owner !== (await token.read.owner()).toLowerCase() ||
    owner !== (await attachedBOUT(context)).manifest.config.admin.toLowerCase()
  ) {
    throw new Error('Both ownership handoffs must be accepted before enabling claims');
  }
  await action(
    'unpause',
    encodeFunctionData({ abi: gateway.abi, functionName: 'unpause' }),
    () => gateway.write.unpause(),
  );
}
console.info(
  stringify({ mode: execute ? 'EXECUTED' : 'MULTISIG_CALLDATA', transactions }),
);
