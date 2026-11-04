import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'esbuild';
import { network } from 'hardhat';
import { encodeFunctionData, type Hex, keccak256, toHex } from 'viem';

const stakeTypes = {
  Stake: [
    { name: 'postId', type: 'bytes32' },
    { name: 'creator', type: 'address' },
    { name: 'curator', type: 'address' },
    { name: 'stakeToken', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;
const receiveTypes = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;
const id = (value: string) => keccak256(toHex(value));

describe('Revenue V3 x402 integration on local GIWA chain ID', () => {
  it('verifies an EIP-3009 payment, sponsors settlement, and credits token-native curator rewards', async () => {
    const { viem } = await network.create('hardhatGiwaTest');
    const coreSource = fileURLToPath(
      new URL('../../../src/lib/x402/facilitator-v3.ts', import.meta.url),
    );
    const built = await build({
      entryPoints: [coreSource],
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      logLevel: 'silent',
    });
    const tempDir = await mkdtemp(join(tmpdir(), 'boutlet-v3-core-'));
    const coreFile = join(tempDir, 'facilitator-v3.mjs');
    await writeFile(coreFile, built.outputFiles[0].contents);
    const { settlePaymentV3, verifyPaymentV3 } = await import(
      pathToFileURL(coreFile).href
    );
    const [owner, facilitator, signer, payer, curator, creator, treasury] =
      await viem.getWalletClients();
    const client = await viem.getPublicClient();
    assert.equal(await client.getChainId(), 91342);
    const token = await viem.deployContract('MockPaymentAsset', [
      'Mock USDC',
      'MUSDC',
      6,
    ]);
    const vault = await viem.deployContract('CurationVaultV3', [
      signer.account.address,
      owner.account.address,
      3600n,
    ]);
    const implementation = await viem.deployContract('RevenueRouterV2', [
      token.address,
      vault.address,
    ]);
    const init = encodeFunctionData({
      abi: implementation.abi,
      functionName: 'initialize',
      args: [treasury.account.address, owner.account.address],
    });
    const proxy = await viem.deployContract('RevenueRouterProxy', [
      implementation.address,
      init,
    ]);
    const router = await viem.getContractAt('RevenueRouterV2', proxy.address);
    await vault.write.setStakeAsset([token.address, true, 1_000_000n, 100_000_000n]);
    await vault.write.setPaymentAsset([token.address, true]);
    await vault.write.setRouter([router.address, true]);
    await router.write.setFacilitator([facilitator.account.address, true]);
    await token.write.mint([payer.account.address, 100_000_000n]);
    await token.write.mint([curator.account.address, 100_000_000n]);
    await token.write.approve([vault.address, 100_000_000n], {
      account: curator.account,
    });

    const post = 'local-post';
    const postId = id(post);
    const stakeDeadline = (await client.getBlock()).timestamp + 3600n;
    const stakeNonce = id('local-stake-nonce');
    const stakeAmount = 10_000_000n;
    const stakeSignature = await signer.signTypedData({
      account: signer.account,
      domain: {
        name: 'Boutlet CurationVault',
        version: '3',
        chainId: 91342,
        verifyingContract: vault.address,
      },
      types: stakeTypes,
      primaryType: 'Stake',
      message: {
        postId,
        creator: creator.account.address,
        curator: curator.account.address,
        stakeToken: token.address,
        amount: stakeAmount,
        deadline: stakeDeadline,
        nonce: stakeNonce,
      },
    });
    await vault.write.stake(
      [
        postId,
        creator.account.address,
        token.address,
        stakeAmount,
        stakeDeadline,
        stakeNonce,
        stakeSignature,
      ],
      { account: curator.account },
    );

    const paywallKey = 'paywall-1';
    const purchaseId = 'purchase-1';
    const checkoutId = 'checkout-1';
    const value = 10_000_000n;
    const blockTime = (await client.getBlock()).timestamp;
    const validAfter = blockTime - 1n;
    const validBefore = blockTime + 120n;
    const nonce = await router.read.settlementNonce([
      postId,
      id(paywallKey),
      id(purchaseId),
      id(checkoutId),
      creator.account.address,
      payer.account.address,
      value,
      validAfter,
      validBefore,
    ]);
    const signature = await payer.signTypedData({
      account: payer.account,
      domain: {
        name: 'Mock USDC',
        version: '1',
        chainId: 91342,
        verifyingContract: token.address,
      },
      types: receiveTypes,
      primaryType: 'ReceiveWithAuthorization',
      message: {
        from: payer.account.address,
        to: router.address,
        value,
        validAfter,
        validBefore,
        nonce,
      },
    });
    const payload = {
      x402Version: 1,
      scheme: 'exact',
      network: 'giwa-sepolia',
      payload: {
        signature,
        authorization: {
          from: payer.account.address,
          to: router.address,
          value: value.toString(),
          validAfter: validAfter.toString(),
          validBefore: validBefore.toString(),
          nonce,
        },
      },
    };
    const requirements = {
      scheme: 'exact',
      network: 'giwa-sepolia',
      maxAmountRequired: value.toString(),
      asset: token.address,
      payTo: router.address,
      maxTimeoutSeconds: 300,
      extra: {
        name: 'Mock USDC',
        version: '1',
        postId: post,
        paywallKey,
        purchaseId,
        checkoutId,
        creator: creator.account.address,
      },
    };
    const asset = {
      symbol: 'MUSDC',
      address: token.address.toLowerCase() as Hex,
      decimals: 6,
      eip712Name: 'Mock USDC',
      eip712Version: '1',
      routerAddress: router.address.toLowerCase() as Hex,
      routerVersion: 2,
      enabled: true,
      minPaymentAtomic: 1n,
      maxGas: 3_000_000n,
      maxFeePerGasWei: 1_000_000_000_000n,
      dailyGasBudgetWei: 1_000_000_000_000_000_000n,
    };
    const ctx = {
      client,
      vault: vault.address,
      account: facilitator.account,
      reserveBudget: async () => true,
      send: async (call: any) =>
        router.write.settle(call.args as any, {
          account: facilitator.account,
          gas: call.gas as bigint,
          gasPrice: call.gasPrice as bigint,
        }),
    };
    const verified = await verifyPaymentV3(payload, requirements, asset, ctx);
    assert.deepEqual(verified, { isValid: true, payer: payer.account.address });
    const settled = await settlePaymentV3(payload, requirements, asset, ctx);
    assert.equal(settled.success, true, settled.errorReason);
    assert.equal(
      await vault.read.pendingReward([postId, curator.account.address, token.address]),
      700_000n,
    );
    assert.equal(await vault.read.usedCheckoutIds([id(checkoutId)]), true);
    assert.equal(await token.read.balanceOf([creator.account.address]), 9_000_000n);
    assert.equal(await token.read.balanceOf([treasury.account.address]), 300_000n);
  });

  it('settles real Circle tUSDC and BOUT proxies across both stake assets', async () => {
    const { viem, networkHelpers } = await network.create('hardhatGiwaTest');
    const client = await viem.getPublicClient();
    const [
      owner,
      facilitator,
      signer,
      payer,
      usdcCurator,
      boutCurator,
      creator,
      treasury,
      proxyAdmin,
    ] = await viem.getWalletClients();
    assert.equal(await client.getChainId(), 91342);
    const coreSource = fileURLToPath(
      new URL('../../../src/lib/x402/facilitator-v3.ts', import.meta.url),
    );
    const built = await build({
      entryPoints: [coreSource],
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      logLevel: 'silent',
    });
    const tempDir = await mkdtemp(join(tmpdir(), 'boutlet-v3-real-core-'));
    const coreFile = join(tempDir, 'facilitator-v3.mjs');
    await writeFile(coreFile, built.outputFiles[0].contents);
    const { settlePaymentV3, verifyPaymentV3 } = await import(
      pathToFileURL(coreFile).href
    );

    const signatureChecker = await viem.deployContract('SignatureChecker');
    const circleImplementation = await viem.deployContract('FiatTokenV2_2', [], {
      libraries: { SignatureChecker: signatureChecker.address },
    });
    const circleProxy = await viem.deployContract('FiatTokenProxy', [
      circleImplementation.address,
    ]);
    await circleProxy.write.changeAdmin([proxyAdmin.account.address]);
    const usdc = await viem.getContractAt('FiatTokenV2_2', circleProxy.address);
    await usdc.write.initialize([
      'USD Coin',
      'USDC',
      'USD',
      6,
      owner.account.address,
      owner.account.address,
      owner.account.address,
      owner.account.address,
    ]);
    await usdc.write.initializeV2(['USD Coin']);
    await usdc.write.initializeV2_1([owner.account.address]);
    await usdc.write.initializeV2_2([[], 'USDC']);
    await usdc.write.configureMinter([owner.account.address, 1_000_000_000_000n]);
    await usdc.write.mint([payer.account.address, 1_000_000_000n]);
    await usdc.write.mint([usdcCurator.account.address, 100_000_000n]);

    const boutImplementation = await viem.deployContract('BOUTToken');
    const boutProxy = await viem.deployContract('BOUTTokenProxy', [
      boutImplementation.address,
      encodeFunctionData({
        abi: boutImplementation.abi,
        functionName: 'initialize',
        args: [owner.account.address, owner.account.address, 1_000_000n * 10n ** 18n],
      }),
    ]);
    const bout = await viem.getContractAt('BOUTToken', boutProxy.address);
    const mintGateway = await viem.deployContract('MockBOUTMintGateway', [bout.address]);
    await bout.write.initializeGateway([mintGateway.address]);
    await mintGateway.write.mint([payer.account.address, 1_000n * 10n ** 18n]);
    await mintGateway.write.mint([boutCurator.account.address, 100n * 10n ** 18n]);

    const vault = await viem.deployContract('CurationVaultV3', [
      signer.account.address,
      owner.account.address,
      3600n,
    ]);
    await vault.write.setStakeAsset([usdc.address, true, 1_000_000n, 100_000_000n]);
    await vault.write.setStakeAsset([
      bout.address,
      true,
      1n * 10n ** 18n,
      100n * 10n ** 18n,
    ]);
    await vault.write.setPaymentAsset([usdc.address, true]);
    await vault.write.setPaymentAsset([bout.address, true]);
    async function deployRouter(tokenAddress: Hex) {
      const implementation = await viem.deployContract('RevenueRouterV2', [
        tokenAddress,
        vault.address,
      ]);
      const init = encodeFunctionData({
        abi: implementation.abi,
        functionName: 'initialize',
        args: [treasury.account.address, owner.account.address],
      });
      const proxy = await viem.deployContract('RevenueRouterProxy', [
        implementation.address,
        init,
      ]);
      const router = await viem.getContractAt('RevenueRouterV2', proxy.address);
      await router.write.setFacilitator([facilitator.account.address, true]);
      await vault.write.setRouter([router.address, true]);
      return router;
    }
    const usdcRouter = await deployRouter(usdc.address);
    const boutRouter = await deployRouter(bout.address);
    const posts = [
      {
        id: 'real-usdc-stake',
        token: usdc.address,
        amount: 10_000_000n,
        curator: usdcCurator,
      },
      {
        id: 'real-bout-stake',
        token: bout.address,
        amount: 10n * 10n ** 18n,
        curator: boutCurator,
      },
    ];
    for (const post of posts) {
      if (post.token === usdc.address)
        await usdc.write.approve([vault.address, post.amount], {
          account: post.curator.account,
        });
      else
        await bout.write.approve([vault.address, post.amount], {
          account: post.curator.account,
        });
      const deadline = (await client.getBlock()).timestamp + 3600n;
      const nonce = id(`stake-${post.id}`);
      const signature = await signer.signTypedData({
        account: signer.account,
        domain: {
          name: 'Boutlet CurationVault',
          version: '3',
          chainId: 91342,
          verifyingContract: vault.address,
        },
        types: stakeTypes,
        primaryType: 'Stake',
        message: {
          postId: id(post.id),
          creator: creator.account.address,
          curator: post.curator.account.address,
          stakeToken: post.token,
          amount: post.amount,
          deadline,
          nonce,
        },
      });
      await vault.write.stake(
        [
          id(post.id),
          creator.account.address,
          post.token,
          post.amount,
          deadline,
          nonce,
          signature,
        ],
        { account: post.curator.account },
      );
    }

    const paymentRows = [
      {
        symbol: 'USDC',
        address: usdc.address,
        decimals: 6,
        name: 'USD Coin',
        version: '2',
        router: usdcRouter,
        value: 10_000_000n,
      },
      {
        symbol: 'BOUT',
        address: bout.address,
        decimals: 18,
        name: 'BOUT',
        version: '1',
        router: boutRouter,
        value: 10n * 10n ** 18n,
      },
    ];
    let serial = 0;
    for (const post of [...posts, { id: 'real-idle-post' }])
      for (const row of paymentRows) {
        serial += 1;
        const paywallKey = `paywall-${serial}`;
        const purchaseId = `purchase-${serial}`;
        const checkoutId = `checkout-${serial}`;
        const now = (await client.getBlock()).timestamp;
        const validAfter = now - 1n;
        const validBefore = now + 120n;
        const nonce = await row.router.read.settlementNonce([
          id(post.id),
          id(paywallKey),
          id(purchaseId),
          id(checkoutId),
          creator.account.address,
          payer.account.address,
          row.value,
          validAfter,
          validBefore,
        ]);
        const signature = await payer.signTypedData({
          account: payer.account,
          domain: {
            name: row.name,
            version: row.version,
            chainId: 91342,
            verifyingContract: row.address,
          },
          types: receiveTypes,
          primaryType: 'ReceiveWithAuthorization',
          message: {
            from: payer.account.address,
            to: row.router.address,
            value: row.value,
            validAfter,
            validBefore,
            nonce,
          },
        });
        const payload = {
          x402Version: 1,
          scheme: 'exact',
          network: 'giwa-sepolia',
          payload: {
            signature,
            authorization: {
              from: payer.account.address,
              to: row.router.address,
              value: row.value.toString(),
              validAfter: validAfter.toString(),
              validBefore: validBefore.toString(),
              nonce,
            },
          },
        };
        const requirements = {
          scheme: 'exact',
          network: 'giwa-sepolia',
          maxAmountRequired: row.value.toString(),
          asset: row.address,
          payTo: row.router.address,
          maxTimeoutSeconds: 300,
          extra: {
            name: row.name,
            version: row.version,
            postId: post.id,
            paywallKey,
            purchaseId,
            checkoutId,
            creator: creator.account.address,
          },
        };
        const asset = {
          symbol: row.symbol,
          address: row.address.toLowerCase() as Hex,
          decimals: row.decimals,
          eip712Name: row.name,
          eip712Version: row.version,
          routerAddress: row.router.address.toLowerCase() as Hex,
          routerVersion: 2,
          enabled: true,
          minPaymentAtomic: 1n,
          maxGas: 4_000_000n,
          maxFeePerGasWei: 1_000_000_000_000n,
          dailyGasBudgetWei: 1_000_000_000_000_000_000n,
        };
        const ctx = {
          client,
          vault: vault.address,
          account: facilitator.account,
          reserveBudget: async () => true,
          send: async (call: any) =>
            row.router.write.settle(call.args as any, {
              account: facilitator.account,
              gas: call.gas as bigint,
              gasPrice: call.gasPrice as bigint,
            }),
        };
        const verified = await verifyPaymentV3(payload, requirements, asset, ctx);
        assert.equal(
          verified.isValid,
          true,
          `${row.symbol}/${post.id}: ${verified.invalidReason}`,
        );
        const result = await settlePaymentV3(payload, requirements, asset, ctx);
        assert.equal(
          result.success,
          true,
          `${row.symbol}/${post.id}: ${result.errorReason}`,
        );
        const receipt = await client.getTransactionReceipt({
          hash: result.transaction as Hex,
        });
        console.info(
          `V3 ${row.symbol} ${post.id === 'real-idle-post' ? 'idle' : 'active'} settlement gas: ${receipt.gasUsed}`,
        );
      }
    const idlePostId = id('real-idle-post');
    assert.equal(
      (await vault.read.creatorOf([idlePostId])).toLowerCase(),
      creator.account.address.toLowerCase(),
    );
    assert.equal(
      await vault.read.stakeTokenOf([idlePostId]),
      '0x0000000000000000000000000000000000000000',
    );
    assert.equal(await vault.read.isRegistered([idlePostId]), false);
    assert.equal(await vault.read.totalRewardReserve([usdc.address]), 2_100_000n);
    assert.equal(
      await vault.read.totalRewardReserve([bout.address]),
      2_100_000_000_000_000_000n,
    );
    const idleUsdcPool = await vault.read.previewRewardPool([idlePostId, usdc.address]);
    assert.equal(idleUsdcPool[0], 700_000n);
    assert.equal(idleUsdcPool[1], 0n);
    assert.equal(idleUsdcPool[4], 0n);
    const idleStakeAmount = 10n * 10n ** 18n;
    await bout.write.approve([vault.address, idleStakeAmount], {
      account: boutCurator.account,
    });
    const idleStakeDeadline = (await client.getBlock()).timestamp + 3600n;
    const idleStakeNonce = id('real-idle-first-stake');
    const idleStakeSignature = await signer.signTypedData({
      account: signer.account,
      domain: {
        name: 'Boutlet CurationVault',
        version: '3',
        chainId: 91342,
        verifyingContract: vault.address,
      },
      types: stakeTypes,
      primaryType: 'Stake',
      message: {
        postId: idlePostId,
        creator: creator.account.address,
        curator: boutCurator.account.address,
        stakeToken: bout.address,
        amount: idleStakeAmount,
        deadline: idleStakeDeadline,
        nonce: idleStakeNonce,
      },
    });
    await vault.write.stake(
      [
        idlePostId,
        creator.account.address,
        bout.address,
        idleStakeAmount,
        idleStakeDeadline,
        idleStakeNonce,
        idleStakeSignature,
      ],
      { account: boutCurator.account },
    );
    assert.equal(
      await vault.read.pendingReward([
        idlePostId,
        boutCurator.account.address,
        usdc.address,
      ]),
      0n,
    );
    await networkHelpers.time.increase(604800);
    assert.equal(
      await vault.read.pendingReward([
        idlePostId,
        boutCurator.account.address,
        usdc.address,
      ]),
      700_000n,
    );
    assert.equal(
      await vault.read.pendingReward([
        idlePostId,
        boutCurator.account.address,
        bout.address,
      ]),
      700_000_000_000_000_000n,
    );
    assert.equal(
      await vault.read.pendingReward([
        id(posts[0].id),
        usdcCurator.account.address,
        usdc.address,
      ]),
      700_000n,
    );
    assert.equal(
      await vault.read.pendingReward([
        id(posts[0].id),
        usdcCurator.account.address,
        bout.address,
      ]),
      700_000_000_000_000_000n,
    );
    assert.equal(
      await vault.read.pendingReward([
        id(posts[1].id),
        boutCurator.account.address,
        usdc.address,
      ]),
      700_000n,
    );
    assert.equal(
      await vault.read.pendingReward([
        id(posts[1].id),
        boutCurator.account.address,
        bout.address,
      ]),
      700_000_000_000_000_000n,
    );
  });
});
