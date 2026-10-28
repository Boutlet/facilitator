import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import {
  encodeFunctionData,
  hashTypedData,
  parseEventLogs,
  parseSignature,
  toHex,
} from 'viem';

import {
  claimTypedData,
  deriveDomainKey,
  deriveFundingKey,
  derivePayoutId,
  hashClaim,
  hashFundingLegId,
  parseClaim,
  stringify,
  UINT256_MAX,
  unitsToAtomic,
} from '../scripts/lib/bout-claim.js';

describe('BOUT wire protocol and relayed reward lifecycle', async function () {
  const { viem, networkHelpers } = await network.create();
  const client = await viem.getPublicClient();
  const [owner, signer, recipient, relayer, spender] = await viem.getWalletClients();

  async function deploySystem() {
    const tokenImpl = await viem.deployContract('BOUTToken');
    const tokenProxy = await viem.deployContract('BOUTTokenProxy', [
      tokenImpl.address,
      encodeFunctionData({
        abi: tokenImpl.abi,
        functionName: 'initialize',
        args: [owner.account.address, owner.account.address, 1_000_000n * 10n ** 18n],
      }),
    ]);
    const token = await viem.getContractAt('BOUTToken', tokenProxy.address);
    const gatewayImpl = await viem.deployContract('RewardClaimGateway');
    const gatewayProxy = await viem.deployContract('RewardClaimGatewayProxy', [
      gatewayImpl.address,
      encodeFunctionData({
        abi: gatewayImpl.abi,
        functionName: 'initialize',
        args: [
          token.address,
          owner.account.address,
          signer.account.address,
          owner.account.address,
        ],
      }),
    ]);
    const gateway = await viem.getContractAt('RewardClaimGateway', gatewayProxy.address);
    await token.write.initializeGateway([gateway.address]);
    const domainKey32 = deriveDomainKey('season-0', 0);
    const fundingKey32 = deriveFundingKey('platform-lot-0');
    await gateway.write.configureDistribution([domainKey32, 0, 1000n * 10n ** 18n, true]);
    await gateway.write.configureMintFunding([
      fundingKey32,
      domainKey32,
      1000n * 10n ** 18n,
      true,
    ]);
    await gateway.write.unpause();
    const timestamp = BigInt(await networkHelpers.time.latest());
    const payoutId = derivePayoutId('reward-immutable-1', 0);
    const claim = {
      domainKey32,
      claimId32: payoutId,
      payoutId32: payoutId,
      fundingKey32,
      fundingLegIdHash32: hashFundingLegId('leg-1'),
      fundingLegRevision: 0n,
      environment: 0,
      fundingKind: 0,
      payoutMethod: 0,
      token: token.address,
      recipient: recipient.account.address,
      amountAtomic: unitsToAtomic('1250000', '1000000000000', '1'),
      claimRevision: 0n,
      ledgerVersion: 1n,
      nonce: toHex(123n, { size: 32 }),
      validAfter: timestamp - 1n,
      deadline: timestamp + 600n,
      signerEpoch: 1n,
    };
    return { token, gateway, claim };
  }

  it('matches viem EIP-712 encoding, relays one payment, verifies the full receipt and spends with standard Permit', async () => {
    const { token, gateway, claim } = await networkHelpers.loadFixture(deploySystem);
    const chainId = await client.getChainId();
    assert.equal(
      hashClaim(chainId, gateway.address, claim),
      await gateway.read.hashClaim([claim]),
    );
    assert.equal(
      stringify(parseClaim(JSON.parse(stringify(claim)))).toLowerCase(),
      stringify(claim).toLowerCase(),
    );
    const signature = await signer.signTypedData({
      account: signer.account,
      ...claimTypedData(chainId, gateway.address, claim),
    });
    const tx = await gateway.write.claim([claim, signature], {
      account: relayer.account,
    });
    const receipt = await client.waitForTransactionReceipt({ hash: tx });
    assert.equal(receipt.status, 'success');
    const [paid] = parseEventLogs({
      abi: gateway.abi,
      eventName: 'ClaimPaid',
      logs: receipt.logs,
    });
    assert.ok(paid);
    assert.equal(paid.address.toLowerCase(), gateway.address.toLowerCase());
    assert.equal(paid.args.claimId32, claim.claimId32);
    assert.equal(
      paid.args.authorizationDigest,
      hashClaim(chainId, gateway.address, claim),
    );
    assert.equal(
      stringify(paid.args.authorization).toLowerCase(),
      stringify(claim).toLowerCase(),
    );
    assert.equal(
      await token.read.balanceOf([recipient.account.address]),
      claim.amountAtomic,
    );
    const otherAuthorization = { ...claim, nonce: toHex(124n, { size: 32 }) };
    const retrySignature = await signer.signTypedData({
      account: signer.account,
      ...claimTypedData(chainId, gateway.address, otherAuthorization),
    });
    await viem.assertions.revertWithCustomError(
      gateway.write.claim([otherAuthorization, retrySignature]),
      gateway,
      'ClaimAlreadyConsumed',
    );

    const deadline = BigInt(await networkHelpers.time.latest()) + 300n;
    const permit = {
      domain: {
        name: 'BOUT',
        version: '1',
        chainId,
        verifyingContract: token.address,
      },
      types: {
        Permit: [
          { name: 'owner', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      } as const,
      primaryType: 'Permit' as const,
      message: {
        owner: recipient.account.address,
        spender: spender.account.address,
        value: claim.amountAtomic,
        nonce: 0n,
        deadline,
      },
    };
    const permitSignature = parseSignature(
      await recipient.signTypedData({ account: recipient.account, ...permit }),
    );
    await token.write.permit(
      [
        recipient.account.address,
        spender.account.address,
        claim.amountAtomic,
        deadline,
        Number(permitSignature.v),
        permitSignature.r,
        permitSignature.s,
      ],
      { account: relayer.account },
    );
    await token.write.transferFrom(
      [recipient.account.address, relayer.account.address, claim.amountAtomic],
      { account: spender.account },
    );
    assert.equal(
      await token.read.balanceOf([relayer.account.address]),
      claim.amountAtomic,
    );
    assert.equal(await token.read.nonces([recipient.account.address]), 1n);
    assert.equal(await gateway.read.consumedClaimId([claim.claimId32]), true);
  });

  it('makes chain, proxy and every signed payout context field part of the digest', async () => {
    const { gateway, claim } = await networkHelpers.loadFixture(deploySystem);
    const chainId = await client.getChainId();
    const expected = hashClaim(chainId, gateway.address, claim);
    assert.notEqual(expected, hashClaim(chainId + 1, gateway.address, claim));
    assert.notEqual(expected, hashClaim(chainId, relayer.account.address, claim));
    for (const key of Object.keys(claim) as (keyof typeof claim)[]) {
      const value = claim[key];
      const replacement =
        typeof value === 'bigint'
          ? value + 1n
          : typeof value === 'number'
            ? value + 1
            : value.length === 42
              ? spender.account.address
              : toHex(999n, { size: 32 });
      const modified = { ...claim, [key]: replacement };
      assert.notEqual(
        hashTypedData(claimTypedData(chainId, gateway.address, modified)),
        expected,
        key,
      );
    }
  });

  it('fixes stable ID and exact integer-conversion vectors for Server interoperability', () => {
    assert.equal(
      derivePayoutId('reward-immutable-1', 0),
      '0x9c05d7a0de2dad5f02ee133a446a19e2354aee4d6d9a84fb374fd6d71811a760',
    );
    assert.notEqual(
      derivePayoutId('reward-immutable-1', 0),
      derivePayoutId('reward-immutable-1', 1),
    );
    assert.equal(unitsToAtomic('100000000', '1000000000000', '1'), 100n * 10n ** 18n);
    assert.equal(
      unitsToAtomic(
        UINT256_MAX.toString(),
        UINT256_MAX.toString(),
        UINT256_MAX.toString(),
      ),
      UINT256_MAX,
    );
    for (const args of [
      ['1', '1', '3'],
      ['0', '1', '1'],
      ['1.5', '1', '1'],
      ['01', '1', '1'],
      [UINT256_MAX.toString(), '2', '1'],
    ]) {
      assert.throws(() => unitsToAtomic(...(args as [string, string, string])));
    }
    assert.throws(() => derivePayoutId(' reward', 0));
    assert.throws(() => derivePayoutId('reward', 2));
  });
});
