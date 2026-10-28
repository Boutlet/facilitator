import {
  encodeFunctionData,
  type Hex,
  keccak256,
  parseEventLogs,
  toHex,
  zeroAddress,
} from 'viem';

import { address, bytes32, stringify } from './lib/bout-claim.js';
import { attachedGovernance, voterAddresses } from './lib/bout-governance.js';
import {
  attachedBOUT,
  connectBOUT,
  readBOUTState,
  requiredEnv,
  saveManifest,
  withManifestLock,
} from './lib/bout-runtime.js';

// No chain writes. The optional finalize mode adopts an already executed,
// canonical final governance handoff in the local deployment manifest only.
const context = await connectBOUT();
await withManifestLock(context.manifestPath, async () => {
  const { manifest, token, gateway } = await attachedBOUT(context);
  const { governor, timelock } = await attachedGovernance(
    context,
    token.address,
    gateway.address,
  );
  const targets = [token.address, gateway.address] as const;
  const values = [0n, 0n] as const;
  const calldatas = [
    encodeFunctionData({ abi: token.abi, functionName: 'acceptOwnership' }),
    encodeFunctionData({ abi: gateway.abi, functionName: 'acceptOwnership' }),
  ] as const;
  const description =
    process.env.BOUT_GOV_HANDOFF_DESCRIPTION ??
    `Boutlet: accept token ${token.address.toLowerCase()} and Gateway ${gateway.address.toLowerCase()} ownership in timelock governance`;
  const descriptionHash = keccak256(toHex(description));
  const proposalId = await governor.read.hashProposal([
    targets,
    values,
    calldatas,
    descriptionHash,
  ]);
  const state = await readBOUTState(context, token.address, gateway.address);
  const same = (left: string, right: string) =>
    left.toLowerCase() === right.toLowerCase();
  if (process.env.BOUT_GOV_HANDOFF_FINALIZE === '1') {
    if (
      !same(state.tokenOwner, timelock.address) ||
      !same(state.gatewayOwner, timelock.address) ||
      state.tokenPendingOwner !== zeroAddress ||
      state.gatewayPendingOwner !== zeroAddress ||
      (await governor.read.state([proposalId])) !== 7
    )
      throw new Error(
        'The exact ownership acceptance proposal has not executed for both proxies',
      );
    const hash = bytes32(requiredEnv('BOUT_GOV_EXECUTION_TX_HASH'));
    const receipt = await context.publicClient.getTransactionReceipt({ hash });
    const canonical = await context.publicClient.getBlock({
      blockNumber: receipt.blockNumber,
    });
    if (receipt.status !== 'success' || canonical.hash !== receipt.blockHash)
      throw new Error('Governance execution receipt is not canonical/successful');
    if (!context.local) {
      const finalized = await context.publicClient.getBlock({ blockTag: 'finalized' });
      if (finalized.number < receipt.blockNumber)
        throw new Error('Governance execution has not reached finalized status');
    }
    const events = parseEventLogs({
      abi: governor.abi,
      eventName: 'ProposalExecuted',
      logs: receipt.logs,
    });
    if (
      !events.some(
        (event) =>
          same(event.address, governor.address) && event.args.proposalId === proposalId,
      )
    )
      throw new Error('Receipt does not execute the prepared handoff proposal');
    if (!same(manifest.config.admin, timelock.address)) {
      const previousAdmin = manifest.config.admin;
      manifest.config.admin = address(timelock.address);
      manifest.governanceHandoffs ??= [];
      manifest.governanceHandoffs.push({
        previousAdmin,
        timelock: timelock.address,
        governor: governor.address,
        proposalId: proposalId.toString(),
        executionTx: hash,
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
      });
      await saveManifest(context.manifestPath, manifest);
    }
    console.log(
      stringify({
        status: 'GOVERNANCE_HANDOFF_ADOPTED',
        proposalId,
        admin: timelock.address,
        transactionSent: false,
      }),
    );
    return;
  }
  if (
    same(manifest.config.admin, timelock.address) &&
    same(state.tokenOwner, timelock.address) &&
    same(state.gatewayOwner, timelock.address)
  ) {
    console.log(
      stringify({
        status: 'ALREADY_GOVERNED',
        governor: governor.address,
        timelock: timelock.address,
        transactionSent: false,
      }),
    );
    return;
  }
  const proposer = address(requiredEnv('BOUT_GOV_PROPOSER_ADDRESS'));
  const voters = voterAddresses();
  const clock = BigInt(await token.read.clock());
  if (clock === 0n) throw new Error('A past governance snapshot is required');
  const snapshot = clock - 1n;
  const [supply, quorum, threshold, proposerVotes, ...votes] = await Promise.all([
    token.read.getPastTotalSupply([snapshot]),
    governor.read.quorum([snapshot]),
    governor.read.proposalThreshold(),
    token.read.getPastVotes([proposer, snapshot]),
    ...voters.map((voter) => token.read.getPastVotes([voter, snapshot])),
  ]);
  const availableVotes = votes.reduce((total, value) => total + value, 0n);
  if (!supply || !quorum || proposerVotes < threshold || availableVotes < quorum)
    throw new Error(
      'Initial reward issuance, delegation and one completed block must provide proposal threshold and non-zero quorum before handoff',
    );
  const adminTransactions: { to: string; data: Hex; value: string }[] = [];
  for (const [owner, pending, contract] of [
    [state.tokenOwner, state.tokenPendingOwner, token],
    [state.gatewayOwner, state.gatewayPendingOwner, gateway],
  ] as const) {
    if (
      !same(owner, manifest.config.admin) ||
      (!same(pending, zeroAddress) && !same(pending, timelock.address))
    )
      throw new Error(
        'Unexpected owner/pending owner during governance handoff preparation',
      );
    if (!same(pending, timelock.address))
      adminTransactions.push({
        to: contract.address,
        value: '0',
        data: encodeFunctionData({
          abi: contract.abi,
          functionName: 'transferOwnership',
          args: [timelock.address],
        }),
      });
  }
  console.log(
    stringify({
      status: 'GOVERNANCE_HANDOFF_PREPARED',
      transactionSent: false,
      snapshot,
      supply,
      quorum,
      threshold,
      proposer,
      proposerVotes,
      voters,
      availableVotes,
      adminTransactions,
      governorProposal: {
        to: governor.address,
        value: '0',
        data: encodeFunctionData({
          abi: governor.abi,
          functionName: 'propose',
          args: [targets, values, calldatas, description],
        }),
        targets,
        values,
        calldatas,
        description,
        proposalId,
      },
      next: 'Admin starts both transfers; holders propose, vote, queue and execute after the timelock. Recheck voting weights at the actual proposal snapshot. Finalize the verified receipt explicitly afterward.',
    }),
  );
});
