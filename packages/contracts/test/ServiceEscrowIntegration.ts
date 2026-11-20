import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'esbuild';
import { network } from 'hardhat';
import { encodeFunctionData, keccak256, toHex } from 'viem';

it('service deposit EIP-3009 nonce agrees across TS/Solidity and sponsor preserves buyer gas balance', async () => {
  const { viem, networkHelpers } = await network.create('hardhatGiwaTest');
  const dir = fileURLToPath(new URL('../../../src/lib/services/', import.meta.url));
  const bundled = await build({
    stdin: {
      contents: 'export * from "./protocol.ts"; export * from "./facilitator.ts";',
      resolveDir: dir,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  });
  const temp = await mkdtemp(join(tmpdir(), 'boutlet-service-integration-'));
  const file = join(temp, 'core.mjs');
  await writeFile(file, bundled.outputFiles[0].contents);
  const core = await import(pathToFileURL(file).href);
  const [owner, depositor, seller, treasury, payer, signer] =
    await viem.getWalletClients();
  const client = await viem.getPublicClient();
  const token = await viem.deployContract('MockPaymentAsset', ['BOUT', 'BOUT', 18]);
  const vault = await viem.deployContract('CurationVaultV3', [
    signer.account.address,
    owner.account.address,
    3600n,
  ]);
  const impl = await viem.deployContract('RevenueRouterV2', [
    token.address,
    vault.address,
  ]);
  const proxy = await viem.deployContract('RevenueRouterProxy', [
    impl.address,
    encodeFunctionData({
      abi: impl.abi,
      functionName: 'initialize',
      args: [treasury.account.address, owner.account.address],
    }),
  ]);
  const router = await viem.getContractAt('RevenueRouterV2', proxy.address);
  const escrow = await viem.deployContract('ServiceEscrow', [
    token.address,
    router.address,
    owner.account.address,
  ]);
  await vault.write.setPaymentAsset([token.address, true]);
  await vault.write.setRouter([router.address, true]);
  await router.write.setServiceEscrow([escrow.address, true]);
  await escrow.write.setOperatorRoles([depositor.account.address, 1]);
  await token.write.mint([payer.account.address, 100n * 10n ** 18n]);
  const rail = {
    chainId: 91342,
    escrow: escrow.address,
    token: token.address,
    router: router.address,
    vault: vault.address,
    tokenName: 'BOUT',
    tokenVersion: '1',
  };
  const terms = {
    orderId: core.serviceOrderId32('order-id'),
    sliceId: core.serviceSliceId32('slice-id'),
    termsHash: keccak256(toHex('terms')),
    anchorPostId: keccak256(toHex('anchor')),
    payer: payer.account.address,
    seller: seller.account.address,
    treasury: treasury.account.address,
    amount: 10n ** 18n,
    refundWindowSeconds: 604800,
  };
  const now = (await client.getBlock()).timestamp;
  const authorization = {
    validAfter: now - 1n,
    validBefore: now + 180n,
    nonce: core.serviceDepositNonce(rail, terms, now - 1n, now + 180n),
    signature: '0x',
  };
  assert.equal(
    await escrow.read.depositNonce([
      terms,
      authorization.validAfter,
      authorization.validBefore,
    ]),
    authorization.nonce,
  );
  authorization.signature = await payer.signTypedData({
    ...core.serviceDepositTypedData(rail, { terms, authorization }),
    account: payer.account,
  });
  const deposit = { terms, authorization };
  const context = {
    rail,
    client,
    relayer: depositor.account.address,
    confirmations: 2,
    load: async () => null,
  };
  assert.deepEqual(await core.verifyServiceDeposit(deposit, context), { isValid: true });
  const gasBefore = await client.getBalance({ address: payer.account.address });
  const call = core.serviceDepositCall(rail, deposit);
  const hash = await escrow.write.deposit(call.args, { account: depositor.account });
  await networkHelpers.mine();
  const result = await core.reconcileServiceDeposit(terms, context, hash);
  assert.equal(result.state, 'CONFIRMED');
  assert.equal(await client.getBalance({ address: payer.account.address }), gasBefore);
  assert.equal(await token.read.balanceOf([escrow.address]), 10n ** 18n);
  assert.equal(await token.read.balanceOf([seller.account.address]), 0n);
  assert.equal(await token.read.balanceOf([treasury.account.address]), 0n);
  assert.equal(
    (await escrow.read.getOrder([terms.orderId])).terms.refundWindowSeconds,
    604800,
  );
});
