# BOUT 로컬 검증·GIWA Sepolia 배포 준비

이 저장소는 자유 전송 가능한 BOUT ERC-20과 보상 지급 Gateway를 준비한다. Server 코드는 수정하지 않으며, 아래 GIWA 명령은 운영자가 별도로 실행할 절차다. 이 구현 작업에서는 실제 GIWA 배포를 수행하지 않는다.

## 구성과 사전 조건

- BOUT: 이름/심볼 `BOUT`, decimals `18`, 초기 공급량 `0`, 공개 `burn`·`burnFrom` 및 ERC-5805/6372 snapshot 투표 지원. Permit/EIP-3009/서명 위임 도메인은 `BOUT` / `1` / chainId / 토큰 프록시다.
- Claim: 도메인 `BoutletRewardClaim` / `1` / chainId / Gateway 프록시. Gateway는 초기 정지 상태다.
- 두 구현체는 UUPS/ERC-1967이며 프록시 생성자에서 원자적으로 초기화한다. 토큰의 Gateway 연결은 1회만 가능하다.
- Node.js 22 LTS, 프로젝트의 Yarn 4, `yarn install --immutable`을 사용한다. OZ contracts/upgradeable `5.6.1`, upgrades-core `1.47.0`을 고정했다.
- 금액·발행 한도는 atomic 정수 문자열이다. 예: 1 BOUT=`1000000000000000000`. 토큰 경제의 총 발행량을 코드의 임의 기본값으로 정하지 않았다.
- 첫 배포 구현부터 소각·의결권 이력을 포함한다. 신규 production V2를 따로 배포하는 절차가 아니다. checkpoint가 없는 기존 BOUT에서의 단순 업그레이드는 지원하지 않으며 과거 공급량·위임 이력을 소급 생성하지 않는다. 발행 ceiling은 `MAX_VOTING_SUPPLY=2^208-1` atomic 이하이며 소각 후에도 `totalMinted`는 유지한다. `totalSupply <= totalMinted`가 정상이다.
- `bout.env.example`의 공개 설정 이름을 확인하고 Facilitator 루트 `.env` 또는 환경/Hardhat keystore에 입력한다. 실제 키와 서명 파일은 커밋하지 않는다.

## 빌드와 자동 검증

Facilitator 루트에서:

```sh
yarn contracts:build
yarn workspace contracts typecheck
yarn contracts:test
yarn contracts:bout:validate-upgrades
```

일반 테스트는 Solidity 단위/fuzz 테스트와 viem 통합 테스트를 포함한다. TypeScript 통합 테스트는 Solidity와 별도로 EIP-712 digest를 계산해 비교한다. 과거 `Counter` 샘플 테스트는 실제 BOUT 통합 테스트로 교체했다.

Hardhat 3.9.1의 OP Solidity 테스트 러너에서 `Invalid hardfork name isthmus`가 발생하는 실행 환경이 있어 Solidity·viem 자동 테스트는 `--network hardhatMainnet`의 로컬 EVM 시뮬레이션으로 검증한다. OP 경로는 별도의 `hardhatOp` 로컬 노드에서 준비 스크립트의 배포·동일 manifest 재실행·예산 설정·Claim·중복 제출·소유권 인수·읽기 전용 업그레이드 제안 흐름을 검증한다. 테스트 개수는 고정하지 않으며 검토한 커밋의 실제 runner 결과를 release 증거에 보관한다. GIWA Sepolia의 실제 배포·Explorer 검증은 후속 운영 절차다.

배포용 빌드는 production profile(solc 0.8.28, optimizer runs 200, Cancun)이다. 새 Solidity 코드는 기존 0.6.12 Circle 계약의 컴파일 설정을 바꾸지 않는다. production/default 모두 storageLayout을 출력한다. 업그레이드 검증 스크립트는 Hardhat 3의 정확한 현재 artifact와 일치하는 build-info만 골라 검증하므로 오래된 compiler job에 의존하지 않는다.

첫 배포 전, **실제 배포할 production artifact**의 불변 reference를 보존한다. 아래 디렉터리는 존재하지 않아야 하며 자동으로 덮어쓰지 않는다.

```sh
cd packages/contracts
BOUT_REFERENCE_BUILD_INFO_DIR=releases/bout-v1/build-info yarn bout:validate-upgrades
```

이 archive에는 compiler input/output, storage layout, artifact identity, checksum inventory와 `bout-reference.lock`이 담긴다. 검토된 배포 manifest 및 소스 커밋과 함께 보관한다. archive를 수정해 이후 업그레이드를 통과시키지 않는다. 소각·투표 추가 전 등 현재 Token/Gateway artifact와 다른 archive가 이미 있다면 덮어쓰거나 삭제하지 않고 새 디렉터리(예: `releases/bout-v1-reviewed/build-info`)에 이번 production artifact를 archive한 뒤 그 경로를 지정한다. GIWA 배포는 archive와 현재 Token/Gateway artifact identity가 다르면 거절하므로 과거 archive를 그대로 재사용하지 않는다. **GIWA 배포에는 검증된 기존 archive를 지정하는 `BOUT_REFERENCE_BUILD_INFO_DIR`가 필수**다. 로컬 테스트에서는 선택 사항이다. archive 생성과 배포는 별도 명령이며 배포 스크립트가 reference를 자동으로 만들거나 현재 소스를 기준으로 재생성하지 않는다.

## 로컬 절차

전용 로컬 노드를 실행한다. `node:local`은 `--network hardhatOp`로 OP 시뮬레이션 노드를 시작한다. 기존 개발 체인과 충돌하지 않도록 필요하면 포트와 `BOUT_LOCAL_RPC_URL`을 함께 바꾼다.

```sh
yarn contracts:node:local
```

다른 터미널에서 `BOUT_ADMIN_ADDRESS`, `BOUT_GUARDIAN_ADDRESS`, `BOUT_CLAIM_SIGNER_ADDRESS`, `BOUT_ISSUANCE_LIMIT_ATOMIC`을 설정한 뒤:

```sh
yarn contracts:deploy:bout:local
yarn contracts:bout:check:local
```

localhost는 로컬 노드의 unlocked account를 사용한다. 테스트 admin을 deployer와 같게 하면 소유권 수락 단계가 생략된다. admin이 다른 경우 아래의 실제 2단계 수락을 테스트한다. 로컬 노드 재시작으로 상태가 사라지면 기존 manifest를 재사용해 새 배포로 오인하지 않는다. 테스트 기록을 보존하고 새로운 명시적 manifest 경로를 선택한다.

## GIWA Sepolia 절차

공식 네트워크: chain ID `91342`, OP Stack, 가스 ETH, RPC `https://sepolia-rpc.giwa.io`, Explorer `https://sepolia-explorer.giwa.io`. 공개 RPC에는 rate limit이 있으므로 반복적인 인덱싱에는 적절한 전용 RPC를 사용한다. [GIWA 연결 정보](https://docs.giwa.io/giwa-chain/en/get-started/connect-to-giwa)

설정:

```text
GIWA_RPC_URL=https://sepolia-rpc.giwa.io
GIWA_CHAIN_ID=91342
GIWA_CHAIN_TYPE=op
BOUT_ADMIN_ADDRESS=<최종 governance/multisig>
BOUT_GUARDIAN_ADDRESS=<비상 정지·무효화 주소>
BOUT_CLAIM_SIGNER_ADDRESS=<서명 전용 공개 주소>
BOUT_ISSUANCE_LIMIT_ATOMIC=<승인된 누적 발행 상한>
BOUT_REFERENCE_BUILD_INFO_DIR=<검토·검증한 기존 production reference archive>
```

`GIWA_DEPLOYER_PRIVATE_KEY`는 환경 또는 Hardhat keystore로 제공한다. GIWA에서는 **deployer·최종 admin·guardian·Claim signer 네 주소가 모두 서로 달라야 하며** 중복이면 배포 전에 거절한다. 최종 admin은 멀티시그 운영을 권장하지만 주소에 code가 있다는 사실만으로 멀티시그 안전성을 증명하지 않으며 스크립트가 멀티시그 구현을 인증하지도 않는다. BOUT 스크립트는 key를 출력하거나 manifest에 저장하지 않는다. relayer는 보상 자격 서명권이나 직접 mint권을 가지지 않는다.

운영자가 실행할 명령:

```sh
yarn contracts:deploy:bout:giwa
```

배포 순서:

1. 실제 RPC chain ID, 네 운영 역할의 분리, 필수 발행 한도, production artifact와 기존 reference archive의 checksum·identity 일치를 확인한다. 새 배포 단계에서는 가스 잔액도 검사한다.
2. 토큰 구현체, 초기화된 토큰 프록시, Gateway 구현체, 정지 상태의 초기화된 Gateway 프록시를 배포한다.
3. 토큰을 영구 Gateway 프록시에 연결한다. 후보 Gateway가 자신을 해당 토큰과 연결했다고 응답하는지도 검사한다.
4. 구현체 슬롯, 런타임 코드, 토큰 metadata, 초기 누적 발행량, cap, guardian/signer, Gateway 정지 상태를 검사한다.
5. 두 프록시의 소유권 이전을 최종 admin에게 요청한다.

최종 admin이 deployer와 다르면 결과는 `AWAITING_ADMIN_ACCEPTANCE`다. **토큰과 Gateway 양쪽에서 `acceptOwnership()`을 실행해야 한다.** 이전 요청만으로 권한 이전 완료라고 처리하지 않는다. 수락 후 배포 스크립트를 재실행하거나 check로 실제 소유자를 확인한다. manifest가 인수 대기를 기록한 단계에서 현재 owner가 배포자이고 pending owner가 지정 admin인 정상 상태라면 check는 대기를 보고하고 정상 종료한다. 관찰·기록한 인수 완료 후 owner가 배포자로 되돌아가면 정상 대기로 다시 취급하지 않는다. 인수 대기 중 Gateway가 정지 해제되었거나 누적 민팅이 있으면 `claimsActivatedBeforeOwnershipAcceptance` drift로 거절한다.

완료된 bootstrap manifest로 배포 스크립트를 재실행하면 **온체인 조회만 수행**하며 새 거래를 보내거나 초기 공급량 0·초기 pause 상태를 다시 요구하지 않는다. 이 경로에는 가스 잔액이 필요하지 않다. 배포 재실행·check가 정상 인수 완료나 운영 상태를 관찰하면 writer lock 아래 로컬 manifest의 `status`를 갱신한다. 이 관찰 상태 갱신은 config·reference pin을 변경하는 baseline 인수가 아니다. 상태는 다음과 같다.

| 상태                        | 의미                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `AWAITING_ADMIN_ACCEPTANCE` | 정상적인 2단계 소유권 인수 대기. 실제 owner·pending owner를 확인한다.                                                 |
| `READY_PAUSED`              | 양쪽 소유권 수락 완료, 아직 민팅되지 않았고 Gateway가 정지 상태다. 지급 서비스 활성화를 뜻하지 않는다.                |
| `LIVE`                      | 누적 민팅량이 0보다 크거나 현재 Gateway가 정지 해제 상태다. 이미 지급된 후 다시 정지해도 초기 배포로 취급하지 않는다. |

`LIVE`는 체인 지급의 finality나 모든 Server 채무의 정합성을 인증하는 표시가 아니다. 개별 Claim은 별도 이벤트·canonical/finality 검증을 따른다.

```sh
yarn contracts:bout:check:giwa
```

배포자는 setup 동안 임시 owner다. 소유권 이전을 미완료 상태로 방치하지 않는다. 배포 스크립트 자체는 지급 재원 등록이나 Claim unpause를 자동 수행하지 않는다.

## 지급 재원 등록과 활성화

Server 가이드의 canonical ID helper로 domain/funding 키를 계산한다. 실제 TESTNET 보상 재원에 대해 `BOUT_DOMAIN_KEY32`, `BOUT_FUNDING_KEY32`, `BOUT_DISTRIBUTION_CAP_ATOMIC`, `BOUT_FUNDING_CAP_ATOMIC`을 지정한다. GIWA 스크립트에서는 환경이 `TESTNET`이어야 한다.

```sh
yarn contracts:bout:funding:giwa
```

기본 동작은 **멀티시그용 calldata 출력**이다. 실행 가능한 JSON의 `transactions`를 순서대로 검토한다. 실제 Gateway owner가 연결 계정인 로컬/관리 환경에서만 `BOUT_EXECUTE=1`로 직접 실행할 수 있다. `BOUT_UNPAUSE=1`은 양쪽 소유권 인수가 끝난 후 unpause를 포함한다.

- funding cap ≤ distribution cap ≤ token issuance limit을 검사한다.
- 기존 environment/domain 연결을 바꾸지 않고 누적 spent도 초기화하지 않는다.
- on-chain spent보다 큰 한도라도 미지급 COMMITTED 채무를 침해할 수 있으므로, cap 축소는 Server 원장·활성 서명 대사 후 실행한다.
- 이미 배포한 USDC RevenueRouter/CurationVault에 BOUT 주소를 단순 대입하지 않는다. 자유 ERC-20 호환성과 서비스의 자산 지원은 별개다.

Explorer에서 구현체와 프록시 소스를 모두 검증하고, 프록시 구현체 슬롯과 initializer 인자를 확인한다. 프로젝트의 `chainDescriptors`는 GIWA Blockscout API를 포함한다. 사용 중인 hardhat-verify의 Blockscout 설정과 API 지원을 확인해 검증하고, 공개 검증에 실패하면 release 검토 완료로 표시하지 않는다. 컴파일러 버전/optimizer/EVM target과 constructor calldata는 manifest·reference archive로 재현한다.

## 테스트 Claim과 서명된 권한 제출

전용 TESTNET signer와 승인된 소액 예산, **동시 전송이 없는 전용 테스트 수취인**을 사용한다. smoke는 잔액 증분을 검사하므로 활동 중인 지갑으로 실행하지 않는다. `BOUT_SMOKE_REWARD_ID`는 재시도에도 동일하게 유지한다.

```sh
yarn contracts:bout:smoke:local
# 운영자가 GIWA 테스트를 실행할 때:
yarn contracts:bout:smoke:giwa
```

smoke는 `BOUT_TEST_SIGNER_PRIVATE_KEY`, `BOUT_SMOKE_REWARD_ID`, `BOUT_SMOKE_RECIPIENT`, `BOUT_SMOKE_AMOUNT_ATOMIC`과 재원 설정을 요구한다. 테스트 전용 도구이며 Server의 권한 발급·DB commit·outbox를 대체하지 않는다. 이미 소비된 smoke ID는 새 ID로 자동 재발급하지 않는다.

실제 Server가 먼저 영속화한 권한은 다음 JSON 형태로 제출할 수 있다. uint256 필드는 전부 정수 문자열이고 enum은 숫자다.

```json
{
  "chainId": 91342,
  "gateway": "<Gateway proxy>",
  "claim": "<bout-claim.ts stringify(claim)의 객체>",
  "signature": "0x..."
}
```

```sh
BOUT_CLAIM_FILE=/absolute/path/authorization.json yarn contracts:bout:claim:giwa
```

예시의 `claim` 자리는 실제 18필드 객체로 교체한다. CLI는 체인/주소/서명 digest를 검증하고 이미 소비된 ID는 재민팅하지 않는다. 출력 `MINED_NOT_FINAL`은 DB `CONFIRMED`가 아니다. `ClaimPaid`의 전체 tuple/digest, canonical inclusion과 고정 finality 정책을 검증한다. 이 CLI의 stdout만으로 durable Server outbox를 구현했다고 간주하지 않는다.

## 배포 중단·재실행

기본 manifest는 **contracts package를 기준으로 고정된** `deployments/chain-<id>/bout.json`이다. GIWA는 현재 작업 디렉터리와 무관하게 `packages/contracts/deployments/chain-91342/bout.json`을 사용한다. GIWA에서 `BOUT_MANIFEST`를 제공하더라도 resolve한 결과가 이 canonical 파일과 정확히 같아야 하며 다른 경로는 거절한다. localhost는 독립 테스트용 사용자 지정 manifest 경로를 허용한다. 배포자, 공개 설정, artifact hash, 주소/runtime hash, nonce·tx hash·block 포함 이력을 기록한다. 같은 manifest의 동시 writer는 lock으로 거절한다.

archive를 지정한 manifest의 `reference`는 `{ directory, lockHash, targets: { token, gateway }, artifactHashes: { BOUTToken, RewardClaimGateway } }`를 기록한다. `directory`의 archive checksum·target·artifact identity를 배포 당시의 pin과 계속 대조한다. 현재 소스가 빌드된다는 이유만으로 reference를 교체하거나 다른 archive로 자동 baseline을 바꾸지 않는다. GIWA에는 이 pin이 필수다.

- 동일 설정/배포자/빌드로 재실행하면 완료된 배포의 코드와 기록을 확인해 이어간다.
- broadcast **전에 nonce intent를 기록**한다. broadcast 직후 hash 저장 전에 프로세스가 죽으면 다음 실행은 재전송하지 않고 멈춘다.
- 이 경우 manifest의 deployer+nonce로 원본/대체/cancellation 트랜잭션을 조사하고, calldata·receipt·예상 CREATE 주소·코드를 검증한 후에만 저널을 수동 복구한다.
- reverted/replaced tx도 자동 성공이나 자동 새 프록시 배포로 처리하지 않는다. lock이 남으면 해당 프로세스가 종료됐는지 확인한 뒤 lock만 제거한다.
- 준비 스크립트 실행 동안 같은 배포 계정의 다른 트랜잭션을 병행하지 않는다.
- 다른 artifact/config가 발견되면 새 배포를 만들지 않고 실패한다. 기존 지급 소비 기록을 새 manifest나 새 프록시로 초기화하는 운영은 금지한다.
- 정상 인수 대기를 제외한 signer·양쪽 guardian·issuanceLimit·owner·pending owner 변경은 구체적인 필드명과 함께 drift로 거절한다. 인수 완료를 관찰해 저장한 `READY_PAUSED / LIVE`에서 이전 배포자 소유로 돌아간 상태도 owner drift다. 관리자가 적법하게 변경한 경우에도 스크립트가 관찰값을 그대로 새 config·reference baseline으로 받아들이지 않는다. 승인한 governance tx·이벤트·canonical/finality 증거를 확인한 뒤 manifest를 명시적으로 인수한다.

canonical 경로는 같은 checkout에서 실수로 다른 `BOUT_MANIFEST`를 선택해 새 Gateway를 만드는 위험을 줄인다. **파일 삭제·새 checkout·다른 기기까지 추적하는 전역 배포 registry는 아니다.** 기존 manifest가 사라졌다고 새 지급 레일을 생성하지 말고 백업·공개 배포 기록·기존 프록시 주소를 복구한다. 새 Gateway 배포의 소비 이력 문제는 여전히 별도 migration·Server Distribution 동결 절차로 해결해야 한다.

## 업그레이드 준비

`prepare-bout-upgrade.ts`는 **읽기 전용**이다. 새 구현체 배포나 `upgradeToAndCall` 실행을 하지 않는다. 별도로 검토·배포한 후보에 대해 다음 설정을 제공한다.

```text
BOUT_UPGRADE_TARGET=token 또는 gateway
BOUT_UPGRADE_CONTRACT=<후보의 fully qualified Solidity 이름>
BOUT_UPGRADE_IMPLEMENTATION=<이미 배포된 후보 구현체 주소>
BOUT_UPGRADE_RUNTIME_CODE_HASH=<독립 검토한 후보 런타임 keccak256>
BOUT_UPGRADE_REFERENCE_DIR=<현재 배포 release의 불변 reference archive>
BOUT_UPGRADE_INITIALIZER_DATA=0x
```

```sh
yarn contracts:bout:prepare-upgrade:giwa
```

검증은 archive checksum·manifest에 고정한 동일 reference lock·artifact identity·현재 구현체 슬롯/runtime·후보 소스/runtime(컴파일러 immutable 영역 제외 비교)·UUPS UUID·storage layout·소유자를 연결해 확인한다. 다른 유효한 archive라는 이유만으로 배포 당시 reference pin을 대체할 수 없다. 통과하면 멀티시그용 `to/data/value`와 검토 증거를 출력한다. layout skip이나 임의 unsafe 옵션은 제공하지 않는다.

업그레이드 실행 이후에는 실제 tx·새 구현체 주소/runtime hash·새 artifact hash·새 release archive를 검증해 manifest를 인수한다. 현재 check/claim/configure는 manifest와 다른 구현체를 거절하므로 검증 없는 업그레이드 뒤 지급을 계속하지 않는다. 프록시 주소·소비 registry·nonce·revision·잔액·allowance·누적 예산은 보존한다. Gateway 교체/새 토큰 배포는 이 업그레이드 절차가 아닌 별도 승계 프로토콜이다.

후속 release는 `BOUT_REFERENCE_TOKEN_CONTRACT`와 `BOUT_REFERENCE_GATEWAY_CONTRACT`로 해당 release의 실제 구현체 FQN을 지정해 archive한다. archive의 `targets`가 다음 upgrade에서 정확한 reference identity가 된다. V1 이름을 새 구현체 코드로 덮어써 과거 baseline을 대신하지 않는다.

관련 문서: [Server 연동](./bout-server-integration.md), [보안·운영 불변식](./bout-security.md), [OpenZeppelin 검증 도구](https://docs.openzeppelin.com/upgrades-plugins/api-core).

## 최초 소각·보유자 거버넌스 준비

소각과 vote checkpoint는 첫 `BOUTToken` 배포에 이미 포함된다. 별도 production V2를 만들거나 과거 공급량을 소급 등록하지 않는다. `burn`·`burnFrom`은 current supply를 줄이지만 누적 발행량·발행 여유·소비된 Reward Claim은 복원하지 않는다. check는 정상적인 `totalSupply <= totalMinted` 관계를 검사한다.

별도 Governor/Timelock을 준비할 때는 `bout.env.example`의 양수 `BOUT_GOV_*` 설정을 검토하고 다음 명령을 사용한다.

```sh
yarn contracts:deploy:bout:governance:local
# 운영자가 별도로 GIWA에 배포할 때:
yarn contracts:deploy:bout:governance:giwa
```

Governor/Timelock 역할 연결은 atomic bootstrap 한 트랜잭션으로 완료하고 `sealGovernance`로 Governor 단독 proposer/canceller·Timelock 단독 admin·open executor를 봉인하며 임시 bootstrap admin을 남기지 않는다. 이후 역할 grant/revoke/renounce는 거절한다. 이 배포는 Token/Gateway owner를 자동 이전하지 않는다. 순서는 Token/Gateway 배포 → 양쪽 admin 인수 → 승인된 실제 Claim의 초기 발행 → delegate → 한 블록 경과 → Governor/Timelock 배포 → 소유권 인수 제안이다. 잔액만 보유하고 위임하지 않으면 표는 생기지 않는다.

`contracts:bout:governance:handoff:local` 또는 `:giwa`로 admin의 소유권 이전 calldata와 holder의 인수 제안을 준비한다. 이 명령은 거래를 전송하지 않는다. 제안 threshold·양수 quorum뿐 아니라, 직전·현재 참여 delegate 의결권 중 작은 합이 `floor((totalSupply + issuanceLimit - totalMinted) / 2)`를 넘어야 한다. 남은 전체 민팅 여유와 현재 비참여 공급을 반대편에 배정한 보수적 준비 조건이다. 실패하면 참여 분포를 조정하거나 미지급 채무·서명을 대사한 뒤 승인된 상한을 줄이고 manifest 기준을 명시적으로 인수한다. 실제 참여와 제안 snapshot을 다시 확인하며, 이후 거버넌스에서 한도를 높일 때는 의결권 장악 위험도 다시 평가한다.

제안·투표·queue·실행 지연·execute가 실제 완료되면 `BOUT_GOV_HANDOFF_FINALIZE=1`, `BOUT_GOV_EXECUTION_TX_HASH`를 지정해 정확한 실행 영수증과 현재 소유자를 검증한 뒤 manifest를 명시 인수한다. 이후 재실행에 사용하는 `BOUT_ADMIN_ADDRESS`도 검증한 Timelock 주소로 맞춘다. 일반 check의 pending-owner drift 경고를 무시하거나 임의 manifest 변경만으로 인수를 완료 처리하지 않는다.

토큰 clock과 voting delay/period는 **블록 수**, 서명 expiry와 Timelock delay는 **초**다. 정족수·의결권과 초기 공급 정책을 확정한 뒤 실행한다. 전체 절차와 서명 nonce 공유, snapshot 한계는 [소각·거버넌스 가이드](bout-governance.md)를 따른다. 이 구현 작업은 Server 투표 UI/API 또는 실제 체인 배포를 수행하지 않는다.
