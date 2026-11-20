/** Offline artifact/calldata preparation only. No RPC, signing, deployment or transaction submission. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { artifacts } from 'hardhat';
import {
  type Address,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  zeroAddress,
} from 'viem';

const inputPath = process.env.SERVICE_RELEASE_MANIFEST;
if (!inputPath)
  throw new Error('Set SERVICE_RELEASE_MANIFEST to a reviewed local JSON manifest');
const input = JSON.parse(await readFile(resolve(inputPath), 'utf8')) as {
  chainId: number;
  token: Address;
  vault: Address;
  existingRouter: Address;
  owner: Address;
  newRouterImplementation?: Address;
  escrow?: Address;
  depositor?: Address;
  worker?: Address;
};
if (input.chainId !== 91342)
  throw new Error('This release is restricted to GIWA Sepolia');
for (const key of [
  'token',
  'vault',
  'existingRouter',
  'owner',
  'newRouterImplementation',
  'escrow',
  'depositor',
  'worker',
] as const) {
  const value = input[key];
  if (value === undefined && !['token', 'vault', 'existingRouter', 'owner'].includes(key))
    continue;
  const address = getAddress(value!);
  if (address === zeroAddress) throw new Error(`${key} must not be the zero address`);
  input[key] = address;
}
const router = await artifacts.readArtifact('RevenueRouterV2');
const escrow = await artifacts.readArtifact('ServiceEscrow');
const steps: Array<Record<string, unknown>> = [
  {
    name: 'Deploy compatible Router implementation (preserve current proxy, token and vault)',
    data: encodeDeployData({
      abi: router.abi,
      bytecode: router.bytecode,
      args: [input.token, input.vault],
    }),
  },
];
if (input.newRouterImplementation)
  steps.push({
    name: 'Upgrade existing Router proxy; initializer must not run again',
    to: input.existingRouter,
    data: encodeFunctionData({
      abi: router.abi,
      functionName: 'upgradeToAndCall',
      args: [getAddress(input.newRouterImplementation), '0x'],
    }),
  });
steps.push({
  name: 'Deploy ServiceEscrow after proxy supports SERVICE_EXTENSION_VERSION=1',
  data: encodeDeployData({
    abi: escrow.abi,
    bytecode: escrow.bytecode,
    args: [input.token, input.existingRouter, input.owner],
  }),
});
if (input.escrow) {
  const escrowAddress = getAddress(input.escrow);
  steps.push({
    name: 'Pause service deposits and releases before role setup',
    to: escrowAddress,
    data: encodeFunctionData({
      abi: escrow.abi,
      functionName: 'setPaused',
      args: [true, true],
    }),
  });
  steps.push({
    name: 'Allow only reviewed ServiceEscrow on the existing Router',
    to: input.existingRouter,
    data: encodeFunctionData({
      abi: router.abi,
      functionName: 'setServiceEscrow',
      args: [escrowAddress, true],
    }),
  });
  if (input.depositor)
    steps.push({
      name: 'Dedicated deposit-only relayer role',
      to: escrowAddress,
      data: encodeFunctionData({
        abi: escrow.abi,
        functionName: 'setOperatorRoles',
        args: [getAddress(input.depositor), 1],
      }),
    });
  if (input.worker)
    steps.push({
      name: 'Worker result/settlement/refund/hold roles',
      to: escrowAddress,
      data: encodeFunctionData({
        abi: escrow.abi,
        functionName: 'setOperatorRoles',
        args: [getAddress(input.worker), 30],
      }),
    });
}
const output = resolve('releases/service-escrow-prepared');
await mkdir(output, { recursive: true });
await writeFile(
  resolve(output, 'transactions.json'),
  `${JSON.stringify({ preparedOnly: true, chainId: input.chainId, defaultRefundWindowSeconds: 604800, safetyDelaySeconds: 3600, prepareDelaySeconds: 3600, instructions: 'Review bytecode/storage compatibility and deployed config before submitting; no enable/unpause transaction is automatically generated.', steps }, null, 2)}\n`,
);
await writeFile(
  resolve(output, 'ServiceEscrow.abi.json'),
  `${JSON.stringify(escrow.abi, null, 2)}\n`,
);
await writeFile(
  resolve(output, 'RevenueRouterV2.abi.json'),
  `${JSON.stringify(router.abi, null, 2)}\n`,
);
console.log(`Prepared offline review artifacts in ${output}`);
