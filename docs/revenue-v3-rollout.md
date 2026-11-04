# 다중 토큰 결제·큐레이션 V3 배포 및 운영 가이드 — 고정 90/7/3·7일 재원 배분

대상: `/Users/sjjin/Desktop/boutlet-dev`의 `facilitator`, `server`, `worker`, `web-app`. 같은 GIWA Sepolia 체인(`91342`)에서 사용하는 신규 배포다. 이 구현 작업에서는 실체인 배포, 운영 환경변수 수정, 실제 DB 마이그레이션을 실행하지 않았다.

## 1. 적용되는 동작

```mermaid
flowchart LR
  C[큐레이터] -->|게시물당 한 토큰: BOUT 또는 tUSDC| V[CurationVaultV3]
  P[구매자 EIP-3009 서명] --> F[Facilitator: ETH 가스 대납]
  F --> U[tUSDC RevenueRouterV2]
  F --> B[BOUT RevenueRouterV2]
  U -->|tUSDC 7%| V
  B -->|BOUT 7%| V
  U --> D[창작자 90% / 플랫폼 3%]
  B --> D
  V -->|결제 토큰별 claim| C
```

- 첫 **성공한 서버 승인 스테이크**가 게시물의 스테이크 토큰과 최소·최대 원금을 고정한다. 모두 출금해도 이 토큰과 한도는 유지된다. BOUT 스테이크 게시물에서 tUSDC 결제를 받을 수 있고, 반대도 가능하다.
- 스테이크 허용 목록과 결제 허용 목록은 별개다. 이후 스테이크 토큰을 비활성화하면 해당 토큰의 신규 포지션이 중단된다. 기존 원금 출금·보상 청구 권리는 유지된다.
- 같은 게시물의 지분은 선택된 스테이크 토큰으로만 계산한다. 기존 순서 가중치(`amount × priorityBps(sequence) / 10000`)를 적용하고, 보상 누적 인덱스·미청구액은 결제 토큰마다 분리한다. 환율 변환이나 서로 다른 토큰 수량 합산은 하지 않는다.
- 활성 지분 유무와 관계없이 결제 토큰으로 항상 **창작자 90% / Vault 큐레이터 재원 7% / 플랫폼 3%**를 정산한다. 원자 단위 내림 오차는 플랫폼 몫에 귀속된다. 예: 100 BOUT 결제 → 창작자 90 BOUT, Vault 7 BOUT, 플랫폼 3 BOUT.
- 첫 스테이크 전에도 결제가 가능하다. 결제는 게시물의 creator만 바인딩하고, **스테이크 토큰·최초 스테이크 순번·스테이크 한도를 결정하지 않는다.** 활성 지분이 없는 동안의 7%는 해당 게시물·결제 토큰의 대기 재원이다.
- 첫 활성 스테이크가 생기면 누적 재원을 **활성 지분이 존재하는 시간 604,800초(7일)**에 걸쳐 배분한다. 첫 참여 직후 누적액 전액을 claim할 수 없다. 활성 지분이 있는 동안 새로 들어오는 결제의 7%는 현재 지분에 즉시 배분한다.
- `requestExit`부터 지분이 제거되고 대기기간 후 `finalizeExit`는 **원금만** 반환한다. 보상은 토큰별 `claim(postId, rewardToken)`으로 따로 받는다. 출금·재참여 후에도 기존 미청구액은 유지된다.
- 같은 구매의 여러 결제 토큰 시도는 공통 `checkoutId`, 개별 `purchaseId`를 사용한다. 모든 V3 Router가 공유 Vault에서 checkout을 소비하므로 한 checkout의 두 토큰 동시 정산이 원자적으로 차단된다.
- 기존 게시물은 저장된 Vault V2/Router V1을 계속 쓴다. 기존 원금이나 게시물을 V3로 자동 이전하지 않는다.
- 결제 자산은 Vault 수명 전체에 걸쳐 최대 8개다. 비활성화해도 자리를 반환하지 않는다. 등록된 원금·보상 토큰은 `recoverForeignToken`으로 회수할 수 없다.

현재 결제 경로는 EIP-3009 `receiveWithAuthorization`을 지원하는 ERC-20용이다. tUSDC와 이 저장소의 BOUTToken이 해당한다. 일반 ERC-20을 허용 목록에 넣는 것만으로 가스리스 결제가 생기지는 않는다. EIP-3009 미지원 자산에는 별도 permit/Permit2/스마트 계정 결제 경로를 추가해야 한다. 수수료 차감 전송·리베이스 토큰은 등록하지 않는다. 실제 잔액 증가량이 다른 전송은 계약이 거절한다.

가스 대납 범위는 x402 **결제 정산**이다. 스테이크/원금 출금/수익 claim 트랜잭션의 가스는 현재 큐레이터가 부담한다. permit은 approve 트랜잭션을 줄이는 기능이며 가스 대납 기능은 아니다. 이 BOUT 수익 claim은 별도의 RewardClaimGateway 시즌 보상 민팅과 무관하다.

### 1.1 7일 배분의 정확한 의미

- 7일은 개인별 잠금 기간이나 달력상의 만료일이 아니라 **풀에 활성 가중치가 있는 시간**이다. 마지막 큐레이터의 `requestExit` 즉시 배분 시계를 멈춘다. 원금 출금 대기 중인 포지션에는 새 보상이 배분되지 않는다.
- 재참여하면 기존 배분 총액·이미 배분한 금액·경과 시간을 유지한 채 이어간다. 참여 또는 결제마다 7일을 다시 시작하지 않는다.
- 중단 중 추가된 수익은 별도의 대기 잔액에 합산한다. 기존 배분이 완료되면 대기 잔액으로 다음 7일 배분을 시작한다. 토큰마다 진행 중 배분 1개와 대기 잔액 1개만 유지하므로 과거 기간을 무한 순회하지 않는다.
- 배분 목표는 `floor(배분총액 × 경과활성초 / 604800)`이다. 이전 배분 목표와의 차액만 보상 인덱스에 넣어 잦은 claim/checkpoint로 배분 기간이나 총액이 달라지지 않게 한다. 지분 변경 직전에 기존 가중치로 정산한다.
- 정산 비율의 내림 잔여금은 트레져리에 가지만, **큐레이터 지분 인덱스의 정수 나눗셈 나머지는 Vault에 남는다.** 지분 변경에 따라 원자 단위의 claim dust가 남을 수 있다. 배분 기간 종료가 모든 개인의 반올림 나머지까지 즉시 지급한다는 뜻은 아니며, 해당 잔액도 `totalRewardReserve = funded - claimed`에 포함해 보호한다.
- 기존 순번 우대(첫째 2배, 둘째 1.5배)는 유지한다. 먼저 참여한 사람은 먼저 발생한 보상과 높은 단위 스테이크 가중치를 갖지만, 확정 수익률이나 홍보 성과를 보장하지 않는다.
- 아무도 스테이크하지 않으면 재원은 계속 보관된다. 게시물 삭제, 결제 자산 비활성화, Vault pause 때문에 재원이 자동으로 creator/treasury에 반환되지는 않는다. 등록된 경제 토큰의 운영자 임의 회수도 불가능하다.
- 결제 토큰 비활성화는 새 입금을 중단한다. 기존 재원의 배분과 claim은 유지한다. 스테이크 토큰이 비활성화되어 재참여할 수 없는 경우에는 재개를 위해 해당 스테이크 자산을 다시 허용해야 한다.
- `pause()`는 신규 stake를 막는 기존 운영 제어다. 이미 활성 지분이 존재하면 배분 시간은 계속 진행한다. 배분 시계를 멈추는 조건은 `totalWeight == 0`이다. 모든 사용자가 emergencyExit하면 마지막 활성 지분 제거 시점에 정지한다.

예: 큐레이터 없이 70 USDC 적립 → A 첫 스테이크 → 활성 하루 후 A 보상 약 10 USDC → A 출금 요청 → 달력상 일주일이 지나도 남은 60 USDC와 활성 6일은 그대로 → 새 참여 시 이어 배분. 다른 사람이 중간 참여하면 이후 배분액만 현재 가중치로 나눈다.

### 1.2 정책 식별과 미배포 V3 경계

이번 코드는 미배포 V3 후보를 완성하는 변경이다. 계약 ABI 버전은 Vault `VERSION=3`, Router `VERSION=2`를 유지하되, **양쪽 `REVENUE_POLICY=2`와 Vault `RESERVE_RELEASE_DURATION=604800`을 반드시 확인**한다. 7일은 계약 상수이며 환경변수나 운영자 변경 함수로 바꿀 수 없다. 신규 서비스의 정책 검증은 이전 97/3 V3 후보를 거절한다.

기존 Vault V2/Router V1 게시물은 기존 정책과 주소를 유지한다. 만약 이전 V3 후보를 이미 외부에서 배포·사용했다면 이 가이드를 단순 인플레이스 업그레이드로 실행하지 않는다. Vault는 비업그레이드형이고 Router도 Vault 변경을 금지한다. 기존 계약·서비스의 claim/exit 경로를 유지하며 새 Vault/Router 및 배포별 manifest/version dispatch를 별도로 준비해야 한다. 이미 크리에이터에게 지급된 과거 97%는 회수하거나 새 재원으로 소급 계상하지 않는다.

### 1.3 원장과 공개 화면

`RevenueNotified`는 실제 입금, `RevenueAllocated`는 개인 지분에 배분되는 금액이다. 재원 배분을 매출 입금으로 다시 세지 않는다. 첫 결제의 `RevenuePoolInitialized`와 첫 스테이크의 `PostRegistered`도 별개다. `Settled.curationActive=false`와 `curatorAmount>0` 조합은 정상이다.

Worker는 동일 블록의 `previewRewardPool` 결과로 `queuedReserveAtomic`, `streamRemainingAtomic`, `remainingActiveSeconds`, `accruedAtomic`(총입금), `totalAllocatedAtomic`, `claimedAtomic`을 함께 저장한다. 이벤트 금액을 이 snapshot 총액에 다시 더하지 않는다. 시간만 지나도 preview가 증가하므로 API/Web의 최신 온체인 조회가 현재 claim 가능액의 기준이다. DB fallback은 마지막 인덱싱 시점의 조회임을 표시한다.

공개 화면은 로그인·지갑 연결 전에도 토큰별 풀 재원과 배분 정책을 보여준다. 풀의 미배분 재원과 내 청구 가능액은 구분한다. 서로 다른 토큰을 단순 합산하거나 누적 재원을 개인의 즉시 지급 보상처럼 표시하지 않는다.

## 2. 변경 파일과 버전 경계

| 영역        | 주요 위치                                                                                  | 역할                                                     |
| ----------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| 계약        | `facilitator/packages/contracts/contracts/CurationVaultV3.sol`, `RevenueRouterV2.sol`      | 공유 지분, 자산별 보상, checkout 소비, 토큰별 Router     |
| 계약 도구   | `packages/contracts/scripts/deploy-revenue-v3.ts`, `check-revenue-v3.ts`                   | 신규 배포와 읽기 전용 구성 검증                          |
| 인터페이스  | `facilitator/packages/contracts/docs/revenue-v3-interface.md`                              | ABI, EIP-712 타입, 이벤트                                |
| Facilitator | `facilitator/src/lib/x402/{assets,facilitator-v3,gas-budget}.ts`                           | 자산 라우팅, 서명·온체인 구성 검증, 가스 정책, 재시도    |
| Server      | `server/src/services/curation/`, `server/src/services/posts/`, `server/src/services/x402/` | 게시·구매·스테이크 승인·토큰별 claim API                 |
| DB          | `server/src/db/prisma/migrations/20261103120000_multi_asset_curation_v3/migration.sql`     | uint256 금액, 자산별 보상 원장, 버전·checkout 스냅샷     |
| 재원 DB     | `server/src/db/prisma/migrations/20261104090000_curation_reserve_policy/migration.sql`     | 대기 재원·진행 중 배분·남은 활성 시간·누적 배분 snapshot |
| Worker      | `worker/src/modules/blockchain/{config,services}/`                                         | V2/V3 독립 cursor, 여러 Router 이벤트, 토큰별 잔액 대사  |
| Web         | `web-app/app/routes/pages/post/post.tsx` 및 curation/payment 훅·컴포넌트                   | 토큰 선택, 고정 토큰 확인, 원금 종료, 토큰별 보상 청구   |

서버가 마이그레이션의 실행 주체다. Worker/Web의 Prisma 모델은 같은 스키마를 반영한 미러이며 별도로 같은 migration을 실행하지 않는다. DB 금액은 `NUMERIC(78,0)`, API 원자 단위는 정수 문자열이다. JS `Number` 또는 자산 간 합계로 변환하지 않는다.

## 3. 배포 전 입력값 확정

운영자가 다음을 확정하고 주소·체인·금액을 배포 기록에 남긴다.

1. GIWA의 실제 tUSDC/BOUT **프록시 토큰 주소**, decimals, EIP-712 name/version. 현재 소스 기본값은 tUSDC `USD Coin`/`2`/6, BOUT `BOUT`/`1`/18이다. 배포본의 `DOMAIN_SEPARATOR()`와 반드시 대조한다. BOUT에 `version()` getter가 있다고 가정하지 않는다.
2. `CURATION_SIGNER_ADDRESS` 및 Server의 `GIWA_CURATION_SIGNER_PRIVATE_KEY`, `TREASURY_ADDRESS`, 가스를 보유한 `FACILITATOR_ADDRESS` 및 Facilitator 키. 서로 역할을 혼동하지 않는다.
3. Vault/Router 최종 소유자와 `withdrawalCooldown`(1시간~30일), 스테이크 자산별 최소·최대 원금. 한도는 원자 단위이며 최대 원금은 uint128 이하다. BOUT 가격을 USD로 자동 환산하는 로직은 없다.
4. 결제 자산별 표시 가격, 최소 결제액, 최대 gas, gas price, UTC 일일 gas 예산. 아래 수치는 형식 설명을 위한 예시이며 실제 부하·수익성 측정 후 확정한다.

공통 설정 예시(주소 자리표시자를 실제 값으로 치환하고 JSON은 환경변수에 한 줄로 저장):

```json
[
  {
    "symbol": "tUSDC",
    "address": "<TUSDC_TOKEN>",
    "decimals": 6,
    "eip712Name": "USD Coin",
    "eip712Version": "2",
    "routerAddress": null,
    "routerVersion": 2,
    "enabled": true,
    "minPaymentAtomic": "10000",
    "maxGas": "750000",
    "maxFeePerGasWei": "10000000000",
    "dailyGasBudgetWei": "10000000000000000"
  },
  {
    "symbol": "BOUT",
    "address": "<BOUT_TOKEN>",
    "decimals": 18,
    "eip712Name": "BOUT",
    "eip712Version": "1",
    "routerAddress": null,
    "routerVersion": 2,
    "enabled": true,
    "minPaymentAtomic": "1000000000000000000",
    "maxGas": "750000",
    "maxFeePerGasWei": "10000000000",
    "dailyGasBudgetWei": "10000000000000000"
  }
]
```

예시 `maxGas=750000`은 결제 정산용이다. 로컬 정책 2 첫 활성 USDC 결제가 약 50만 gas이고 Facilitator는 추정치에 20% 여유를 더하므로, 이전 600,000 상한은 경계에 가깝다. 실제 체인에서 측정 후 확정한다. 큐레이터의 stake/exit는 별도 트랜잭션이며, 보상 자산 8개의 시간 배분을 갱신하는 exit는 이 정산용 상한보다 많은 gas를 사용할 수 있다.

위 배열은 `GIWA_PAYMENT_ASSETS_JSON`이다. **배포 입력에서만** `routerAddress:null`을 허용한다. 실행 후 출력된 실제 Router 프록시 주소로 반드시 교체한다.

```json
[
  {
    "symbol": "tUSDC",
    "address": "<TUSDC_TOKEN>",
    "decimals": 6,
    "permit": true,
    "eip712Name": "USD Coin",
    "eip712Version": "2",
    "enabled": true
  },
  {
    "symbol": "BOUT",
    "address": "<BOUT_TOKEN>",
    "decimals": 18,
    "permit": true,
    "eip712Name": "BOUT",
    "eip712Version": "1",
    "enabled": true
  }
]
```

위 배열은 `GIWA_STAKE_ASSETS_JSON`이다. `permit:false` 자산은 approve 후 stake 경로를 사용한다. 배포 전용 `V3_STAKE_BOUNDS_JSON`은 다음 형식이며 임의의 정책 기본값을 코드에 넣지 않았다.

```json
[
  {
    "address": "<TUSDC_TOKEN>",
    "minStakeAtomic": "<정수 문자열>",
    "maxStakePerPositionAtomic": "<정수 문자열>"
  },
  {
    "address": "<BOUT_TOKEN>",
    "minStakeAtomic": "<정수 문자열>",
    "maxStakePerPositionAtomic": "<정수 문자열>"
  }
]
```

| 설정                                                                              | 적용 대상                               |
| --------------------------------------------------------------------------------- | --------------------------------------- |
| `GIWA_CURATION_V3_VAULT_ADDRESS`                                                  | Server, Worker, Facilitator             |
| `GIWA_PAYMENT_ASSETS_JSON`                                                        | Server, Worker, Facilitator             |
| `GIWA_STAKE_ASSETS_JSON`                                                          | Server, Worker                          |
| `GIWA_CURATION_V3_START_BLOCK`                                                    | Worker (신규 Vault 배포 시작 블록)      |
| `CURATION_V3_NEW_POSTS_ENABLED=false`                                             | Server (전환 완료 후 true)              |
| `GIWA_SEPOLIA_RPC_URL`                                                            | Server/Worker의 GIWA RPC                |
| `GIWA_RPC_URL`, `GIWA_CHAIN_ID=91342`                                             | Facilitator 및 계약 배포                |
| `FACILITATOR_API_KEY`                                                             | Server와 Facilitator에 같은 내부 API 키 |
| 기존 `GIWA_CURATION_VAULT_ADDRESS`, `GIWA_REVENUE_ROUTER_ADDRESS`, `GIWA_TUSDC_*` | Server/Worker에서 그대로 유지           |
| 기존 `CURATION_VAULT_ADDRESS`, `ROUTER_ADDRESS`, `TUSDC_*`                        | Facilitator에서 그대로 유지             |

새 주소로 **기존 환경변수를 덮어쓰지 않는다**. Web App은 서버 응답의 Vault/자산/Router 버전을 사용한다. 비밀 키를 Web 공개 환경변수에 넣지 않는다.

## 4. 사전 검증

아래 명령은 각 저장소에서 실행한다. 패키지 설치는 해당 lockfile을 유지하는 `yarn install --immutable`을 사용한다. 계약 도구가 지원하는 Node LTS 버전을 배포 환경에 고정한다.

```sh
cd /Users/sjjin/Desktop/boutlet-dev/facilitator
yarn test:x402:v3
yarn tsc --noEmit --incremental false
yarn workspace contracts build
yarn workspace contracts typecheck
yarn workspace contracts test

cd /Users/sjjin/Desktop/boutlet-dev/worker
yarn db:generate
yarn test:curation:v3
yarn tsc --noEmit --incremental false

cd /Users/sjjin/Desktop/boutlet-dev/server
yarn db:generate
yarn tsc --noEmit --incremental false
yarn test:paywall-payment
yarn test:curation:v3

cd /Users/sjjin/Desktop/boutlet-dev/web-app
yarn test:curation:v3
yarn build
```

`test:x402:v3`의 Redis 원자성 테스트는 로컬 `redis-server`가 설치되어 있으면 임시 Unix 소켓 서버를 띄워 실행한다. 운영 Redis에 접속하지 않는다. 설치되지 않은 CI에서는 해당 테스트가 skip되므로 배포 검증 환경에 설치한다.

**Server의 기존 `yarn build`에는 `prisma migrate deploy`가 포함되어 있다.** 읽기 전용 검증 목적으로 실행하지 않는다. 빌드와 DB 반영을 분리하려면 `yarn prisma generate`, `yarn tsc --project tsconfig.json`, `yarn tsc-alias -p tsconfig.json`을 실행한다.

최종 테스트 결과와 선행 오류는 문서 하단에 기록한다. 코드 검증 외에 실제 GIWA RPC·지갑·DB가 연결된 스테이징 스모크 테스트가 필요하다.

## 5. 실제 적용 순서

### 5.1 신규 계약만 배포

1. 별도 스테이징 환경에서 먼저 같은 순서를 리허설한다. 기존 운영 Vault/Router에 pause나 upgrade를 보내지 않는다.
2. Facilitator의 안전한 배포 환경에 위 JSON, stake bounds, signer/treasury/facilitator 주소를 설정한다. `GIWA_DEPLOYER_PRIVATE_KEY`는 배포에만 사용한다. `VAULT_OWNER_ADDRESS`, `ROUTER_OWNER_ADDRESS`를 최종 멀티시그로 지정한다. `GIWA_CURATION_V3_VAULT_ADDRESS`는 최초 배포 전 비워둔다. 이전 실행이 볼트만 배포하고 멈췄다면 그 볼트 주소를 넣고 같은 명령을 다시 실행한다. 스크립트는 그 볼트를 검증한 뒤 남은 설정만 이어가고, 이미 같은 값이면 거래를 다시 보내지 않는다. 배포 계정이 같은 토큰·볼트·트레저리로 이미 만든 라우터 프록시가 있으면 그 프록시를 다시 사용한다.
3. `hardhat.config.ts`는 `facilitator/.env`를 로드한다. 명령 실행 환경이 대상 체인의 설정인지 확인한다.

```sh
cd /Users/sjjin/Desktop/boutlet-dev/facilitator
yarn workspace contracts deploy:revenue-v3:giwa
```

스크립트가 Vault V3 하나, 토큰별 Router V2 구현·프록시를 새로 배포하고 스테이크/결제 허용 목록, canonical Router, Facilitator 권한을 설정한다. 출력의 각 txHash, Vault 주소, Router **프록시** 주소, 구현 주소, 시작 블록, 완성된 JSON을 배포 기록에 저장한다. 중간에 멈췄으면 출력된 볼트 주소를 `GIWA_CURATION_V3_VAULT_ADDRESS`에 저장한 뒤 같은 명령을 다시 실행한다. 주소가 비어 있는 상태에서 다시 실행하면 새 볼트가 배포된다.

4. 소유권 이전이 요청된 경우 각 최종 소유자가 `acceptOwnership()`을 실행한다. Vault와 각 Router의 `owner/pendingOwner`를 확인한다. 배포 계정에 최종 운영 권한을 남기지 않는 구성을 권장한다.
5. 출력된 주소·JSON과 bounds를 설정하고 읽기 전용 검사를 실행한다.

```sh
yarn workspace contracts check:revenue-v3:giwa
```

버전, **REVENUE_POLICY=2(양쪽), RESERVE_RELEASE_DURATION=604800(Vault)**, 토큰, Vault 연결, signer, treasury, Facilitator 권한, 도메인과 decimals, 허용 목록·한도가 일치해야 한다. 탐색기 소스 검증과 프록시 구현 주소 기록도 완료한다. 실제 BOUT 배포본이 EIP-3009 경로를 지원하고 전송이 pause되어 있지 않은지 스모크 결제로 확인한다. 정책 getter가 없는 이전 V3 후보는 새 서비스에 연결하지 않는다.

### 5.2 DB와 애플리케이션 반영

1. DB 백업 및 복구 리허설, 큰 테이블의 `ALTER COLUMN TYPE` 잠금 시간을 스테이징에서 확인한다. 기존 int8 Prisma Client와 새 Decimal Client를 동시에 쓰지 않도록 짧은 점검 시간을 잡는다. 이미 다중 토큰 migration을 적용했다면 기존 migration을 수정하거나 다시 적용하지 않고 새 `20261104090000_curation_reserve_policy` 추가 migration만 적용한다. 처음 적용하는 DB는 두 migration을 순서대로 적용한다.
2. 신규 게시·결제·스테이크 승인 요청을 중지하고 이미 제출된 정산을 확인한다. Server/Worker 및 같은 DB를 쓰는 Web 서버 프로세스를 중지한다. 온체인 기존 계약은 계속 존재하며 일괄 pause하지 않는다.
3. **Server에서 한 번만** migration을 적용한다. 이 명령은 실제 DB를 변경한다.

```sh
cd /Users/sjjin/Desktop/boutlet-dev/server
yarn prisma migrate status
yarn db:deploy
yarn db:generate
```

4. Worker/Web도 새 Prisma Client를 생성하고 새 코드로 빌드한다. Server/Worker에 동일한 자산 manifest를 설정한다. Server는 `CURATION_V3_NEW_POSTS_ENABLED=false`를 유지한다.
5. Facilitator 새 코드를 배포하고 V3 설정과 내부 API 키를 적용한다. `/facilitator/supported`의 V3 자산/Router, 최소 결제액, `revenuePolicy:2`, `reserveReleaseDurationSeconds:604800`을 확인한다. `/verify`의 asset/domain/deployment mismatch가 없는지 확인한다. 첫 무스테이크 결제도 Vault 저장 작업이 추가되므로 실제 gas를 측정해 manifest `maxGas`와 일일 예산을 조정한다. 가스 지갑을 충분히 충전한다. Redis의 broadcast hash·가스 예산 키가 재시작/eviction으로 사라지지 않도록 영속성과 백업 정책을 확인한다.
6. Worker를 시작한다. V2와 V3가 서로 다른 `onchainIndexerCursor` stream으로 진행해야 한다. `curation-v2-router-v1`, `curation-v3-router-v2`를 확인하고 신규 시작 블록부터 인덱싱되는지 확인한다. `CURATION_INDEXER=true` 및 GIWA 블록 구독도 켜져 있어야 한다.
7. Server를 시작하고 기존 V2 게시물의 조회·결제·claim·출금 회귀 테스트를 수행한다. Web App을 배포해 V2와 V3 양쪽 ABI를 읽을 수 있게 한다.
8. 스테이징 스모크를 완료한 뒤 Server의 `CURATION_V3_NEW_POSTS_ENABLED=true`를 마지막으로 적용한다. 그 이후 새 게시물만 V3 풀과 새 Router 옵션을 저장한다. 기존 게시물의 주소·버전 스냅샷은 그대로 둔다.

### 5.3 필수 스모크 시나리오

새 테스트 게시물과 소액으로 다음을 확인한다. 수치 검증은 explorer receipt와 Worker DB를 함께 사용한다.

| 스테이크 | 결제             | 기대 결과                                                   |
| -------- | ---------------- | ----------------------------------------------------------- |
| 없음     | tUSDC, BOUT 각각 | 90/7/3, Vault 재원 적립·checkout 소비, 스테이크 토큰 미고정 |
| BOUT     | tUSDC            | BOUT 지분 기준으로 tUSDC 7% 적립·claim                      |
| BOUT     | BOUT             | BOUT 원금/보상 원장 분리, 90/7/3                            |
| tUSDC    | BOUT             | tUSDC 지분 기준으로 BOUT 7% 적립·claim                      |
| tUSDC    | tUSDC            | 기존과 같은 비율, 새 V3 원장 사용                           |

추가 확인:

- 첫 stake 전 서로 다른 결제 토큰의 재원이 각각 적립되고 개인 claim 가능액은 0인지 확인한다. 비로그인 화면에서 재원 총액·7일 배분 정책이 보이고 첫 stake 토큰 선택은 열려 있어야 한다.
- 첫 stake 직후 누적 재원 전액 claim이 불가능하고, 활성 하루 후 예시 70 USDC의 약 10 USDC가 배분되는지 확인한다. 최초 토큰 선택·min/max bounds·sequence는 결제 전에 stake한 경우와 동일해야 한다.
- 중간 참여자는 가입 전 배분을 받지 않는다. 마지막 활성 포지션이 exit 요청하면 남은 배분 시간이 정지하고, 중단 중 결제의 7%는 대기 재원에 추가되어야 한다. 재참여 시 기존 기간을 이어가고 완료 뒤 다음 대기 재원의 7일 배분을 시작한다.
- 활성 지분이 있는 동안 새 결제의 7%는 현재 지분에 배분되며 기존 누적 재원의 종료 시점을 연장하지 않는다. 이미 배분된 미청구 보상은 exit·재참여 후에도 남아 있어야 한다.
- 시간만 지나도 온체인 preview/개인 청구 가능액이 갱신되고, 뒤늦게 발생한 `RevenueAllocated` 이벤트가 총입금이나 배분액을 중복 증가시키지 않는지 확인한다.
- 첫 stake를 다른 토큰으로 동시에 제출했을 때 한 토큰만 고정되고 다른 요청은 실패한다. UI를 갱신하면 고정 토큰이 표시된다.
- 같은 checkout의 tUSDC/BOUT 서명을 동시에 제출해도 한 정산만 성공한다. 한 번 성공한 요청 재시도는 같은 tx를 반환하고 재결제하지 않는다.
- 100 BOUT 이상을 결제·저장·조회했을 때 `100000000000000000000` 같은 정수 문자열이 유지되고 과학적 표기나 반올림이 없어야 한다.
- exit 요청 이후 새 매출 보상에서 제외되고, 대기 후 원금만 돌아온다. exit 후에도 기존 각 토큰의 reward claim이 성공한다.
- 결제 토큰 비활성화 후 새 결제는 거절되지만 과거 claim은 가능하다. 스테이크 토큰 비활성화 후 신규 stake는 거절되지만 원금 출금은 가능하다.
- BOUT 자체 전송 pause는 BOUT 지급을 실패시킬 수 있다. 다른 보상 토큰의 claim과 다른 토큰 원금 출금이 함께 막히지 않는지 확인한다.
- Worker 재실행 시 보상 합계가 증가하지 않는다. 테스트 체인에서 재조직 후 원장이 canonical 이벤트에서 재구축되는지 확인한다.

로컬 시뮬레이션의 시간 이동은 계약 테스트에서만 사용한다. 실제 GIWA의 `block.timestamp`를 임의로 앞당기거나 운영 계약의 7일 상수를 바꿔 스모크를 단축하지 않는다. 실체인에서는 즉시 정산/재원 적립/첫 stake를 먼저 확인하고, 하루·7일 경과 검증을 별도 릴리스 관찰 기록으로 남긴다.

## 6. 추가 토큰·비활성화 운영

### 결제 토큰 추가

1. 토큰 코드, 전송 특성, EIP-3009 서명 도메인을 검증하고 소액 통합 테스트를 추가한다. 최대 8개 수명 제한을 확인한다. 스테이크 허용 목록에 넣을 필요는 없다.
2. 같은 V3 Vault를 immutable 인자로 갖는 새 토큰의 `RevenueRouterV2` 구현과 `RevenueRouterProxy`를 배포한다. `initialize(treasury, owner)` 및 `setFacilitator`를 설정한다. **새 Vault를 다시 배포하지 않는다.** 최초 전체 배포 스크립트는 이 추가 작업에 재사용하지 않는다.
3. 운영 소유자가 `setPaymentAsset(token,true)`, `setRouter(newRouter,true)`를 실행한다. 새 토큰의 실제 정산을 공개하기 전에 모든 서비스에 Router와 토큰 manifest를 반영한다. 활성 설정 불일치 기간에는 요청이 실패하도록 검증된다.
4. Server에서 새 자산 가격을 명시적으로 추가한다. 기존 구매의 옵션·금액·Router 스냅샷은 변경하지 않는다. V2 게시물에는 V3 옵션을 덧붙이지 않는다. V3 게시물의 옵션 revision은 신규 구매에만 적용한다.
5. 구성 검증, 인덱싱, 가스 예산, 90/7/3 소액 결제를 확인한다.

### 스테이크 토큰 추가 또는 한도 변경

`setStakeAsset(token,true,min,max)`와 `GIWA_STAKE_ASSETS_JSON`을 반영한다. 첫 stake 전인 게시물에서만 새 자산을 선택할 수 있다. 기존 게시물의 고정 토큰과 `postStakeBounds`는 바뀌지 않는다. min/max 조정은 앞으로 처음 stake되는 게시물에 적용된다. 토큰 단위 최소 원금은 해당 게시물의 모든 결제 토큰 보상을 받을 수 있다는 경제 조건을 고려해 결정한다.

### 비활성화와 manifest 보존

신규 트래픽을 먼저 숨기거나 끊은 뒤 onchain 설정을 변경한다. 결제 토큰 중단은 `setPaymentAsset(token,false)` 및 `setRouter(router,false)`를 사용하고 환경설정 `enabled:false`도 맞춘다. 스테이크 중단은 기존 min/max를 유지한 `setStakeAsset(token,false,min,max)`를 사용한다.

과거 자산 행을 JSON에서 삭제하지 않는다. disabled 토큰·Router도 과거 로그 재처리와 claim 메타데이터에 필요하다. 현재 애플리케이션 manifest는 토큰당 Router 하나를 가정한다. 같은 토큰 Router를 다른 주소로 교체하려면 과거 Router manifest와 옵션 버전의 별도 마이그레이션을 설계해야 한다. 단순 주소 치환으로 처리하지 않는다.

## 7. 장애 대응과 롤백

- `CURATION_V3_NEW_POSTS_ENABLED=false`는 새 게시물 생성 전환만 되돌린다. 이미 생성된 V3 게시물을 V2로 바꾸지 않는다. 기존 V3 claim/exit 서비스를 계속 제공한다.
- V3 결제 중단은 해당 자산 설정과 Router pause/권한으로 범위를 제한한다. V3 stake 중단은 Vault pause 또는 stake allowlist로 제어한다. Vault pause 상태에서도 claim/requestExit/finalizeExit는 열려 있고 emergencyExit를 사용할 수 있다. 토큰 자체 pause로 토큰 전송이 막힌 경우까지 우회하지는 못한다.
- `settlement_pending`과 txHash를 받으면 새 구매로 다시 결제하지 않고 동일 요청을 재조회한다. Facilitator는 broadcast hash를 Redis에 보존하고 그 receipt를 확인한다. dropped/replaced 트랜잭션은 해당 EOA nonce와 교체 receipt를 운영자가 확인한 후 복구한다. 복구 키를 검증 없이 삭제하지 않는다.
- Redis 가스 예산은 추정 gas × gas price를 UTC 일별로 원자적으로 예약하고 실패/미확정 건도 보수적으로 포함한다. OP 계열의 별도 L1 데이터 수수료 등 실제 총비용을 정확히 나타내는 회계 장부는 아니다. 실제 ETH 사용량도 감시하고 여유 예산을 둔다.
- Facilitator의 EOA nonce manager는 프로세스 내부다. 동일 키를 여러 독립 제출 프로세스에서 동시에 사용하지 않는다. 수평 확장하려면 키 분리 또는 공유 nonce 할당을 추가한다.
- DB의 NUMERIC 금액을 int8로 되돌리는 롤백은 하지 않는다. 이미 int8 범위를 넘는 BOUT 값이 존재할 수 있다. 롤백도 새 Decimal 스키마를 읽는 버전을 사용한다.
- 정책 2 게시물은 97/3 구정책 계약으로 되돌리지 않는다. 서비스 장애 시 신규 트래픽을 중단하고 해당 Vault의 claim/exit를 유지한다. 추가 재원 컬럼도 삭제하지 않는다. 기존 재원을 creator/treasury로 반환하는 방식의 롤백은 제공하지 않는다.
- Worker cursor/원장 직접 삭제는 정상적인 복구 절차가 아니다. 소스 이벤트와 canonical 여부를 확인하고 기존 재조직 재구축 경로를 사용한다. Worker 오류가 나더라도 블록/tx를 확인한 후 재시도하며 임의로 reward 합계를 수정하지 않는다.

## 8. 이전 다중 토큰 구현 검증 기록 (정책 2 변경 전)

2026-11-03 로컬 검증 결과다. 아래 가스 수치는 정책 2 변경 전 기록이며 신규 가스 상한 산정에는 사용하지 않는다. 이번 변경의 결과는 9절에 기록한다.

| 대상                        | 결과                                                                                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts 전체 `yarn test`  | 230 통과: Solidity 156, Node 74                                                                                                                                                   |
| Contracts compile/typecheck | 통과                                                                                                                                                                              |
| 실제 토큰 통합              | Circle FiatTokenV2_2+프록시 및 BOUTToken+프록시를 로컬 chainId 91342의 L1 EVM 시뮬레이션에 배포. 스테이크 2종 × 결제 2종 네 조합을 실제 Facilitator 코어로 verify/settle하여 통과 |
| 8개 보상 자산 checkpoint    | 두 번째 stake 313,889 gas, requestExit 220,364 gas. 테스트 환경 측정값이며 체인 수수료 견적과 구분                                                                                |
| Facilitator                 | V3 서명·정산·재시도·정책 및 실제 Redis 예산 테스트 8 통과, 타입 검사·프로덕션 빌드 통과                                                                                           |
| Worker                      | ABI·큰 금액·토큰별 보상·중복 처리/재구축·checkout 바인딩 테스트 6 통과, 타입 검사·프로덕션 빌드 통과                                                                              |
| DB migration                | 실제 migration SQL을 메모리 PGlite에 적용하는 테스트 통과. 기존 int8 최댓값 보존, uint256 최댓값·100 BOUT 저장, 20개 NUMERIC 컬럼, 옵션 revision·보상 unique/FK 검증              |

Server는 V3 회귀 테스트 39개와 기존 결제 테스트 38개를 통과했다(두 묶음의 일부 테스트는 중복된다). Prisma validate/generate와 전체 TypeScript 검사, 변경 파일 lint를 통과했다. 프로덕션 컴파일은 `tsc`와 `tsc-alias`로 실행했고, DB를 변경하는 `yarn build`는 실행하지 않았다.

Web App은 `yarn test:curation:v3`에서 결제 57개와 관리자·편집·DTO·큐레이션 71개를 통과했다. 최종 `yarn build`는 문서 검사, Prisma 생성, Vite client/SSR 빌드를 포함해 성공했다. 전체 TypeScript 검사에는 **기존 HEAD에도 동일하게 존재하는 오류 33개**가 남아 있다. 격리된 `git archive HEAD`와 비교했으며 차이는 체크아웃 절대 경로뿐이고 이번 변경 파일의 추가 오류는 없다. 대표 선행 오류는 누락된 `collection-activity`/sidebar 모듈 및 `Network.GIWA` 매핑이다. 엄격한 전체 typecheck를 배포 게이트로 쓰는 환경에서는 이 선행 오류도 별도로 해결해야 한다.

PGlite WASM 초기화가 다중 파일 Node 테스트 실행기에서 간헐적으로 시간 초과되는 현상이 있어, `test:curation:v3`는 migration 테스트를 별도 프로세스에서 먼저 실행한 후 나머지 38개 테스트를 실행한다. DB 테스트만 재실행하려면:

```sh
cd /Users/sjjin/Desktop/boutlet-dev/server
yarn test:curation:v3:migration
```

실제 네트워크 배포와 운영 DB migration 결과는 별도의 릴리스 기록으로 남긴다. 실제 GIWA에서의 receipt gas와 OP 데이터 수수료는 배포 스모크 단계에서 별도로 측정한다.

## 9. 고정 정산·7일 재원 정책 검증 기록

2026-11-04 로컬 검증. 아래는 정책 2를 반영한 현재 코드의 결과다.

| 대상                       | 결과                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contracts 전체             | **238 통과**: Solidity 164, Node 74. production compile·TypeScript 통과                                                                                            |
| V3 계약 집중 검증          | 21 통과. 신규 reserve fuzz는 256회 입력 실행. 무스테이크 적립, 첫 토큰 고정, 시간 배분, 중간 참여, 정지·재개, 다음 대기 배분, 잦은 checkpoint, 원금·보상 보존 검증 |
| 실제 토큰·Facilitator 통합 | Circle tUSDC/BOUT 프록시의 스테이크 2종 × 결제 2종 및 사전 결제 후 첫 BOUT stake·7일 배분 통과. 로컬 chainId 91342 L1 EVM 시뮬레이션                               |
| Facilitator                | **10 통과**, 빌드·변경 파일 ESLint 통과. 고정 비율 receipt, 정책 불일치 거절, 복구·중복 방지, 임시 Redis 예산 검증                                                 |
| Server                     | **43 통과**: 격리 PGlite migration 1 + API/정산 회귀 42. 기존 결제 38 통과(일부 중복). Prisma 생성, 전체 tsc, tsc-alias 및 변경 파일 ESLint 통과                   |
| Worker                     | **9 통과**, 빌드·변경 파일 ESLint 통과. 첫 결제 상태, 토큰별 절대 snapshot, lazy preview 이후 이벤트 중복 계상 방지, reorg 재구축 검증                             |
| Web App                    | **129 통과**: 결제 57 + 큐레이션/관리자 72. 공개 재원·조회 출처·정책 검증·개인 지분/claim 분리 검증                                                                |
| DB migration               | 기존 V3 migration을 수정하지 않고 새 SQL 추가. 기존 funded/claimed 보존, 신규 4개 컬럼의 0 기본값, uint256 정밀도·23개 NUMERIC(78,0) 컬럼 검증                     |
| Prisma 정합성              | Server·Worker·Web의 관련 7개 모델에 대해 생성된 Prisma DMMF 구조가 일치함을 확인. 파일의 공백·속성 순서 차이는 유지                                                |

Web의 최종 `yarn build`도 문서 검사·Prisma 생성·client/SSR 빌드를 포함해 통과했다. 전체 TypeScript 검사는 **33개 오류(31개 고유 오류)**가 남아 있으며, 모두 격리한 HEAD 기준선에서도 재현되는 기존 경로의 오류다. 이번 변경 파일의 신규 오류는 없다. 현재 생성된 Prisma Client를 사용한 HEAD 비교에는 39개 오류가 있었고, 현재 오류 집합은 그 부분집합이다. 엄격한 전체 typecheck를 배포 게이트로 사용하는 경우 선행 오류를 별도로 해결해야 한다.

계약 시간 배분과 Worker↔Server 원장 연결을 독립적으로 읽기 검토했으며 차단 결함은 발견하지 못했다. 이는 실제 배포 환경의 별도 보안 검토·스모크 실행을 대체하지 않는다.

정책 2 로컬 gas 측정:

| 정산 상태           |   tUSDC |    BOUT |
| ------------------- | ------: | ------: |
| 첫 활성 지분 결제   | 499,937 | 484,535 |
| 다음 활성 지분 결제 | 428,769 | 413,347 |
| 첫 스테이크 전 결제 | 425,278 | 389,376 |

8개 보상 자산 모두 시간 배분이 존재하는 조건에서 두 번째 stake는 574,737 gas, 하루 뒤 `requestExit`는 767,307 gas였다(테스트 helper 비용 포함). 실제 GIWA OP 수수료·최종성 측정값이 아니며, 운영 가스 예산은 실제 배포 스모크에서 확인한다.

전체 테스트는 로컬 계약·메모리 DB·임시 Redis를 사용했다. 실체인 배포, 운영 환경변수 변경, 운영 DB migration은 수행하지 않았다. 코드와 문서를 검토한 뒤 5절 순서로 적용한다.
