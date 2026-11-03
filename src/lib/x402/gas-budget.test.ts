import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import Redis from 'ioredis';

import { RESERVE_GAS_BUDGET_LUA } from './gas-budget';

const hasRedis = spawnSync('redis-server', ['--version']).status === 0;
test(
  'Redis reservations are atomic and exact above Number.MAX_SAFE_INTEGER',
  { skip: !hasRedis, timeout: 15_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'boutlet-gas-test-'));
    const socket = join(dir, 'redis.sock');
    const server = spawn(
      'redis-server',
      ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no'],
      { stdio: 'ignore' },
    );
    const redis = new Redis({
      path: socket,
      lazyConnect: true,
      retryStrategy: () => 20,
      maxRetriesPerRequest: 100,
    });
    redis.on('error', () => {});
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          await access(socket);
          break;
        } catch {
          if (attempt === 99) throw Error('Temporary Redis did not start');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      await redis.connect();
      const reserve = (key: string, amount: string, limit: string) =>
        redis.eval(RESERVE_GAS_BUDGET_LUA, 1, key, amount, limit);
      const unit = '9007199254740993';
      const limit = (BigInt(unit) * 3n).toString();
      const results = await Promise.all(
        Array.from({ length: 10 }, () => reserve('budget', unit, limit)),
      );
      assert.equal(results.filter((r) => r === 1).length, 3);
      assert.equal(await redis.get('budget'), limit);
      assert.equal(await reserve('budget', '1', limit), 0);
      assert.ok((await redis.ttl('budget')) > 0);
      assert.equal(await reserve('next-day', '0000001', '0000001'), 1);
      assert.equal(await redis.get('next-day'), '1');
      const huge = (2n ** 256n - 1n).toString();
      assert.equal(await reserve('large', huge, huge), 1);
      assert.equal(await reserve('large', '1', huge), 0);
    } finally {
      redis.disconnect();
      const exited = new Promise<void>((resolve) => server.once('exit', () => resolve()));
      server.kill('SIGTERM');
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  },
);
