import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { validateUpgradeSafety } from '@openzeppelin/upgrades-core';
import { artifacts } from 'hardhat';
import { encodeAbiParameters, type Hex, keccak256 } from 'viem';

export const boutImplementations = [
  'contracts/BOUTToken.sol:BOUTToken',
  'contracts/RewardClaimGateway.sol:RewardClaimGateway',
] as const;

export interface BOUTReferenceTargets {
  token: string;
  gateway: string;
}

export const defaultBOUTReferenceTargets: BOUTReferenceTargets = {
  token: boutImplementations[0],
  gateway: boutImplementations[1],
};

interface RuntimeBytecode {
  object: string;
  immutableReferences?: Record<string, Array<{ start: number; length: number }>>;
  linkReferences?: Record<string, Record<string, unknown[]>>;
}

interface CompilerContract {
  abi: unknown[];
  evm: { bytecode: { object: string }; deployedBytecode: RuntimeBytecode };
  storageLayout?: unknown;
}

interface BuildInfo {
  id?: string;
  _format?: string;
  solcVersion: string;
  solcLongVersion?: string;
  userSourceNameMap?: Record<string, string>;
  input: unknown;
  output?: CompilerOutput;
}

interface CompilerOutput {
  contracts: Record<string, Record<string, CompilerContract>>;
}

interface CompilerJob {
  name: string;
  main: string;
  outputFile?: string;
  buildInfo: BuildInfo;
  output: CompilerOutput;
  modifiedAt: number;
}

interface ReferenceLock {
  schemaVersion: 1;
  targets: BOUTReferenceTargets;
  files: Record<string, string>;
  contracts: Record<string, { artifactHash: Hex; compilerVersion: string }>;
}

export interface CompiledImplementation {
  fullyQualifiedName: string;
  artifactHash: Hex;
  compilerVersion: string;
  contract: CompilerContract;
  job: CompilerJob;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function artifactHash(bytecode: Hex, abi: unknown[]): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes' }, { type: 'string' }],
      [bytecode, JSON.stringify(abi)],
    ),
  );
}

function splitFullyQualifiedName(value: string): [string, string] {
  const colon = value.lastIndexOf(':');
  if (colon < 1 || colon === value.length - 1)
    throw new Error(`A fully qualified contract name is required: ${value}`);
  return [value.slice(0, colon), value.slice(colon + 1)];
}

async function compilerJobs(directory: string): Promise<CompilerJob[]> {
  const jobs: CompilerJob[] = [];
  for (const name of (await readdir(directory)).filter(
    (value) => value.endsWith('.json') && !value.endsWith('.output.json'),
  )) {
    const path = join(directory, name);
    const main = await readFile(path, 'utf8');
    const buildInfo = JSON.parse(main) as BuildInfo;
    if (!buildInfo.input || !buildInfo.solcVersion)
      throw new Error(`Invalid compiler build info: ${path}`);
    let output = buildInfo.output;
    let outputFile: string | undefined;
    if (!output) {
      outputFile = await readFile(
        join(directory, name.replace(/\.json$/, '.output.json')),
        'utf8',
      );
      const parsed = JSON.parse(outputFile) as {
        id?: string;
        output?: CompilerOutput;
      } & CompilerOutput;
      if (buildInfo.id && parsed.id && buildInfo.id !== parsed.id)
        throw new Error(`Compiler input/output ID mismatch: ${name}`);
      output = parsed.output ?? parsed;
    }
    if (!output.contracts) throw new Error(`Missing compiler contract output: ${path}`);
    jobs.push({
      name,
      main,
      outputFile,
      buildInfo,
      output,
      modifiedAt: (await stat(path)).mtimeMs,
    });
  }
  return jobs.sort((left, right) => right.modifiedAt - left.modifiedAt);
}

function contractFromJob(
  job: CompilerJob,
  fullyQualifiedName: string,
): CompilerContract | undefined {
  const [sourceName, contractName] = splitFullyQualifiedName(fullyQualifiedName);
  const canonical = job.buildInfo.userSourceNameMap?.[sourceName] ?? sourceName;
  return job.output.contracts[canonical]?.[contractName];
}

/** Select the exact compiler job backing the current artifact, ignoring stale jobs. */
export async function currentImplementation(
  fullyQualifiedName: string,
): Promise<CompiledImplementation> {
  splitFullyQualifiedName(fullyQualifiedName);
  const artifact = await artifacts.readArtifact(fullyQualifiedName);
  if (!/^0x[0-9a-fA-F]*$/.test(artifact.bytecode))
    throw new Error(`Unlinked bytecode is unsupported: ${fullyQualifiedName}`);
  const expectedHash = artifactHash(artifact.bytecode as Hex, [...artifact.abi]);
  return await implementationFromBuildInfo(
    resolve('artifacts/build-info'),
    fullyQualifiedName,
    expectedHash,
  );
}

export async function implementationFromBuildInfo(
  directory: string,
  fullyQualifiedName: string,
  expectedArtifactHash: Hex,
): Promise<CompiledImplementation> {
  for (const job of await compilerJobs(directory)) {
    const contract = contractFromJob(job, fullyQualifiedName);
    if (!contract?.evm?.bytecode?.object) continue;
    const bytecode = `0x${contract.evm.bytecode.object.replace(/^0x/, '')}` as Hex;
    if (!/^0x[0-9a-fA-F]*$/.test(bytecode))
      throw new Error(`Unlinked bytecode is unsupported: ${fullyQualifiedName}`);
    const hash = artifactHash(bytecode, contract.abi);
    if (hash.toLowerCase() !== expectedArtifactHash.toLowerCase()) continue;
    if (!contract.storageLayout)
      throw new Error(
        `Missing storageLayout for ${fullyQualifiedName}; compile with the configured BOUT outputs`,
      );
    return {
      fullyQualifiedName,
      artifactHash: hash,
      compilerVersion: job.buildInfo.solcLongVersion ?? job.buildInfo.solcVersion,
      contract,
      job,
    };
  }
  throw new Error(
    `No exact compiler build info matches ${fullyQualifiedName} (${expectedArtifactHash}); rebuild first`,
  );
}

async function writeJobs(directory: string, jobs: CompilerJob[]) {
  for (const job of new Map(jobs.map((value) => [value.name, value])).values()) {
    await writeFile(join(directory, job.name), job.main, { flag: 'wx' });
    if (job.outputFile)
      await writeFile(
        join(directory, job.name.replace(/\.json$/, '.output.json')),
        job.outputFile,
        { flag: 'wx' },
      );
  }
}

/** Archive a release once; existing directories are never silently replaced. */
export async function archiveBOUTReference(
  directory: string,
  targets: BOUTReferenceTargets = defaultBOUTReferenceTargets,
): Promise<void> {
  const destination = resolve(directory);
  if (targets.token === targets.gateway)
    throw new Error('Token and Gateway reference contracts must be distinct');
  const implementations = await Promise.all(
    Object.values(targets).map(currentImplementation),
  );
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(destination);
  await writeJobs(
    destination,
    implementations.map((entry) => entry.job),
  );
  const files: Record<string, string> = {};
  for (const name of (await readdir(destination)).sort())
    files[name] = sha256(await readFile(join(destination, name), 'utf8'));
  const contracts: ReferenceLock['contracts'] = {};
  for (const entry of implementations)
    contracts[entry.fullyQualifiedName] = {
      artifactHash: entry.artifactHash,
      compilerVersion: entry.compilerVersion,
    };
  // A .lock suffix prevents upgrades-core from treating this metadata as compiler output.
  await writeFile(
    join(destination, 'bout-reference.lock'),
    `${JSON.stringify({ schemaVersion: 1, targets, files, contracts } satisfies ReferenceLock, null, 2)}\n`,
    { flag: 'wx' },
  );
}

export async function verifyBOUTReference(
  directory: string,
): Promise<{ lock: ReferenceLock; lockHash: string }> {
  const source = resolve(directory);
  const raw = await readFile(join(source, 'bout-reference.lock'), 'utf8');
  const lock = JSON.parse(raw) as ReferenceLock;
  if (
    lock.schemaVersion !== 1 ||
    !lock.files ||
    !lock.contracts ||
    typeof lock.targets?.token !== 'string' ||
    typeof lock.targets?.gateway !== 'string' ||
    lock.targets.token === lock.targets.gateway
  )
    throw new Error('Unsupported BOUT reference archive');
  const actualFiles = (await readdir(source))
    .filter((name) => name.endsWith('.json'))
    .sort();
  const expectedFiles = Object.keys(lock.files).sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles))
    throw new Error('Reference compiler file inventory mismatch');
  for (const [name, hash] of Object.entries(lock.files)) {
    if (name !== basename(name) || !name.endsWith('.json'))
      throw new Error('Invalid reference compiler filename');
    if (sha256(await readFile(join(source, name), 'utf8')) !== hash)
      throw new Error(`Reference compiler file hash mismatch: ${name}`);
  }
  for (const name of Object.values(lock.targets)) {
    splitFullyQualifiedName(name);
    if (!lock.contracts[name]?.artifactHash)
      throw new Error(`Missing reference artifact identity: ${name}`);
    await implementationFromBuildInfo(source, name, lock.contracts[name].artifactHash);
  }
  return { lock, lockHash: sha256(raw) };
}

function hasVotingSupplyHistory(abi: unknown[]): boolean {
  return abi.some((item) => {
    if (!item || typeof item !== 'object') return false;
    const entry = item as {
      type?: string;
      name?: string;
      inputs?: { type?: string }[];
    };
    return (
      entry.type === 'function' &&
      entry.name === 'getPastTotalSupply' &&
      entry.inputs?.length === 1 &&
      entry.inputs[0]?.type === 'uint256'
    );
  });
}

/** Validate only the requested BOUT implementation, with no unsafe skips. */
export async function validateBOUTImplementation(
  implementation: CompiledImplementation,
  reference?: {
    directory: string;
    fullyQualifiedName: string;
    artifactHash: Hex;
  },
): Promise<string> {
  await mkdir(resolve('cache'), { recursive: true });
  const temporary = await mkdtemp(resolve('cache/bout-upgrades-'));
  const currentDirectory = join(temporary, 'candidate');
  await mkdir(currentDirectory);
  try {
    await writeJobs(currentDirectory, [implementation.job]);
    let referenceName: string | undefined;
    let referenceDirectories: string[] | undefined;
    if (reference) {
      const previous = await implementationFromBuildInfo(
        resolve(reference.directory),
        reference.fullyQualifiedName,
        reference.artifactHash,
      );
      // Storage compatibility alone cannot populate historical supply/vote
      // checkpoints for balances minted before ERC-5805 was introduced.
      if (
        hasVotingSupplyHistory(implementation.contract.abi) &&
        !hasVotingSupplyHistory(previous.contract.abi)
      )
        throw new Error(
          'Adding voting checkpoints to a deployed token is unsupported: this BOUT V1 must have vote history from its first deployment; a legacy token requires a separately reviewed migration',
        );
      const referenceDirectory = join(temporary, 'reference');
      await mkdir(referenceDirectory);
      await writeJobs(referenceDirectory, [previous.job]);
      referenceName = `reference:${reference.fullyQualifiedName}`;
      referenceDirectories = [referenceDirectory];
    }
    const report = await validateUpgradeSafety(
      currentDirectory,
      implementation.fullyQualifiedName,
      referenceName,
      { requireReference: Boolean(reference) },
      referenceDirectories,
    );
    const explanation = report.explain(false);
    if (!report.ok || report.numTotal !== 1)
      throw new Error(`BOUT upgrade safety validation failed:\n${explanation}`);
    return explanation;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** Bind the validated source to deployed runtime, masking only compiler-declared immutable slots. */
export function verifyCandidateRuntime(
  implementation: CompiledImplementation,
  actualRuntime: Hex,
): void {
  const compiled = implementation.contract.evm.deployedBytecode;
  if (
    Object.values(compiled.linkReferences ?? {}).some((source) =>
      Object.values(source).some((references) => references.length > 0),
    )
  ) {
    throw new Error(
      'Linked candidate runtimes require a separately reviewed linking workflow',
    );
  }
  const template = `0x${compiled.object.replace(/^0x/, '')}` as Hex;
  if (
    !/^0x(?:[0-9a-fA-F]{2})+$/.test(template) ||
    !/^0x(?:[0-9a-fA-F]{2})+$/.test(actualRuntime)
  )
    throw new Error('Invalid candidate runtime bytecode');
  const compiledBytes = Buffer.from(template.slice(2), 'hex');
  const actualBytes = Buffer.from(actualRuntime.slice(2), 'hex');
  if (actualBytes.length !== compiledBytes.length)
    throw new Error(
      'Candidate runtime length does not match the validated compiler output',
    );
  for (const references of Object.values(compiled.immutableReferences ?? {})) {
    for (const { start, length } of references) {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(length) ||
        start < 0 ||
        length <= 0 ||
        start + length > compiledBytes.length
      )
        throw new Error('Invalid compiler immutable reference');
      compiledBytes.fill(0, start, start + length);
      actualBytes.fill(0, start, start + length);
    }
  }
  if (!compiledBytes.equals(actualBytes))
    throw new Error('Candidate runtime does not match the validated compiler output');
}
