import { readFile } from 'node:fs/promises';

import { type Hex, isHex } from 'viem';

import { hashClaim, parseClaim, stringify } from './lib/bout-claim.js';
import { attachedBOUT, connectBOUT, requiredEnv } from './lib/bout-runtime.js';

// Consumes an already persisted authorization. This script never issues signatures.
const context = await connectBOUT();
const { token, gateway } = await attachedBOUT(context);
const input = JSON.parse(await readFile(requiredEnv('BOUT_CLAIM_FILE'), 'utf8'));
const claim = parseClaim(input.claim);
if (!isHex(input.signature, { strict: true }))
  throw new Error('Invalid signature encoding');
const signature = input.signature as Hex;
if (
  input.chainId !== context.chainId ||
  input.gateway?.toLowerCase() !== gateway.address.toLowerCase() ||
  claim.token.toLowerCase() !== token.address.toLowerCase() ||
  (!context.local && claim.environment !== 0)
) {
  throw new Error('Authorization chain/Gateway/token/environment mismatch');
}
const digest = hashClaim(context.chainId, gateway.address, claim);
if (digest !== (await gateway.read.hashClaim([claim])))
  throw new Error('Typed data digest mismatch');
if (await gateway.read.consumedClaimId([claim.claimId32])) {
  console.info(
    stringify({
      status: 'ALREADY_CONSUMED',
      claimId32: claim.claimId32,
      next: 'Reconcile the canonical ClaimPaid event; do not issue a new claim ID.',
    }),
  );
} else {
  await gateway.simulate.claim([claim, signature]);
  const hash = await gateway.write.claim([claim, signature]);
  // Persist this hash in the Server outbox before responding in a production integration.
  console.info(
    stringify({
      status: 'SUBMITTED',
      claimId32: claim.claimId32,
      hash,
      digest,
    }),
  );
  const receipt = await context.publicClient.waitForTransactionReceipt({
    hash,
  });
  if (receipt.status !== 'success') throw new Error(`Claim reverted: ${hash}`);
  console.info(
    stringify({
      status: 'MINED_NOT_FINAL',
      hash,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      next: 'Verify the complete ClaimPaid event, canonical inclusion and the frozen Distribution finality policy before CONFIRMED.',
    }),
  );
}
