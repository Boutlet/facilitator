/**
 * GIWA Sepolia — 메인넷 동일 USDC (FiatTokenV2_2 + FiatTokenProxy) 배포 스크립트
 *
 *   1. FiatTokenV2_2 구현체 배포 → 더미 값으로 초기화해 봉인 (Circle 배포 관례)
 *   2. FiatTokenProxy(구현체) 배포
 *   3. 프록시 admin 을 별도 주소로 이전
 *   4. 프록시를 통해 initialize → initializeV2 → initializeV2_1 → initializeV2_2
 *   5. Faucet 배포 후 masterMinter 가 minter 로 등록
 *
 * 실행:
 *   yarn deploy:usdc:giwa
 *
 * 필요 env:
 *   PROXY_ADMIN_ADDRESS — 프록시 업그레이드 관리 주소 (deployer 와 달라야 함)
 */

import { network } from 'hardhat';
import type { Address, Hex } from 'viem';
import { parseUnits } from 'viem';

const THROWAWAY = '0x0000000000000000000000000000000000000001' as Address;
const FAUCET_ALLOWANCE = parseUnits('100000000', 6);

const { viem } = await network.create();
const [deployer] = await viem.getWalletClients();
const publicClient = await viem.getPublicClient();
const deployerAddress = deployer.account.address;

const proxyAdmin = process.env.PROXY_ADMIN_ADDRESS as Address | undefined;
if (!proxyAdmin || proxyAdmin.toLowerCase() === deployerAddress.toLowerCase()) {
  throw new Error('PROXY_ADMIN_ADDRESS must be set and differ from deployer');
}

// ── write 헬퍼: 채굴 완료 + 성공 여부까지 확인하고 다음 단계로 진행 ────
// viem 의 write 는 해시만 반환하고 채굴을 기다리지 않으므로,
// 순차 의존성이 있는 초기화 체인에서는 매 호출마다 receipt 를 기다려야 한다.
async function writeAndWait(hashPromise: Promise<Hex>, label: string) {
  const hash = await hashPromise;
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`${label} reverted: ${hash}`);
  }
  console.info(`  ✓ ${label} (${hash.slice(0, 10)}…)`);
  return receipt;
}

const masterMinter = deployerAddress;
const pauser = deployerAddress;
const blacklister = deployerAddress;
const owner = deployerAddress;
const lostAndFound = deployerAddress;

// ── 1) SignatureChecker 라이브러리 + 구현체 배포 + 봉인 ───────────────
const signatureChecker = await viem.deployContract('SignatureChecker');
console.info('SignatureChecker (library):', signatureChecker.address);

const impl = await viem.deployContract('FiatTokenV2_2', [], {
  libraries: {
    SignatureChecker: signatureChecker.address,
  },
});
console.info('FiatTokenV2_2 (implementation):', impl.address);

await writeAndWait(
  impl.write.initialize(['', '', '', 0, THROWAWAY, THROWAWAY, THROWAWAY, THROWAWAY]),
  'impl.initialize (봉인)',
);
await writeAndWait(impl.write.initializeV2(['']), 'impl.initializeV2 (봉인)');
await writeAndWait(impl.write.initializeV2_1([THROWAWAY]), 'impl.initializeV2_1 (봉인)');
await writeAndWait(impl.write.initializeV2_2([[], '']), 'impl.initializeV2_2 (봉인)');

// ── 2) 프록시 배포 ────────────────────────────────────────────────────
const proxy = await viem.deployContract('FiatTokenProxy', [impl.address]);
const usdcAddress = proxy.address;
console.info('FiatTokenProxy (USDC address):', usdcAddress);

// ── 3) admin 이전 ─────────────────────────────────────────────────────
await writeAndWait(proxy.write.changeAdmin([proxyAdmin]), 'proxy.changeAdmin');
console.info('Proxy admin:', proxyAdmin);

// ── 4) 프록시를 통한 초기화 체인 ──────────────────────────────────────
const usdc = await viem.getContractAt('FiatTokenV2_2', usdcAddress);

await writeAndWait(
  usdc.write.initialize([
    'USD Coin',
    'USDC',
    'USD',
    6,
    masterMinter,
    pauser,
    blacklister,
    owner,
  ]),
  'usdc.initialize',
);
await writeAndWait(usdc.write.initializeV2(['USD Coin']), 'usdc.initializeV2');
await writeAndWait(usdc.write.initializeV2_1([lostAndFound]), 'usdc.initializeV2_1');
await writeAndWait(usdc.write.initializeV2_2([[], 'USDC']), 'usdc.initializeV2_2');
console.info('Initialized: USD Coin / USDC / 6 decimals, EIP-712 domain version 2');

// ── 5) Faucet 배포 + minter 등록 ──────────────────────────────────────
const faucet = await viem.deployContract('TestUSDCFaucet', [usdcAddress]);
console.info('TestUSDCFaucet:', faucet.address);

await writeAndWait(
  usdc.write.configureMinter([faucet.address, FAUCET_ALLOWANCE]),
  'usdc.configureMinter(faucet)',
);
console.info('Faucet configured as minter, allowance:', FAUCET_ALLOWANCE.toString());

// ── 검증: 초기화 결과 확인 ────────────────────────────────────────────
const [tokenName, tokenSymbol, isMinter] = await Promise.all([
  usdc.read.name(),
  usdc.read.symbol(),
  usdc.read.isMinter([faucet.address]),
]);
if (tokenName !== 'USD Coin' || tokenSymbol !== 'USDC' || !isMinter) {
  throw new Error(
    `post-deploy check failed: ${tokenName}/${tokenSymbol}/minter=${isMinter}`,
  );
}
console.info('Post-deploy check passed ✓');

console.info('\n--- facilitator .env 반영값 ---');
console.info(`TUSDC_ADDRESS=${usdcAddress}`);
console.info('TUSDC_EIP712_NAME=USD Coin');
console.info('TUSDC_EIP712_VERSION=2');
