import { network } from 'hardhat';

const { viem } = await network.create({
  network: 'hardhatOp',
  chainType: 'op',
});

console.info('Sending transaction using the OP chain type');

const publicClient = await viem.getPublicClient();
const [senderClient] = await viem.getWalletClients();

console.info('Sending 1 wei from', senderClient.account.address, 'to itself');

const l1Gas = await publicClient.estimateL1Gas({
  account: senderClient.account.address,
  to: senderClient.account.address,
  value: 1n,
});

console.info('Estimated L1 gas:', l1Gas);

console.info('Sending L2 transaction');
const tx = await senderClient.sendTransaction({
  to: senderClient.account.address,
  value: 1n,
});

await publicClient.waitForTransactionReceipt({ hash: tx });

console.info('Transaction sent successfully');
