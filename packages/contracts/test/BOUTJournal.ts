import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { type Hex } from 'viem';

import {
  type BOUTContext,
  type BOUTManifest,
  journalTransaction,
  withManifestLock,
} from '../scripts/lib/bout-runtime.js';

const sender = '0x0000000000000000000000000000000000000001' as const;
const hash = `0x${'1'.repeat(64)}` as Hex;

async function fixture(
  run: (context: BOUTContext, manifest: BOUTManifest) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'bout-journal-test-'));
  const manifest: BOUTManifest = {
    schemaVersion: 1,
    chainId: 31337,
    network: 'localhost',
    deployer: sender,
    createdAt: 'test',
    config: {
      admin: sender,
      guardian: sender,
      signer: sender,
      issuanceLimit: '100',
    },
    artifactHashes: {},
    contracts: {},
    journal: {},
    status: 'DEPLOYING',
  };
  const context = {
    manifestPath: join(directory, 'bout.json'),
    wallet: { account: { address: sender } },
    publicClient: {
      getTransactionCount: async () => 7,
      waitForTransactionReceipt: async () => ({
        status: 'success',
        transactionHash: hash,
        blockNumber: 8n,
        blockHash: hash,
      }),
    },
  } as unknown as BOUTContext;
  try {
    await run(context, manifest);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('BOUT deployment recovery journal', () => {
  it('persists broadcast intent before sending and refuses to resend an ambiguous intent after a crash', async () =>
    fixture(async (context, manifest) => {
      let sent = 0;
      await assert.rejects(
        journalTransaction(context, manifest, 'deploy:token', async (nonce) => {
          ++sent;
          const persisted = JSON.parse(
            await readFile(context.manifestPath, 'utf8'),
          ) as BOUTManifest;
          assert.equal(persisted.journal['deploy:token'].nonce, 7);
          assert.equal(nonce, 7);
          throw new Error('Injected connection loss immediately after broadcast');
        }),
        /Injected/,
      );
      await assert.rejects(
        journalTransaction(context, manifest, 'deploy:token', async () => {
          ++sent;
          return hash;
        }),
        /Unresolved broadcast intent/,
      );
      assert.equal(sent, 1);
    }));

  it('recovers a recorded hash without sending again', async () =>
    fixture(async (context, manifest) => {
      manifest.journal.bindGateway = { nonce: 7, hash };
      await journalTransaction(context, manifest, 'bindGateway', async () => {
        throw new Error('Must not resend');
      });
      assert.equal(manifest.journal.bindGateway.blockNumber, '8');
    }));

  it('does not mark a successful same-nonce replacement as the original operation', async () =>
    fixture(async (context, manifest) => {
      manifest.journal.bindGateway = { nonce: 7, hash };
      context.publicClient.waitForTransactionReceipt = async () =>
        ({
          status: 'success',
          transactionHash: `0x${'2'.repeat(64)}`,
          blockNumber: 8n,
          blockHash: hash,
        }) as never;
      await assert.rejects(
        journalTransaction(context, manifest, 'bindGateway', async () => hash),
        /was replaced/,
      );
      assert.equal(manifest.journal.bindGateway.blockNumber, undefined);
    }));

  it('retains a reverted transaction for reconciliation without declaring the step complete', async () =>
    fixture(async (context, manifest) => {
      context.publicClient.waitForTransactionReceipt = async () =>
        ({
          status: 'reverted',
          transactionHash: hash,
          blockNumber: 8n,
          blockHash: hash,
        }) as never;
      await assert.rejects(
        journalTransaction(context, manifest, 'bindGateway', async () => hash),
        /reverted/,
      );
      assert.equal(manifest.journal.bindGateway.hash, hash);
      assert.equal(manifest.journal.bindGateway.blockNumber, undefined);
    }));

  it('rejects concurrent writers to the same deployment manifest', async () =>
    fixture(async (context) => {
      await withManifestLock(context.manifestPath, async () => {
        await assert.rejects(
          withManifestLock(context.manifestPath, async () => {}),
          { code: 'EEXIST' },
        );
      });
      await withManifestLock(context.manifestPath, async () => {});
    }));
});
