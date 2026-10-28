import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { network } from 'hardhat';
import { encodeFunctionData, type Hex, keccak256 } from 'viem';

import {
  archiveBOUTReference,
  boutImplementations,
  currentImplementation,
  validateBOUTImplementation,
  verifyBOUTReference,
  verifyCandidateRuntime,
} from '../scripts/lib/bout-upgrade-validation.js';

describe('BOUT release archives and upgrade validation', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'bout-upgrade-validation-'));
  const referenceDirectory = join(parent, 'release-v1');
  await archiveBOUTReference(referenceDirectory);
  after(async () => {
    await rm(parent, { recursive: true, force: true });
  });

  it('archives exact compiler artifacts, refuses overwrite and detects altered compiler output', async () => {
    const { lock, lockHash } = await verifyBOUTReference(referenceDirectory);
    assert.match(lockHash, /^[0-9a-f]{64}$/);
    assert.ok(lock.contracts[boutImplementations[0]].artifactHash);
    assert.ok(lock.contracts[boutImplementations[1]].artifactHash);
    assert.deepEqual(lock.targets, {
      token: boutImplementations[0],
      gateway: boutImplementations[1],
    });
    await assert.rejects(archiveBOUTReference(referenceDirectory), /EEXIST/);
    const name = Object.keys(lock.files).find((value) => value.endsWith('.output.json'));
    assert.ok(name);
    const path = join(referenceDirectory, name);
    const original = await readFile(path, 'utf8');
    try {
      await writeFile(path, `${original}\n`);
      await assert.rejects(verifyBOUTReference(referenceDirectory), /hash mismatch/);
    } finally {
      await writeFile(path, original);
    }
    await verifyBOUTReference(referenceDirectory);
  });

  it('compares both implementation layouts against an archived release without storage skips', async () => {
    const { lock } = await verifyBOUTReference(referenceDirectory);
    for (const name of boutImplementations) {
      const implementation = await currentImplementation(name);
      const explanation = await validateBOUTImplementation(implementation, {
        directory: referenceDirectory,
        fullyQualifiedName: name,
        artifactHash: lock.contracts[name].artifactHash,
      });
      assert.match(explanation, /SUCCESS/);
      assert.match(explanation, /upgrades from reference:/);
    }
  });

  it('matches actual local implementation runtime with UUPS immutables and rejects a changed opcode', async () => {
    const { viem } = await network.create();
    const client = await viem.getPublicClient();
    const token = await viem.deployContract('BOUTToken');
    const compiled = await currentImplementation(boutImplementations[0]);
    const code = await client.getCode({ address: token.address });
    assert.ok(code);
    verifyCandidateRuntime(compiled, code);
    // __self immutable offsets are skipped; the first opcode is never an immutable.
    const changed = `0x${code.slice(2, 4) === '00' ? '01' : '00'}${code.slice(4)}` as Hex;
    assert.notEqual(keccak256(changed), keccak256(code));
    assert.throws(() => verifyCandidateRuntime(compiled, changed), /does not match/);
    assert.throws(
      () => verifyCandidateRuntime(compiled, '0x6000'),
      /length does not match/,
    );
  });

  it('rejects a type change inside the permanent ERC-7201 token namespace', async () => {
    const { lock } = await verifyBOUTReference(referenceDirectory);
    const incompatible = await currentImplementation(
      'contracts/mocks/BOUTIncompatibleUpgrade.sol:BOUTTokenIncompatibleLayoutTest',
    );
    // Standalone safety is valid; incompatibility must be caught by the reference comparison.
    assert.match(await validateBOUTImplementation(incompatible), /SUCCESS/);
    await assert.rejects(
      validateBOUTImplementation(incompatible, {
        directory: referenceDirectory,
        fullyQualifiedName: boutImplementations[0],
        artifactHash: lock.contracts[boutImplementations[0]].artifactHash,
      }),
      /BOUT upgrade safety validation failed:[\s\S]*(gateway|incompatible|address)/i,
    );
  });

  it('refuses to add voting history to a legacy token even with compatible token storage', async () => {
    const name = 'contracts/mocks/BOUTLegacyNoVotesTest.sol:BOUTLegacyNoVotesTest';
    const legacy = await currentImplementation(name);
    assert.match(await validateBOUTImplementation(legacy), /SUCCESS/);
    const { viem } = await network.create();
    const [holder] = await viem.getWalletClients();
    const implementation = await viem.deployContract('BOUTLegacyNoVotesTest');
    const proxy = await viem.deployContract('BOUTTokenProxy', [
      implementation.address,
      encodeFunctionData({
        abi: implementation.abi,
        functionName: 'initialize',
        args: [holder.account.address, holder.account.address, 1000n],
      }),
    ]);
    const token = await viem.getContractAt('BOUTLegacyNoVotesTest', proxy.address);
    await token.write.mintForTest([holder.account.address, 500n]);
    assert.equal(await token.read.totalSupply(), 500n);
    const directory = join(parent, 'legacy-without-checkpoints');
    await archiveBOUTReference(directory, {
      token: name,
      gateway: boutImplementations[1],
    });
    const { lock } = await verifyBOUTReference(directory);
    await assert.rejects(
      validateBOUTImplementation(await currentImplementation(boutImplementations[0]), {
        directory,
        fullyQualifiedName: name,
        artifactHash: lock.contracts[name].artifactHash,
      }),
      /Adding voting checkpoints to a deployed token is unsupported/,
    );
  });

  it('archives renamed V2 targets and validates the next upgrade against that exact release', async () => {
    const targets = {
      token: 'contracts/mocks/BOUTTestMocks.sol:BOUTTokenV2Test',
      gateway: 'contracts/mocks/BOUTTestMocks.sol:BOUTGatewayV2Test',
    };
    const v2Directory = join(parent, 'release-v2');
    await archiveBOUTReference(v2Directory, targets);
    const { lock } = await verifyBOUTReference(v2Directory);
    assert.deepEqual(lock.targets, targets);
    for (const name of Object.values(targets)) {
      const implementation = await currentImplementation(name);
      const explanation = await validateBOUTImplementation(implementation, {
        directory: v2Directory,
        fullyQualifiedName: name,
        artifactHash: lock.contracts[name].artifactHash,
      });
      assert.match(explanation, /SUCCESS/);
      assert.match(explanation, /upgrades from reference:/);
    }
  });
});
