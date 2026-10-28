import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assessGovernanceHandoffMintRisk,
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

describe('BOUT governance handoff remaining issuance assessment', () => {
  const initial = {
    pastSupply: 100n,
    currentSupply: 100n,
    totalMinted: 100n,
    issuanceLimit: 150n,
    pastTrustedVotes: 80n,
    currentTrustedVotes: 80n,
  };

  it('blocks a coalition that meets current proposal/quorum needs but can be outvoted by future issuance', () => {
    const risk = assessGovernanceHandoffMintRisk({
      ...initial,
      issuanceLimit: 1000n,
      pastTrustedVotes: 100n,
      currentTrustedVotes: 100n,
    });
    assert.equal(risk.remainingIssuance, 900n);
    assert.equal(risk.maxFutureSupply, 1000n);
    assert.equal(risk.majorityRequired, 501n);
    assert.equal(risk.hasDefensiveMajority, false);
  });

  it('requires strictly more than half including a tie at the exact boundary', () => {
    const tie = { ...initial, issuanceLimit: 160n };
    assert.equal(assessGovernanceHandoffMintRisk(tie).hasDefensiveMajority, false);
    const majority = assessGovernanceHandoffMintRisk({
      ...tie,
      issuanceLimit: 159n,
    });
    assert.equal(majority.majorityRequired, 80n);
    assert.equal(majority.hasDefensiveMajority, true);
  });

  it('counts all other existing supply against the declared voters even with no mint headroom', () => {
    const risk = assessGovernanceHandoffMintRisk({
      ...initial,
      issuanceLimit: 100n,
      pastTrustedVotes: 49n,
      currentTrustedVotes: 49n,
    });
    assert.equal(risk.remainingIssuance, 0n);
    assert.equal(risk.hasDefensiveMajority, false);
  });

  it('uses the smaller of current and past votes after a transfer or redelegation', () => {
    for (const votes of [
      { pastTrustedVotes: 80n, currentTrustedVotes: 10n },
      { pastTrustedVotes: 10n, currentTrustedVotes: 80n },
    ]) {
      const risk = assessGovernanceHandoffMintRisk({ ...initial, ...votes });
      assert.equal(risk.assessedTrustedVotes, 10n);
      assert.equal(risk.hasDefensiveMajority, false);
    }
  });

  it('does not reopen burned lifetime issuance while reflecting the smaller current supply', () => {
    const risk = assessGovernanceHandoffMintRisk({
      ...initial,
      currentSupply: 80n,
      currentTrustedVotes: 80n,
    });
    assert.equal(risk.remainingIssuance, 50n);
    assert.equal(risk.maxFutureSupply, 130n);
    assert.equal(risk.majorityRequired, 66n);
    assert.equal(risk.hasDefensiveMajority, true);
  });

  it('uses exact atomic integer arithmetic beyond JavaScript safe integers', () => {
    const scale = 10n ** 36n;
    const risk = assessGovernanceHandoffMintRisk({
      pastSupply: scale,
      currentSupply: scale,
      totalMinted: scale,
      issuanceLimit: 2n * scale - 1n,
      pastTrustedVotes: scale,
      currentTrustedVotes: scale,
    });
    assert.equal(risk.majorityRequired, scale);
    assert.equal(risk.hasDefensiveMajority, true);
    assert.equal(
      assessGovernanceHandoffMintRisk({
        pastSupply: scale,
        currentSupply: scale,
        totalMinted: scale,
        issuanceLimit: 2n * scale,
        pastTrustedVotes: scale,
        currentTrustedVotes: scale,
      }).hasDefensiveMajority,
      false,
    );
  });

  it('rejects inconsistent or negative supply and voting observations', () => {
    for (const invalid of [
      { totalMinted: 99n },
      { issuanceLimit: 99n },
      { pastTrustedVotes: 101n },
      { currentTrustedVotes: 101n },
      { currentSupply: -1n },
    ])
      assert.throws(() => assessGovernanceHandoffMintRisk({ ...initial, ...invalid }));
  });
});
