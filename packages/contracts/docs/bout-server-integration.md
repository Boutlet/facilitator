# BOUT Server 연동 규약

이 문서는 Facilitator에 준비된 BOUT 계약을 Server의 Reward 원장과 연결하기 위한 후속 구현 가이드다. 이번 변경에는 Server 코드·Prisma migration·실제 배포·지급을 포함하지 않는다. 계약의 정확한 ABI는 [BOUTToken](../contracts/BOUTToken.sol), [RewardClaimGateway](../contracts/RewardClaimGateway.sol), 서명·ID·환산 규칙은 [공통 TypeScript 모듈](../scripts/lib/bout-claim.ts)을 기준으로 한다. 배포 설정은 [배포 가이드](bout-deployment.md), 신뢰 경계는 [보안 문서](bout-security.md)를 함께 따른다.

Facilitator 루트의 `yarn contracts:bout:export`는 `packages/contracts/bundle/bout`에 두 계약의 ABI, 이식 가능한 `bout-claim.ts`, fixture 주소·고정 시각·정수 문자열·예상 digest를 포함한 `protocol-vectors.json`을 생성한다. Server 후속 구현은 이 벡터를 통과시키고 검토된 release의 ABI/helper를 함께 사용한다. fixture 주소는 실제 배포 주소가 아니다.

## 1. 지급·전송 정책과 1차 범위

- BOUT는 이름·심볼 `BOUT`, decimals `18`, 초기 공급량 `0`인 자유 전송 ERC-20이다. 사용자는 수령 후 다른 사용자나 외부 서비스로 전송할 수 있다. 토큰 주소 whitelist는 없다.
- Server의 기존 `boutlet-v2-season-design.md` 16·28장에 있는 전송 제한·BOUT whitelist 전제는 이 정책으로 정정해야 한다. 이번 변경에서 해당 Server 문서는 수정하지 않았다. 지급 자격·서비스 이용 권한은 토큰 전송 가능성과 별개다.
- V1 Gateway는 `PLATFORM_MINT / MINT`만 실행한다. `USER_ESCROW / ESCROW_TRANSFER`와 알 수 없는 코드는 거절한다. 후원·예치금·환불·스테이킹·배치 Claim은 지원하지 않는다. 기존 USDC RevenueRouter·CurationVault에 BOUT 주소만 대입해서 호환된다고 취급하지 않는다.
- `BOUTToken.mintReward`는 일회 연결된 Gateway 프록시만 호출한다. Server signer와 relayer는 토큰 직접 민팅 권한을 갖지 않는다. 누구나 유효한 Claim을 제출할 수 있지만 서명된 수취인·금액을 변경할 수 없다.
- 최초 V1은 `burn`·`burnFrom`과 ERC-5805/6372 위임 투표를 포함한다. 지급 이후 사용자가 전송·소비·소각해 잔액이 줄어도 Reward·Claim을 다시 열지 않는다. `totalSupply`는 소각으로 줄지만 `totalMinted`·Gateway 소비 ID·재원 `spent`는 줄지 않는다. [소각·거버넌스 규약](bout-governance.md)을 함께 따른다.

## 2. 기존 Prisma 모델과의 연결

Server의 `src/db/prisma/models/bout/reward.prisma`, `funding.prisma`, `season.prisma` 및 설계 명세 13·14·27장을 기준으로 한다.

| 모델                       | 후속 서비스가 보존할 의미                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `Reward`                   | 확정 귀속·원금 `amountUnits`·안정적 `businessKey`. 정정은 별도 Adjustment로 보존한다.                              |
| `RewardDistribution`       | 시즌·환경당 하나의 영구 지급 레일. 첫 서명 공개 후 domain·chain·Gateway·token·환산·finality를 동결한다.            |
| `BountyFundingLot`         | 발행 예산·COMMITTED 채무 및 재원 소유 문맥. 온체인 민팅 예산과 DB 채무는 각각 검증한다.                            |
| `RewardFundingLeg`         | `(rewardId, environment)`의 단일 재원과 영구 `payoutId32`, 재원 revision.                                          |
| `RewardClaim`              | `(rewardId, environment)`당 하나. `claimId32 = payoutId32`, 지갑·금액·레일 snapshot.                               |
| `RewardClaimAuthorization` | 한 Claim의 재발급 이력. 서명 당시 전체 typed data, nonce, 버전·수취인·금액을 불변 보관한다.                        |
| `RewardClaimTransaction`   | 하나의 Claim 제출·대체 트랜잭션 이력. `chainId + txHash`는 unique다.                                               |
| `RewardClaimReceipt`       | `chainId + txHash + logIndex + blockHash`별 포함 이력. Claim당 projection에 선택한 canonical 최종 영수증은 하나다. |

기본 상태 전이는 `READY → AUTHORIZED → SUBMITTED → CONFIRMED`다. 실패·보류는 `HELD / RECONCILING / VOID` 및 별도 transaction 상태로 표현한다. 체인에 지급되었는지와 DB의 업무상 보상 자격은 서로 다른 사실이다.

## 3. 영구 ID 규약

`H(x) = keccak256(UTF8(x))`, `N(x) = H(x)`로 정의한다. 원본 ID는 비어 있지 않고 앞뒤 공백 없는 원본 문자열을 사용한다. 임의 lowercase, Unicode 정규화, trimming, 자르기 또는 SHA-256 대체를 하지 않는다. 모든 조합은 `abi.encode`이며 `abi.encodePacked`가 아니다.

| 용도                     | 정확한 생성식                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| `claimId32 = payoutId32` | `keccak256(abi.encode(N("boutlet.reward.payout.v1"), H(rewardId), uint8(environment)))`       |
| `domainKey32`            | `keccak256(abi.encode(N("boutlet.reward.distribution.v1"), H(seasonId), uint8(environment)))` |
| `fundingKey32`           | `keccak256(abi.encode(N("boutlet.reward.funding.v1"), H(fundingLotId)))`                      |
| `fundingLegIdHash32`     | `keccak256(abi.encode(N("boutlet.reward.funding-leg.v1"), H(fundingLegId)))`                  |

`derivePayoutId`, `deriveDomainKey`, `deriveFundingKey`, `hashFundingLegId`를 공통 모듈에서 재사용한다. `claimId32`는 수취인, 금액, funding lot, nonce, revision, chain, 계약 배포 주소에 의존하지 않는다. 재원·지갑·배포·트랜잭션 변경은 새 지급 권리가 아니다. 이미 다른 규약으로 실제 서명을 공개한 데이터가 있다면 이 규약으로 조용히 재생성하지 말고 별도 마이그레이션을 먼저 검토한다.

chain/Gateway를 ID에 추가하지 않는 것은 의도된 영구 경제권리 규칙이다. 서명의 chain/Gateway 바인딩은 아래 EIP-712 domain이 담당한다. 새 배포에서 같은 ID로 **새 서명**을 발급하면 독립된 소비 registry 때문에 다시 지급될 수 있으므로, 배포 주소 변경을 새로운 Claim·Distribution 생성 사유로 사용하지 않는다. 기존 Distribution을 동결하고 미해결 서명·tx와 지급 소비 이력을 승계하는 별도 migration이 완료될 때까지 새 레일의 서명 발급을 차단한다.

| Prisma enum                                     | wire 값       |
| ----------------------------------------------- | ------------- |
| `RewardEnvironment.TESTNET / MAINNET`           | `uint8 0 / 1` |
| `BountyFundingKind.PLATFORM_MINT / USER_ESCROW` | `uint8 0 / 1` |
| `RewardPayoutMethod.MINT / ESCROW_TRANSFER`     | `uint8 0 / 1` |

V1 지급은 fundingKind와 payoutMethod가 각각 `0`인 경우만 허용한다. 환경 코드가 `TESTNET`이라는 사실만으로 모든 Reward에 테스트 지급 권리가 생기지는 않는다. `Reward.claimEnvironments`와 실제 해당 환경 FundingLeg가 필요하다.

## 4. EIP-712 서명 규약

서명 스키마 이름은 `boutlet.reward-claim.v1`, primary type은 `RewardClaim`이다. 도메인은 다음과 같다.

```text
name              = BoutletRewardClaim
version           = 1
chainId           = 배포된 체인의 실제 chain ID
verifyingContract = RewardClaimGateway 프록시 주소
```

GIWA Sepolia의 chain ID는 `91342`다. 토큰 Permit·EIP-3009의 도메인 `BOUT / 1 / token proxy`와 혼용하지 않는다. 구현체 주소로 서명하지 않는다.

메시지는 아래 18개 필드를 이 순서·타입 그대로 사용한다. 메시지의 `uint256`은 HTTP·JSON·Prisma 경계에서 정수 문자열로 보존하고, TypeScript 계산에는 `bigint`를 사용한다. 세 개의 `uint8` enum만 JSON 정수 `0` 또는 `1`이다.

| 순서 | 필드                 | 타입      | Server 원본                                |
| ---- | -------------------- | --------- | ------------------------------------------ |
| 1    | `domainKey32`        | `bytes32` | Distribution 영구 domain key               |
| 2    | `claimId32`          | `bytes32` | 영구 Claim key                             |
| 3    | `payoutId32`         | `bytes32` | 영구 FundingLeg 지급 key; Claim key와 동일 |
| 4    | `fundingKey32`       | `bytes32` | 실제 선택한 FundingLot key                 |
| 5    | `fundingLegIdHash32` | `bytes32` | 위 규약으로 계산한 FundingLeg ID hash      |
| 6    | `fundingLegRevision` | `uint256` | 서명 당시 FundingLeg revision              |
| 7    | `environment`        | `uint8`   | TESTNET=0, MAINNET=1                       |
| 8    | `fundingKind`        | `uint8`   | V1 PLATFORM_MINT=0                         |
| 9    | `payoutMethod`       | `uint8`   | V1 MINT=0                                  |
| 10   | `token`              | `address` | BOUTToken 프록시                           |
| 11   | `recipient`          | `address` | 검증한 지급 지갑 snapshot                  |
| 12   | `amountAtomic`       | `uint256` | 정확히 환산한 양수 BOUT atomic 금액        |
| 13   | `claimRevision`      | `uint256` | Claim의 revision                           |
| 14   | `ledgerVersion`      | `uint256` | Reward의 서명 당시 원장 버전; 양수         |
| 15   | `nonce`              | `bytes32` | 재발급별 새로운 암호학적 난수; 0 금지      |
| 16   | `validAfter`         | `uint256` | UTC Unix seconds                           |
| 17   | `deadline`           | `uint256` | UTC Unix seconds                           |
| 18   | `signerEpoch`        | `uint256` | 서명 시 Gateway `signerEpoch()`; 초기값 1  |

`validAfter < deadline`이어야 하며 Claim은 **`validAfter <= block.timestamp <= deadline`**에서 유효하다. 토큰 EIP-3009의 엄격한 경계 `validAfter < now < validBefore`와 다르다. Date의 milliseconds를 그대로 넣지 않는다. Claim revision과 funding revision은 0을 허용하지만 ledgerVersion은 양수다. minimum revision은 Gateway가 실제 검사하며, ledgerVersion·funding revision의 업무상 최신성은 Server가 검증한다.

```ts
import { claimTypedData, hashClaim } from '../scripts/lib/bout-claim.js';

const typedData = claimTypedData(chainId, gatewayProxy, authorization);
const digest = hashClaim(chainId, gatewayProxy, authorization);
// signer가 typedData에 서명한다. digest와 Gateway.hashClaim(authorization)의
// 결과가 같아야 한다. 이 결과는 DB commit 이후에만 사용자/relayer에 공개한다.
```

예시는 규약 설명이며 Server에 그대로 붙이는 서비스 구현은 아니다. `signingSchemaVersion`, 전체 `typedDataSnapshot`, digest를 의미하는 `payloadHash32`, 실제 `signerAddress`, 공개 키 버전 참조 `signerKeyRef`를 보존한다. 기존 Prisma에 signerEpoch 전용 컬럼이 없어도 typedDataSnapshot에는 반드시 포함한다. private key·mnemonic·세션 token은 저장하지 않는다. 아직 실행 가능한 서명의 접근 권한도 제한한다.

## 5. 금액과 예산

원장 `Season.unitDecimals` 기본값 `6`과 BOUT decimals `18`을 구분한다. 1포인트=1 BOUT 정책이면 numerator=`1000000000000`, denominator=`1`이다. `1000000` units는 `1000000000000000000` atomic BOUT다. 이 비율은 정책 확정 후 Distribution에 저장·동결하며 문자열 symbol만 보고 환산하지 않는다.

```text
product = amountUnits × unitsToAtomicNumerator  // arbitrary precision
amountAtomic = product ÷ unitsToAtomicDenominator
필수: 모든 입력 정수, 양수, 나머지=0, 0<amountAtomic<=uint256Max
```

`unitsToAtomic` helper를 사용한다. JS Number·float·반올림·Prisma Decimal의 반올림에 의존하지 않는다. `Decimal(78,0)`만으로 uint256 범위나 입력 소수 금지를 보장하지 못하므로 DB 입력 전 검증한다. 중간 곱셈은 임의정밀도로 계산하고 최종 금액 범위를 검사한다.

관리자는 온체인 `configureDistribution`과 `configureMintFunding`으로 atomic 단위 예산을 승인해야 한다. Token의 `issuanceLimit-totalMinted`, Distribution의 `cap-spent`, FundingLot의 `cap-spent`를 모두 통과해야 민팅된다. Token ceiling은 의결권 checkpoint의 안전 한도 `MAX_VOTING_SUPPLY = 2^208-1` atomic 이하이며, 소각 후 `totalSupply`가 작아져도 누적 민팅 여유를 계산할 때 supply를 사용하지 않는다. 이 한도는 DB의 COMMITTED 채무·공개 예산·source-owner 검증을 대체하지 않는다. 예산 축소·비활성화 전에는 이미 공개된 서명과 미지급 채무를 대사한다.

계약은 FundingLot cap들의 합이 Distribution cap 이내인지, Distribution cap들의 합이 Token ceiling 이내인지까지 강제하지 않는다. 실제 지급은 매번 세 누적 지출 상한으로 제한되지만, 초과 배정된 여러 권한의 지급 가능성이 모두 보장되지는 않는다. Server는 Season/Participant·Lot·Reward·Leg·Claim의 고정 잠금 아래 AVAILABLE/RESERVED/COMMITTED/PAID와 공개 서명까지 포함한 배정 합계를 검증해야 한다. mutable `issuanceLimit`을 변경 불가능한 고정 총발행량으로 사용자에게 표시하지 않는다.

## 6. 권한 발급 서비스

1. 로그인·청구 액션을 인증하고 `sessionUserId = Reward.beneficiaryActor.userId = UserAccount.userId`를 검증한다. HUMAN·활성 Actor와 User, Participant 자격, 보상 FINALIZED, 지급 제한을 확인한다. 삭제된 계정의 권리를 새 계정에 자동 연결하지 않는다.
2. 지급 UserAccount의 `verifiedAt != null`, `revokedAt == null`, 현재 사용자 소유, 지원 EVM 계정·체인을 확인한다. 지갑 연결 서명을 지급 동의로 재사용하지 않는다. `AUTHENTICATED_ACTION` 또는 별도의 `SIGNED_CHALLENGE_V1`을 검증하고 `intentMethod / intentProof / intentVerifiedAt`를 기록한다. 스마트계정은 해당 체인의 배포·소유 검증을 별도로 처리한다.
3. RPC preflight는 가능한 트랜잭션 밖에서 수행한다. Gateway·token 연결, domain·budget·pause·signer epoch·소비 상태를 확인한다. DB 잠금 후에는 읽었던 버전과 설정이 아직 유효한지도 재검증한다.
4. 고정 순서 `Season/Participant → FundingLot → Reward → FundingLeg → Claim`로 잠근다. 허용 환경, Distribution ACTIVE, 재원 종류, source-owner, COMMITTED 채무, 원장·leg·Claim revision, 미해결 서명·트랜잭션을 확인한다. 같은 시즌의 다른 바운티 자금으로 보상을 승인하지 않는다.
5. 같은 `(rewardId, environment)` Claim을 영구 ID로 upsert하고 정확한 금액·지갑 snapshot을 만든다. 온체인에서 이미 소비된 경우 새 권한을 발급하지 않고 지급 이벤트를 복구한다.
6. `(claimId, idempotencyKey)`를 조회한다. 같은 키·같은 논리 요청에는 **원래 nonce/deadline/signature 응답**을 반환한다. 같은 키의 다른 `requestHash`는 거절한다. requestHash에서 Server 생성 nonce·deadline을 제외하며 만료된 같은 키를 자동 재발급하지 않는다.
7. 현재 minimum revision·signer epoch에 맞춰 서명한다. KMS 등 외부 작업을 DB 잠금 밖에서 수행했다면, 결과 공개 전에 같은 순서로 잠금을 다시 획득하고 관련 버전·snapshot·idempotency를 재검증한다. 오래된 결과는 공개하지 않고 폐기한다. 실패한 DB transaction에서 생성된 서명도 밖으로 보내지 않는다.
8. Authorization·typed data·서명·최초 idempotency 응답·Claim AUTHORIZED·Distribution frozenAt와 재시도 가능한 작업을 원자적으로 영속화한다. **commit 성공 후에만** 사용자나 relayer에 공개한다. 직렬화 충돌 시 논리 요청 전체를 다시 검증한다.

DB와 체인을 하나의 ACID transaction으로 묶지 않는다. 권한 발급과 지급 실행 사이의 실패를 영속 작업·재시도·대사로 복구한다. Server의 기존 durable job 체계를 활용하거나 후속 작업에서 transactional outbox를 추가한다. 이 문서의 outbox는 현재 Prisma에 이미 존재하는 기능이라고 가정하지 않는다.

## 7. Relayer와 제출 복구

- relayer는 signer와 별도 가스 지갑이다. 인증·rate limit·수수료 예산을 적용하되 사용자의 명시적 청구 동의 없이 자동 청구를 기본값으로 넣지 않는다.
- 작업에는 정확한 authorization과 signature를 보존한다. 보내기 직전에도 체인·주소·소비·취소·epoch·기간을 확인한다. 같은 권한을 다시 제출해도 지급은 한 번이다.
- sender nonce 할당을 단일 지갑 내에서 직렬화한다. 가능한 경우 서명된 raw transaction·계산된 txHash·nonce·작업 식별을 durable하게 기록한 뒤 broadcast한다. 비밀키는 저장하지 않는다. 필요한 outbox 스키마는 별도 구현한다.
- broadcast 응답 유실은 실패 확정이 아니다. 저장한 txHash·sender nonce·Gateway 로그·`consumedClaimId`를 조회한다. 재전송·fee replacement를 새 Reward나 지급 ID로 만들지 않는다.
- 동일 sender+nonce의 여러 후보 tx를 Transaction 이력으로 보존한다. replacement 연결은 같은 chain/sender/nonce/claim이어야 하고 cycle을 금지한다. 새 tx를 보냈다는 이유만으로 기존 tx를 REPLACED로 확정하지 않는다.
- **1 tx = 1 Claim**이다. 기존 `(chainId, txHash)` unique를 우회하려고 동일 tx를 여러 Claim 행에 복제하지 않는다. 배치 기능은 별도 Transaction↔Claim 모델과 정책이 필요하다.
- 클라이언트 신고가 없거나 process가 중단되어도 인덱서가 `ClaimPaid`의 indexed claimId를 찾아 지급을 복구해야 한다. 이 경우 authorizationId를 알 수 없는 tx 이력도 보존할 수 있다.

## 8. 이벤트·영수증 검증과 finality

`ClaimPaid(bytes32 indexed claimId32, bytes32 indexed domainKey32, address indexed recipient, ClaimAuthorization authorization, bytes32 authorizationDigest)`는 전체 18필드 tuple을 포함한다. indexed 값만 검사하지 않는다.

1. 지원 체인·정확한 Gateway 프록시 주소·정확한 ABI에서 나온 성공 receipt와 로그인지 확인한다.
2. indexed claim/domain/recipient와 tuple 내부의 동일 값이 일치하는지 확인한다. 전체 tuple을 불변 Authorization snapshot과 비교한다. 현재 Claim row가 변경되었더라도 과거 authorization과 일치하는 실제 지급을 무시하지 않는다.
3. tuple의 token, payout ID, funding key·leg hash·revision, enum, recipient, amount, nonce, claim/ledger version, epoch와 유효기간을 확인한다. `hashClaim`을 로컬에서 재계산하여 event의 `authorizationDigest`와 대조한다. 최신 signer나 epoch로 과거의 유효한 지급을 재해석하지 않는다.
4. canonical blockHash 포함 여부와 Distribution에 고정한 finality 정책을 검증한다. Token의 `Transfer(0x0, recipient, amount)`도 같은 tx의 BOUT 프록시에서 발생했는지 대조하고, Gateway 소비 상태·mint 총계와 정기 대사한다. 잔액은 자유 전송으로 변할 수 있으므로 현재 balance가 지급 금액과 같아야 한다고 요구하지 않는다.
5. `txHash / logIndex / blockNumber / blockHash / timestamp / raw tuple / digest / verificationPolicy`를 Receipt에 보존한다. sourceEvent FK만으로 증거를 대체하지 않는다.
6. Claim 잠금 아래 검증된 최종 영수증 하나를 `selectedForProjection=true`로 선택한다. Claim CONFIRMED, Authorization CONSUMED, FundingLeg PAID 및 append-only FundingLedger posting을 같은 DB transaction에서 멱등 반영한다.

`receipt.status=success`, txHash 신고, L2 N블록, Flashblocks 신호만으로 지급을 최종 확정하지 않는다. GIWA는 `unsafe`(sequencer 생성), `safe`(L1 게시), `finalized`(대응 L1 블록 최종 확정)를 구분한다. 운영 RPC의 block tag 지원을 검증하고 실제 공개한 정책을 준수한다. 해당 RPC가 필요한 finality를 제공하지 못하면 조용히 낮은 정책으로 fallback하지 않는다. [GIWA 공식 확정성 설명](https://docs.giwa.io/giwa-chain/en/network-information/diffs-ethereum-giwa), [Flashblocks](https://docs.giwa.io/giwa-chain/en/network-information/flashblocks)

## 9. 취소·지갑 변경·reorg

기존 서명이 살아 있는 동안 새 지갑에 같은 Claim의 서명을 공개하지 않는다. `cancelClaimAuthorization(nonce)`는 해당 nonce를 취소하고, `invalidateClaim(claimId32, newMinimumRevision)`은 더 낮은 모든 Claim revision을 거절한다. `invalidateAllAuthorizations()`와 `rotateSigner(newSigner)`는 epoch를 증가시켜 모든 과거 epoch를 무효화한다. 어느 기능도 지급된 Claim을 미지급으로 되돌리지 않는다.

취소 요청과 기존 지급이 경합하면 먼저 canonical 포함된 동작이 결과를 결정한다. **취소 tx 제출만으로** DB CANCELED·새 수취인 공개를 진행하지 않는다. 취소·revision invalidation이 정해진 finality를 통과했고 Claim이 미소비이며 관련 tx가 해결되었는지 확인한 뒤 같은 지급 ID로 새 snapshot·revision·nonce를 발급한다. 만료 경로를 사용해도 deadline 경과만 보지 말고 과거 포함 tx·소비 여부를 확인한다.

reorg 발견 시 해당 inclusion의 canonical·selectedForProjection을 해제하고 invalidatedAt을 기록하며 transaction은 REORGED, Claim은 RECONCILING으로 전환한다. 원본 이력을 삭제하거나 새 blockHash로 덮어쓰지 않는다. 재포함은 새 Receipt inclusion으로 보존한다. 온체인 소비 상태와 재포함을 먼저 확인하며 자동 재민팅·새 Claim 생성·다른 재원으로 우회 지급하지 않는다.

선택 영수증 해제만으로 기존 PAID 분개가 자동 취소되지는 않는다. 실제 chain 상태를 검증하고 별도 idempotency business key를 가진 compensating ledger entry로 정정한다. 두 개의 충돌하는 canonical 최종 지급이 관찰되면 사실을 모두 보존하고 HELD/RECONCILING에서 조사한다. unique 제약을 피하려고 사실인 이벤트를 임의 canonical=false로 만들지 않는다.

## 10. TESTNET 파일럿과 운영 인수 조건

Season 0 PLATFORM_MINT 기여 보상의 명시적으로 허용된 TESTNET 파일럿은 MAINNET 권리와 독립적이며 ID의 environment로 구분한다. 별도 simulation FundingLot·Leg·예산을 사용한다. 테스트 지급은 메인넷 보상 자격의 선행 조건이 아니며 메인넷 예산을 차감하지 않는다. CURATION·USER_ESCROW 권리를 다른 환경으로 자동 미러링하지 않는다. 완료된 TESTNET Claim은 원장 정정이나 메인넷 금액 변경으로 다시 열지 않는다.

Server 연동 인수 시 다음을 검증한다.

- 공통 ID·enum·typed data 테스트 벡터와 Solidity `hashClaim` 일치.
- 권한·지갑·소유·청구 동의 검증 및 고정 잠금 순서, idempotency 원본 응답 보존.
- commit 직전·직후, 서명 직후, broadcast 응답 유실, 채굴 후 projector 전 process 중단 복구.
- 동일 Claim 재서명·중복 요청·replacement·취소 경합·지갑 변경·signer 회전.
- 미신고 지급 발견, canonical 포함 검증, finality 지연·reorg·재포함·보상 분개 대사.
- DB 원장·Authorization·Receipt·Gateway 소비·Distribution/Funding spent·Token totalMinted의 정기 대사.
- 자유 전송된 토큰 잔액을 최초 보상 금액이나 미청구 권리로 오인하지 않는 화면·API.

온체인 계약은 실제 평가 결과와 수혜자의 업무상 정당성을 독립적으로 검증하지 않는다. Signer가 같은 보상에 다른 ID를 허위 발급하면 ID별 중복 방지만으로는 이를 알아낼 수 없다. 지급 ID 생성 규약·Server source-owner 검증·관리자 승인 예산·감사·대사를 함께 적용한다.

## 11. 소각·투표 이력의 후속 projection

`Transfer(holder, address(0), amount)`는 소각이다. 일반 전송과 구분해 current token supply·holder balance projection에 반영하되 기존 Reward·Claim·PAID 분개를 되돌리거나 발행 예산을 RELEASED로 이동하지 않는다. 소각은 후원 환불이나 미지급 권리의 복구가 아니다. `totalSupply <= totalMinted`가 정상이며 그 차이를 지급 유실로 취급하지 않는다. Gateway·권한·영수증 대사는 누적 `totalMinted` 및 소비 이력을 사용한다.

위임과 투표는 별도 후속 서비스다. `delegates`, `getVotes`, `getPastVotes`, `getPastTotalSupply`, Governor proposal snapshot·deadline·state를 정확한 체인과 주소에서 조회한다. 잔액이나 DB Reward 점수를 의결권으로 대체하지 않는다. holder는 self-delegate 또는 다른 대표자 위임을 해야 현재 votes가 생기며 미위임 공급도 snapshot quorum의 분모에 포함된다.

Permit와 `delegateBySig`가 같은 holder별 순차 nonce를 소비하므로 서명 요청별로 현재 `nonces(holder)`를 다시 읽고 병렬 발급 충돌을 관리한다. EIP-3009와 Claim nonce 규칙은 그대로 유지한다. 위임 서명은 사용자 청구 동의나 Claim signer 권한이 아니다.

`DelegateChanged`, `DelegateVotesChanged`, Governor proposal/vote, Timelock queue/execute 및 소유권 변경 이력도 canonical inclusion·finality·reorg를 처리해야 한다. 투표 집계는 Governor의 역사 snapshot을 따르고, 사용자 화면의 편의 cache가 온체인 결과를 덮어쓰지 않게 한다. Token/Gateway owner가 bootstrap admin에서 Timelock으로 전환되면 승인된 실행 증거로 운영 manifest를 명시적으로 인수하며 단순히 현재 owner를 읽어 자동 신뢰하지 않는다. 이번 작업에서 Server의 API·DB·인덱서나 투표 UI를 구현한 것은 아니다.
