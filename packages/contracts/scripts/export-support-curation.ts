import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { artifacts } from 'hardhat';
import { keccak256, stringToHex } from 'viem';

// Offline integration bundle: no RPC calls or deployment required.
const destination = resolve('bundle/support-curation');
await mkdir(destination, { recursive: true });
const { abi } = await artifacts.readArtifact('SupportCurationVault');
await writeFile(
  resolve(destination, 'SupportCurationVault.abi.json'),
  `${JSON.stringify(abi, null, 2)}\n`,
);
await writeFile(
  resolve(destination, 'protocol-vectors.json'),
  `${JSON.stringify(
    {
      version: 1,
      postId: 'boutlet-support-fixture-post',
      postKey: keccak256(stringToHex('boutlet-support-fixture-post')),
      keyDerivation:
        'keccak256(UTF8(postId)); no prefix, ABI encoding or case transformation',
      position: ['principal', 'exitPending', 'exitAvailableAt'],
      activeSupport: 'principal - exitPending',
    },
    null,
    2,
  )}\n`,
);
console.info(`Support curation integration bundle exported to ${destination}`);
