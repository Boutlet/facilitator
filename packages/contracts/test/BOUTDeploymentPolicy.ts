import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Address, type Hex, zeroAddress } from 'viem';

import {
  assertCanonicalManifestPath,
  assertDeploymentRoleSeparation,
  assertReferenceIdentity,
  deploymentStatus,
  inspectConfigDrift,
} from '../scripts/lib/bout-policy.js';

const roles = {
  deployer: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1',
  admin: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2',
  guardian: '0xccccccccccccccccccccccccccccccccccccccc3',
  signer: '0xddddddddddddddddddddddddddddddddddddddd4',
} as const;
const outsider = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee5' as const;
const roleNames = ['deployer', 'admin', 'guardian', 'signer'] as const;
const expected = {
  admin: roles.admin,
  guardian: roles.guardian,
  signer: roles.signer,
  issuanceLimit: '123456789012345678901234567890',
};

type Actual = Parameters<typeof inspectConfigDrift>[1];

function acceptedState(): Actual {
  return {
    tokenOwner: roles.admin,
    gatewayOwner: roles.admin,
    tokenPendingOwner: zeroAddress,
    gatewayPendingOwner: zeroAddress,
    tokenGuardian: roles.guardian,
    gatewayGuardian: roles.guardian,
    signer: roles.signer,
    issuanceLimit: BigInt(expected.issuanceLimit),
  };
}

function upperBody(value: Address): Address {
  return `0x${value.slice(2).toUpperCase()}`;
}

describe('BOUT deployment reference archive identity', () => {
  function reference(): Parameters<typeof assertReferenceIdentity>[0] {
    return {
      lockHash: '1'.repeat(64),
      artifactHashes: {
        BOUTToken: `0x${'a'.repeat(64)}` as Hex,
        RewardClaimGateway: `0x${'b'.repeat(64)}` as Hex,
      },
    };
  }

  it('accepts the exact pinned release identity', () => {
    assert.doesNotThrow(() => assertReferenceIdentity(reference(), reference()));
  });

  it('allows relocating an unchanged reference archive', () => {
    const expectedArchive = { ...reference(), directory: '/previous/release-v1' };
    const copiedArchive = { ...reference(), directory: '/relocated/release-v1' };
    assert.doesNotThrow(() => assertReferenceIdentity(expectedArchive, copiedArchive));
  });

  it('rejects an archive with a changed lock checksum', () => {
    const changed = reference();
    changed.lockHash = '2'.repeat(64);
    assert.throws(() => assertReferenceIdentity(reference(), changed));
  });

  for (const name of ['BOUTToken', 'RewardClaimGateway'] as const) {
    it(`rejects a different ${name} artifact even if the supplied lock checksum matches`, () => {
      const changed = reference();
      changed.artifactHashes[name] = `0x${'c'.repeat(64)}` as Hex;
      assert.throws(() => assertReferenceIdentity(reference(), changed));
    });
  }

  it('compares artifact hash bytes without a casing mismatch', () => {
    const equivalent = reference();
    equivalent.artifactHashes.BOUTToken = `0x${'A'.repeat(64)}` as Hex;
    equivalent.artifactHashes.RewardClaimGateway = `0x${'B'.repeat(64)}` as Hex;
    assert.doesNotThrow(() => assertReferenceIdentity(reference(), equivalent));
  });
});

describe('BOUT canonical deployment manifest selection', () => {
  const canonical = '/project/packages/contracts/deployments/chain-91342/bout.json';

  it('accepts the resolved canonical manifest path on GIWA', () => {
    assert.doesNotThrow(() => assertCanonicalManifestPath(canonical, canonical, false));
  });

  it('rejects a different GIWA manifest path instead of starting another deployment', () => {
    assert.throws(() =>
      assertCanonicalManifestPath('/project/bout-new.json', canonical, false),
    );
  });

  it('allows an explicit custom manifest for isolated local tests', () => {
    assert.doesNotThrow(() =>
      assertCanonicalManifestPath('/tmp/bout-test.json', canonical, true),
    );
  });
});

describe('BOUT deployment role separation', () => {
  it('accepts four separate GIWA deployment roles', () => {
    assert.doesNotThrow(() => assertDeploymentRoleSeparation(roles, false));
  });

  for (let left = 0; left < roleNames.length; ++left) {
    for (let right = left + 1; right < roleNames.length; ++right) {
      const first = roleNames[left];
      const second = roleNames[right];
      it(`rejects a shared ${first}/${second} address on GIWA`, () => {
        assert.throws(() =>
          assertDeploymentRoleSeparation({ ...roles, [second]: roles[first] }, false),
        );
      });
    }
  }

  it('compares role addresses without case-sensitive bypasses', () => {
    assert.throws(() =>
      assertDeploymentRoleSeparation(
        { ...roles, guardian: upperBody(roles.deployer) },
        false,
      ),
    );
  });

  it('allows overlapping test roles on a local development network', () => {
    assert.doesNotThrow(() =>
      assertDeploymentRoleSeparation(
        {
          deployer: roles.deployer,
          admin: roles.deployer,
          guardian: roles.deployer,
          signer: roles.deployer,
        },
        true,
      ),
    );
  });
});

describe('BOUT manifest configuration drift', () => {
  it('accepts the exact approved configuration after both ownership handoffs', () => {
    assert.deepEqual(inspectConfigDrift(expected, acceptedState(), roles.deployer), {
      ownershipPending: false,
      drift: [],
    });
  });

  it('normalizes address case and compares large issuance limits exactly', () => {
    const actual = acceptedState();
    actual.tokenOwner = upperBody(roles.admin);
    actual.gatewayOwner = upperBody(roles.admin);
    actual.tokenGuardian = upperBody(roles.guardian);
    actual.gatewayGuardian = upperBody(roles.guardian);
    actual.signer = upperBody(roles.signer);
    assert.deepEqual(inspectConfigDrift(expected, actual, roles.deployer), {
      ownershipPending: false,
      drift: [],
    });
  });

  for (const field of [
    'tokenOwner',
    'gatewayOwner',
    'tokenGuardian',
    'gatewayGuardian',
    'signer',
  ] as const) {
    it(`reports a changed ${field} instead of treating the deployment as ready`, () => {
      const actual = acceptedState();
      actual[field] = outsider;
      assert.ok(
        inspectConfigDrift(expected, actual, roles.deployer).drift.length > 0,
        `${field} change must fail the approved configuration comparison`,
      );
    });
  }

  it('reports even a one-atomic-unit issuance limit change above JS safe integers', () => {
    const actual = acceptedState();
    actual.issuanceLimit += 1n;
    assert.ok(inspectConfigDrift(expected, actual, roles.deployer).drift.length > 0);
  });

  it('reports an issuance limit reduction independently of current spending', () => {
    const actual = acceptedState();
    actual.issuanceLimit -= 1n;
    assert.ok(inspectConfigDrift(expected, actual, roles.deployer).drift.length > 0);
  });

  it('recognizes two legitimate deployer-to-admin ownership acceptances as pending', () => {
    const actual = acceptedState();
    actual.tokenOwner = roles.deployer;
    actual.gatewayOwner = roles.deployer;
    actual.tokenPendingOwner = roles.admin;
    actual.gatewayPendingOwner = roles.admin;
    assert.deepEqual(inspectConfigDrift(expected, actual, roles.deployer), {
      ownershipPending: true,
      drift: [],
    });
  });

  it('recognizes a partially accepted ownership handoff without declaring completion', () => {
    const actual = acceptedState();
    actual.gatewayOwner = roles.deployer;
    actual.gatewayPendingOwner = roles.admin;
    assert.deepEqual(inspectConfigDrift(expected, actual, roles.deployer), {
      ownershipPending: true,
      drift: [],
    });
  });

  it('rejects the bootstrap owner returning after ownership was already accepted', () => {
    const actual = acceptedState();
    actual.tokenOwner = roles.deployer;
    actual.gatewayOwner = roles.deployer;
    actual.tokenPendingOwner = roles.admin;
    actual.gatewayPendingOwner = roles.admin;
    const inspected = inspectConfigDrift(expected, actual, roles.deployer, {
      allowPendingOwnership: false,
    });
    assert.ok(inspected.drift.includes('tokenOwner'));
    assert.ok(inspected.drift.includes('gatewayOwner'));
  });

  it('accepts the final admin when pending bootstrap ownership is no longer allowed', () => {
    assert.deepEqual(
      inspectConfigDrift(expected, acceptedState(), roles.deployer, {
        allowPendingOwnership: false,
      }),
      { ownershipPending: false, drift: [] },
    );
  });

  for (const contract of ['token', 'gateway'] as const) {
    it(`rejects a ${contract} bootstrap owner with no approved pending admin`, () => {
      const actual = acceptedState();
      actual[`${contract}Owner`] = roles.deployer;
      assert.ok(inspectConfigDrift(expected, actual, roles.deployer).drift.length > 0);
    });

    it(`rejects a ${contract} handoff to an unexpected pending owner`, () => {
      const actual = acceptedState();
      actual[`${contract}Owner`] = roles.deployer;
      actual[`${contract}PendingOwner`] = outsider;
      assert.ok(inspectConfigDrift(expected, actual, roles.deployer).drift.length > 0);
    });

    it(`reports a new ${contract} ownership transfer after the approved admin accepted`, () => {
      const actual = acceptedState();
      actual[`${contract}PendingOwner`] = outsider;
      assert.ok(inspectConfigDrift(expected, actual, roles.deployer).drift.length > 0);
    });
  }

  it('keeps guardian or signer drift visible while a legitimate handoff is pending', () => {
    const actual = acceptedState();
    actual.gatewayOwner = roles.deployer;
    actual.gatewayPendingOwner = roles.admin;
    actual.tokenGuardian = outsider;
    actual.signer = outsider;
    const inspected = inspectConfigDrift(expected, actual, roles.deployer);
    assert.equal(inspected.ownershipPending, true);
    assert.ok(inspected.drift.length >= 2);
  });
});

describe('BOUT deployment status after resuming an existing deployment', () => {
  it('keeps incomplete ownership acceptance pending regardless of activation history', () => {
    assert.equal(
      deploymentStatus({ ownershipPending: true, claimsPaused: false, totalMinted: 1n }),
      'AWAITING_ADMIN_ACCEPTANCE',
    );
    assert.equal(
      deploymentStatus({ ownershipPending: true, claimsPaused: true, totalMinted: 0n }),
      'AWAITING_ADMIN_ACCEPTANCE',
    );
  });

  it('reports READY_PAUSED only for a paused deployment that has never minted', () => {
    assert.equal(
      deploymentStatus({ ownershipPending: false, claimsPaused: true, totalMinted: 0n }),
      'READY_PAUSED',
    );
  });

  it('reports an activated deployment as LIVE even before its first mint', () => {
    assert.equal(
      deploymentStatus({ ownershipPending: false, claimsPaused: false, totalMinted: 0n }),
      'LIVE',
    );
  });

  it('preserves LIVE status after a previously used deployment is paused', () => {
    assert.equal(
      deploymentStatus({ ownershipPending: false, claimsPaused: true, totalMinted: 1n }),
      'LIVE',
    );
  });
});
