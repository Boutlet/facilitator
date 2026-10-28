import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  address,
  bytes32,
  claimTypedData,
  derivePayoutId,
  hashFundingLegId,
  stringify,
  uint256,
} from './lib/bout-claim.js';
import { attachedBOUT, connectBOUT, requiredEnv } from './lib/bout-runtime.js';

const context = await connectBOUT();
const { token, gateway } = await attachedBOUT(context);
const account = privateKeyToAccount(requiredEnv('BOUT_TEST_SIGNER_PRIVATE_KEY') as Hex);
if (account.address.toLowerCase() !== (await gateway.read.signer()).toLowerCase())
  throw new Error('Test signer does not match Gateway signer');
const id = requiredEnv('BOUT_SMOKE_REWARD_ID'); // stable across retries; never a random attempt ID
const payoutId = derivePayoutId(id, 0);
if (await gateway.read.consumedClaimId([payoutId]))
  throw new Error('Smoke reward already paid. Reconcile it; do not silently mint again.');
const block = await context.publicClient.getBlock();
const claim = {
  domainKey32: bytes32(requiredEnv('BOUT_DOMAIN_KEY32')),
  claimId32: payoutId,
  payoutId32: payoutId,
  fundingKey32: bytes32(requiredEnv('BOUT_FUNDING_KEY32')),
  fundingLegIdHash32: hashFundingLegId(`smoke:${id}`),
  fundingLegRevision: 0n,
  environment: 0,
  fundingKind: 0,
  payoutMethod: 0,
  token: token.address,
  recipient: address(requiredEnv('BOUT_SMOKE_RECIPIENT')),
  amountAtomic: uint256(requiredEnv('BOUT_SMOKE_AMOUNT_ATOMIC')),
  claimRevision: 0n,
  ledgerVersion: 1n,
  nonce: `0x${randomBytes(32).toString('hex')}` as Hex,
  validAfter: block.timestamp - 1n,
  deadline: block.timestamp + 600n,
  signerEpoch: await gateway.read.signerEpoch(),
};
const signature = await account.signTypedData(
  claimTypedData(context.chainId, gateway.address, claim),
);
const before = await token.read.balanceOf([claim.recipient]);
const receipt = await context.publicClient.waitForTransactionReceipt({
  hash: await gateway.write.claim([claim, signature]),
});
assert.equal(receipt.status, 'success');
assert.equal(await token.read.balanceOf([claim.recipient]), before + claim.amountAtomic);
assert.equal(await gateway.read.consumedClaimId([payoutId]), true);
await assert.rejects(gateway.simulate.claim([claim, signature]));
console.info(
  stringify({
    status: 'SMOKE_PASSED_MINED_NOT_FINAL',
    hash: receipt.transactionHash,
    claimId32: payoutId,
    amountAtomic: claim.amountAtomic,
  }),
);
