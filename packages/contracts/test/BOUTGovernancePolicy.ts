import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  governanceConfig,
  governanceConfigHash,
  validateGovernanceCapacity,
} from '../scripts/lib/bout-governance.js';

const valid = {
  BOUT_GOV_VOTING_DELAY_BLOCKS: '2',
  BOUT_GOV_VOTING_PERIOD_BLOCKS: '100',
  BOUT_GOV_PROPOSAL_THRESHOLD_ATOMIC: '1000000000000000000',
  BOUT_GOV_QUORUM_NUMERATOR_PERCENT: '4',
  BOUT_GOV_TIMELOCK_DELAY_SECONDS: '3600',
};
function config(overrides: Partial<Record<keyof typeof valid, string | undefined>> = {}) {
  const original = Object.fromEntries(
    Object.keys(valid).map((key) => [key, process.env[key]]),
  );
  try {
    for (const [key, value] of Object.entries({ ...valid, ...overrides })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return governanceConfig();
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('BOUT governance deployment policy', () => {
  it('requires explicit positive policy inputs and preserves atomic integer precision', () => {
    const actual = config();
    assert.equal(
      actual.proposalThresholdAtomic,
      valid.BOUT_GOV_PROPOSAL_THRESHOLD_ATOMIC,
    );
    assert.equal(actual.votingDelayBlocks, '2');
    assert.equal(actual.minDelaySeconds, '3600');
  });
  for (const key of Object.keys(valid) as (keyof typeof valid)[]) {
    it(`rejects missing or zero ${key} before deployment`, () => {
      assert.throws(() => config({ [key]: undefined }));
      assert.throws(() => config({ [key]: '0' }));
    });
  }
  it('rejects unsafe integer ranges, fractional thresholds and ambiguous formatting', () => {
    for (const change of [
      { BOUT_GOV_VOTING_DELAY_BLOCKS: (1n << 48n).toString() },
      { BOUT_GOV_VOTING_PERIOD_BLOCKS: (1n << 32n).toString() },
      { BOUT_GOV_PROPOSAL_THRESHOLD_ATOMIC: (1n << 208n).toString() },
      { BOUT_GOV_QUORUM_NUMERATOR_PERCENT: '101' },
      { BOUT_GOV_PROPOSAL_THRESHOLD_ATOMIC: '0.5' },
      { BOUT_GOV_TIMELOCK_DELAY_SECONDS: '03600' },
    ])
      assert.throws(() => config(change));
  });
  it('rejects an unreachable proposal threshold and overflowing snapshot/execution timepoints', () => {
    const actual = config();
    validateGovernanceCapacity(actual, 10n, 1700000000n, 100n * 10n ** 18n);
    assert.throws(() => validateGovernanceCapacity(actual, 10n, 1700000000n, 1n));
    assert.throws(() =>
      validateGovernanceCapacity(
        actual,
        (1n << 48n) - 2n,
        1700000000n,
        100n * 10n ** 18n,
      ),
    );
    assert.throws(() =>
      validateGovernanceCapacity(actual, 10n, (1n << 48n) - 2n, 100n * 10n ** 18n),
    );
  });
  it('binds chain, token and every genesis setting in the immutable bootstrap hash', () => {
    const actual = config();
    const token = '0x1111111111111111111111111111111111111111';
    const expected = governanceConfigHash(91342, token, actual);
    assert.notEqual(governanceConfigHash(31337, token, actual), expected);
    assert.notEqual(
      governanceConfigHash(91342, '0x2222222222222222222222222222222222222222', actual),
      expected,
    );
    for (const key of Object.keys(actual) as (keyof typeof actual)[]) {
      assert.notEqual(
        governanceConfigHash(91342, token, {
          ...actual,
          [key]: (BigInt(actual[key]) + 1n).toString(),
        }),
        expected,
        key,
      );
    }
  });
});
