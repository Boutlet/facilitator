# 최초 BOUT의 소각·보유자 거버넌스

소각과 의결권 이력은 **최초 배포하는 `BOUTToken` 구현**에 포함한다. 이미 배포한 토큰을 V2로 전환하거나 과거 잔액 checkpoint를 소급 생성하는 작업이 아니다. 저장소의 V2 이름 mock은 향후 업그레이드 검증용 테스트 fixture이며 최초 발행 대상이 아니다.

checkpoint가 없는 기존 BOUT에서 이 구현으로 단순 업그레이드하는 절차는 지원하지 않는다. storage layout 검증을 통과해도 과거 공급량·위임 checkpoint는 생성되지 않아 `getPastTotalSupply`와 quorum을 잘못 해석할 수 있다. 최초 mint부터 현재 구현을 사용해야 한다. GIWA 최초 배포 전에는 이 구현의 검토된 production artifact로 reference archive를 생성한다. 소각·투표 기능을 추가하기 전 archive가 남아 있다면 보존하고 새 디렉터리에 현재 release를 archive한다. archive identity와 현재 artifact가 다르면 배포가 거절된다.

관련 소스: [BOUTToken](../contracts/BOUTToken.sol), [BOUTGovernor](../contracts/BOUTGovernor.sol), [BOUTTimelock](../contracts/BOUTTimelock.sol). 실제 배포·Server 연동은 별도 작업이다.

## 소각

`burn(amount)`는 호출자 자신의 잔액을 소각한다. `burnFrom(holder, amount)`는 호출자에게 주어진 allowance 안에서 holder의 잔액을 소각하며 유한 allowance를 차감한다. 무한 allowance는 일반 ERC-20 지출과 같은 OpenZeppelin 의미를 따른다. `Permit`으로 승인한 spender도 그 allowance 안에서 `burnFrom`을 사용할 수 있으므로, 승인 UI는 spender에게 전송뿐 아니라 소각 권한이 생긴다는 점을 표시해야 한다.

소각은 BOUT 프록시의 `Transfer(holder, address(0), amount)` 이벤트를 남기고 현재 `totalSupply`, 잔액 및 해당 delegate의 현재 의결권을 줄인다. 일반 `transfer(address(0), amount)`는 계속 거절되며 소각 대체 경로가 아니다. owner에게 다른 사용자의 잔액을 승인 없이 소각하는 별도 권한은 없다.

다음 관계를 보존한다.

```text
0 <= totalSupply <= totalMinted <= issuanceLimit <= MAX_VOTING_SUPPLY
MAX_VOTING_SUPPLY = 2^208 - 1  // atomic BOUT
```

`totalMinted`는 최초 민팅부터 누적한 발행량이다. 소각으로 줄지 않으므로 issuanceLimit의 민팅 여유가 다시 생기지 않는다. Gateway의 `consumedClaimId`, authorization nonce, Distribution/FundingLot `spent`도 소각으로 되돌아가지 않는다. 토큰을 전부 소각해 잔액이 0이 되어도 이미 지급된 Reward를 다시 청구할 수 없다. owner의 승인된 한도 증액은 소각과 별개의 관리 행위다.

Token 정지 중에는 `burn`, `burnFrom`, 전송, mint가 모두 거절된다. `burnFrom`이 정지·잔액 부족 등으로 실패하면 allowance 차감도 함께 rollback된다. Gateway만 정지한 경우에는 이미 받은 토큰의 전송·소각이 계속 가능하다.

## 토큰의 의결권 인터페이스

BOUT는 ERC-5805/6372의 다음 인터페이스를 제공한다.

| API                                                | 의미                                              |
| -------------------------------------------------- | ------------------------------------------------- |
| `delegate(delegatee)`                              | 호출자 잔액의 투표권을 자신 또는 다른 주소에 위임 |
| `delegateBySig(delegatee, nonce, expiry, v, r, s)` | EOA holder가 서명한 위임을 relayer가 제출         |
| `delegates(holder)`                                | holder가 선택한 현재 delegate                     |
| `getVotes(delegatee)`                              | 해당 주소에 현재 위임된 의결권                    |
| `getPastVotes(delegatee, blockNumber)`             | 과거 블록 끝의 위임 의결권                        |
| `getPastTotalSupply(blockNumber)`                  | 과거 블록 끝의 실제 공급량; 미위임 잔액도 포함    |
| `clock()`                                          | 현재 블록 번호를 나타내는 uint48 clock            |
| `CLOCK_MODE()`                                     | `mode=blocknumber&from=default`                   |

**잔액을 보유하는 것만으로 `getVotes`가 생기지는 않는다.** 자기 주소로 투표하려면 `delegate(자기 주소)`를 한 번 실행한다. 이 위임은 이후 mint·transfer·burn에 따라 자동으로 현재 의결권과 checkpoint에 반영된다. 위임은 토큰 소유권이나 전송 권한을 넘기지 않으며 별도 staking/lock도 만들지 않는다. `delegate(address(0))`는 현재 잔액의 위임을 해제한다.

같은 블록의 여러 변경은 그 블록 끝의 상태로 조회한다. `getPastVotes`와 `getPastTotalSupply`는 **현재보다 작은 블록 번호만** 받으며 현재·미래 블록 조회는 거절한다. 첫 발행 전 과거 공급량은 0이고, 첫 mint부터 공급량과 위임 이력이 기록된다.

Permit의 `v/r/s`·`bytes` 오버로드와 `delegateBySig`는 **같은 holder별 순차 `nonces(holder)`**를 사용한다. 하나를 실행하면 다른 종류로 미리 서명한 같은 nonce 메시지도 만료된 nonce가 된다. UI/relayer는 각 서명 직전 현재 nonce를 읽고, 병렬 서명의 순서·취소·재발급을 관리해야 한다. EIP-3009의 authorizer별 `bytes32` nonce와 Reward Claim nonce/영구 지급 ID는 이 순차 nonce와 독립적이다.

`delegateBySig.expiry`는 Permit deadline과 같이 **UTC Unix seconds**이며 `block.timestamp <= expiry`에서 유효하다. 이 서명 만료 시간은 블록 번호인 투표 `clock()`과 혼용하지 않는다.

표준 `delegateBySig`는 EOA 복구를 사용한다. ERC-1271 스마트계정 holder는 해당 계정이 직접 `delegate`를 실행하는 경로를 사용한다. Permit의 ERC-1271 `bytes` 확장을 delegateBySig의 스마트계정 지원으로 오인하지 않는다. 표준 delegateBySig는 holder 인자를 받지 않으므로 잘못된 도메인의 정상 형태 서명이 다른 빈 EOA로 복구될 수 있지만 원래 holder의 위임·잔액·nonce를 변경할 권한은 생기지 않는다.

Token 정지 중에도 위임·투표·과거 조회·approve·Permit과 서명 취소는 사용할 수 있다. 긴급 정지에서 거버넌스로 복구할 수 있도록 토큰 이동과 의사 결정을 구분한다. 따라서 Token pause는 거버넌스 정지가 아니다. 이미 의결권을 확보한 집단은 정지 중에도 제안을 통과시킬 수 있으며 guardian에게 거버넌스 취소·정지 해제·관리권 회수 권한이 생기지 않는다.

## Governor와 Timelock

토큰은 의결권과 이력을 제공하며 `propose`, `castVote`, 정족수 계산·집계·queue·execute는 별도 `BOUTGovernor`가 담당한다. Governor는 `GovernorVotes`, `GovernorCountingSimple`, `GovernorVotesQuorumFraction`, `GovernorSettings`, `GovernorTimelockControl`을 결합한다.

- 투표 선택은 Against=`0`, For=`1`, Abstain=`2`다. 단순 집계에서 For가 Against보다 커야 하고 For+Abstain이 snapshot quorum을 충족해야 한다.
- 제안 자격은 제안 생성 직전 과거 블록의 `getPastVotes`와 proposal threshold를 사용한다.
- 제안의 votingDelay 뒤 snapshot이 확정되고, Active 기간에는 그 snapshot의 의결권을 사용한다. 투표 후 토큰을 전송해 새 holder가 같은 제안에서 중복 의결권을 얻지 못한다.
- quorum은 제안 snapshot 시점의 `getPastTotalSupply × quorumNumerator / 100`으로 계산한다. 분모는 위임된 표의 합이 아니라 미위임 잔액까지 포함한 실제 공급량이다. 이후 mint·burn·전송이 이미 열린 제안의 공급량과 quorum을 바꾸지 않는다.
- snapshot **이전**의 소각은 이후 제안의 quorum을 낮출 수 있다. 특히 미위임 물량을 소각하면 다른 delegate의 표는 그대로인데 공급량과 필요 quorum만 줄어든다. 이는 소각 비용을 수반하는 표준 공급량 비율 정족수의 성질이며 snapshot이 차단하는 공격으로 표현하지 않는다. quorum 비율과 실제 참여 분포를 검토할 때 소각 후 공급량도 고려한다.
- 통과된 제안도 queue한 뒤 Timelock의 실제 초 단위 delay를 기다려 execute해야 한다.

`castVoteBySig(proposalId, support, voter, signature)`는 EOA/ERC-1271 voter의 서명 투표를 relayer가 제출하는 별도 Governor API다. 도메인은 `Boutlet Governor / 1 / chainId / Governor 주소`이며 기본 Ballot은 `proposalId(uint256), support(uint8), voter(address), nonce(uint256)`다. nonce는 **Governor의 `nonces(voter)`**이고 Token의 Permit·delegateBySig nonce와 독립적이다. Token 도메인으로 만든 위임 서명을 투표 서명으로 사용하지 않는다. 실제 Active 상태·동일 제안 중복 투표 검사도 함께 적용된다.

votingDelay와 votingPeriod의 단위는 **BOUT clock의 블록 수**이고 Timelock minDelay는 **초**다. GIWA의 평균 블록 간격을 곱한 값은 예상 시간이며 장애·지연을 고려해야 한다. 제안 threshold와 토큰 금액은 **18 decimals atomic BOUT**다. 초기 설정은 모두 명시적으로 정하며 voting delay·period·proposal threshold·quorum·execution delay는 양수여야 한다. quorum numerator는 100 이하의 정수다.

fraction quorum은 정수 나눗셈으로 내림된다. 극히 작은 atomic 공급에서는 비율이 양수여도 계산 결과가 0일 수 있으므로 소유권 인수 준비는 실제 과거 quorum이 양수이고 참여 가능한 위임 의결권이 이를 충족하는지도 확인한다.

Governor와 Timelock은 이 구성에서 업그레이드 가능한 프록시가 아니다. 제안 설정·정족수·Timelock 지연 등의 허용 관리 변경은 통과한 거버넌스 실행을 거쳐야 한다. Token/Gateway는 UUPS 구조를 유지하며 그 owner를 Timelock으로 인수하면 이후 owner 작업도 제안·투표·지연 실행으로 통제한다. Governor의 `updateTimelock` 같은 거버넌스 전용 실행 경로도 투표 없이 즉시 변경할 수 있는 owner 함수가 아니다. 검토한 최초 Timelock identity와 역할을 deployment manifest의 기준으로 보존하고, 적법한 변경 후에도 실행 증거를 확인해 명시적으로 인수한다.

Timelock의 proposer·canceller는 Governor 각각 한 주소, admin은 Timelock 자신 한 주소, executor는 zero address 한 주소로 고정한다. zero-address executor는 **이미 승인되고 지연이 끝난 작업을 누구나 실행**하게 할 뿐, 새 작업을 schedule하는 권한이 아니다. `AccessControlEnumerable`로 각 역할의 전체 구성원을 조회하며 점검 스크립트도 구성원 수와 주소를 확인한다.

이 구성은 [BOUTGovernanceBootstrap](../contracts/BOUTGovernanceBootstrap.sol)의 하나의 생성자 트랜잭션 안에서 `sealGovernance(Governor)`로 봉인한다. 봉인은 정확한 역할 구성과 Governor 연결을 검사하고 임시 bootstrap admin을 제거한다. 이후 `grantRole`, `revokeRole`, `renounceRole`로 역할을 추가·제거할 수 없으며 거버넌스 제안도 이 제한을 우회하지 못한다. 봉인 전에는 `schedule`·`scheduleBatch`도 거절하므로 임시 proposer가 작업을 미리 예약한 뒤 역할만 제거해 봉인을 통과하는 경로를 막는다. 배포자 EOA가 나중에 역할 설정을 마무리하는 구간을 남기지 않는다.

`updateTimelock`은 통과한 거버넌스 실행을 요구하고, 기존과 동일한 `BOUTTimelock` runtime code, 양수 delay, 봉인 상태, 이 Governor에 대한 연결 및 위 네 역할의 정확한 단일 구성원을 검증한다. delay만 있는 임의 Timelock이나 다른 proposer가 포함된 Timelock으로 변경할 수 없다. 다른 코드·Governor로의 이전은 소유권 이전과 미해결 작업을 포함한 별도 거버넌스 migration 설계가 필요하다.

## 준비 명령과 manifest

Token/Gateway 배포와 연결은 기존 [배포 가이드](bout-deployment.md)를 먼저 따른다. Governor 배포는 같은 token/Gateway manifest를 사용하고 owner를 자동 변경하지 않는다. 다음 다섯 값을 승인한 정수 문자열로 명시한다. 경제 정책의 임의 기본값은 제공하지 않는다.

```text
BOUT_GOV_VOTING_DELAY_BLOCKS=<양수 블록 수, uint48 이내>
BOUT_GOV_VOTING_PERIOD_BLOCKS=<양수 블록 수, uint32 이내>
BOUT_GOV_PROPOSAL_THRESHOLD_ATOMIC=<양수 atomic BOUT, 현재 issuanceLimit 이하>
BOUT_GOV_QUORUM_NUMERATOR_PERCENT=<1..100 정수>
BOUT_GOV_TIMELOCK_DELAY_SECONDS=<양수 초, uint48 clock 범위 이내>
```

Facilitator 루트에서 운영자가 실행할 명령:

```sh
yarn contracts:deploy:bout:governance:local
# 별도로 GIWA 배포를 수행할 때:
yarn contracts:deploy:bout:governance:giwa
```

스크립트는 한 번의 bootstrap 배포와 receipt로 Governor·Timelock 주소를 기록하고 코드·설정·clock·역할을 검사한다. Token/Gateway가 준비되어 있어야 하며 별도 가스 지갑의 직접 민팅이나 자동 소유권 인수를 수행하지 않는다. GIWA governance manifest는 contracts package의 `deployments/chain-91342/bout-governance.json`으로 고정한다. localhost에서는 `BOUT_GOVERNANCE_MANIFEST`로 명시적 테스트 경로를 선택할 수 있다. 재실행은 기록과 현재 코드·기준을 확인하고 새 Governor를 자동 생성하지 않는다.

manifest의 `config`와 bootstrap `configHash`는 **배포 당시의 불변 기준**이다. 나중에 적법한 제안으로 voting delay·period·threshold·quorum·Timelock 지연이 바뀌면 실행 tx·proposal·canonical/finality를 확인하고 현재 운영 기준을 `approvedSettings`로 명시적으로 인수한다. genesis `config`를 현재 값으로 덮어쓰면 bootstrap identity와의 연결이 끊긴다. 일반 설정 인수를 자동 수행하는 도구는 이 초기 범위에 포함하지 않는다.

`approvedSettings`는 위 수치 설정만을 위한 기준이다. 표준 Governor의 `updateTimelock`은 다른 실행 권한 주소로 바꾸는 강한 동작이며 현재 도구는 최초 bootstrap의 Timelock identity를 계속 고정한다. 새 Timelock 채택은 genesis 주소나 approvedSettings를 바꾸는 것으로 지원하지 않는다. Token/Gateway의 owner, 양쪽 Timelock 역할과 미해결 queued 작업, 정확한 거버넌스 실행 증거를 포함한 별도 migration 프로토콜·도구가 먼저 필요하다. 초기 구성은 이 이전을 자동 처리하지 않는다.

## 소유권 인수 calldata 준비와 확정

초기 Claim·위임 후 한 블록이 지나면 제안자와 실제로 참여할 수 있는 delegate 주소들을 설정한다. `BOUT_GOV_VOTER_ADDRESSES`는 중복 없는 comma-separated 주소 목록이다. holder의 미위임 잔액이나 DB Reward 금액을 나열하는 값이 아니다.

```text
BOUT_GOV_PROPOSER_ADDRESS=<과거 의결권이 threshold 이상인 실제 제안자>
BOUT_GOV_VOTER_ADDRESSES=<참여 가능한 delegate 주소1,주소2,...>
# BOUT_GOV_HANDOFF_DESCRIPTION=<변경 시 별도 proposal ID가 되는 명시적 설명>
```

```sh
yarn contracts:bout:governance:handoff:local
# 운영자가 GIWA에서 준비할 때:
yarn contracts:bout:governance:handoff:giwa
```

이 명령은 **체인 거래를 전송하지 않는다.** `clock()-1`의 공급량·quorum·제안자 의결권 및 목록에 든 고유 delegate들의 합을 확인한다. 실제 quorum은 양수여야 한다. 이어 현재 참여자의 의결권과 아직 발행되지 않은 전체 민팅 여유를 사용해 다음 조건을 검사한다.

```text
A = min(직전 블록의 명시된 delegate 의결권 합, 현재 같은 delegate의 getVotes 합)
F = 현재 totalSupply + (issuanceLimit - totalMinted)
A > floor(F / 2)
```

`F`는 현재 한도를 유지하며 앞으로 만들 수 있는 최대 공급량이다. 소각된 물량은 lifetime 발행 여유로 복구하지 않는다. 이 검사는 현재 비참여 공급과 남은 민팅 여유를 모두 반대편에 배정해도 명시한 참여자들이 과반을 유지할 수 있는지 보수적으로 본다. FundingLot·Distribution의 열거 가능한 총합에 의존하지 않는다. 실패하면 초기 분배·위임과 협력 참여자를 조정하거나, admin이 승인된 발행 한도를 줄이고 실행 증거와 manifest 기준을 명시적으로 대사한 뒤 다시 준비한다. 임의 override 환경변수로 통과시키지 않는다. 한도를 줄이기 전에는 미지급 채무와 공개 서명을 대사한다.

출력에는 admin이 실행할 두 `transferOwnership(Timelock)` calldata와, holder가 제안할 두 `acceptOwnership()` 호출의 Governor proposal 묶음·description·proposal ID가 포함된다. 과반 검사는 **이 스크립트의 준비 조건**이며 온체인 소유권 이전의 강제 조건이나 참여자의 투표 의사 보장이 아니다. 주소 목록의 실제 협력과 투표 참여를 전제하므로 같은 토큰의 전송·위임 변경, 소각·민팅 및 실제 제안 snapshot에서 다시 검토한다.

admin은 정확한 Timelock을 pending owner로 지정한 뒤, holder가 실제로 제안·투표·queue·지연 대기·execute를 수행한다. Token의 `delegate`와 Governor의 `castVote`는 서로 다른 호출이다. 제안자도 자동으로 찬성 투표가 기록되지 않는다. 이 초기 도구는 웹 투표 UI나 Server 투표 API를 구현하지 않는다.

실행 완료 후에는 같은 description·proposal 묶음을 사용하고 다음을 지정한다.

```text
BOUT_GOV_HANDOFF_FINALIZE=1
BOUT_GOV_EXECUTION_TX_HASH=<해당 Governor proposal 실행 tx hash>
```

다시 handoff 명령을 실행하면 정확한 proposal의 Executed 상태·ProposalExecuted 로그·성공 canonical receipt·두 실제 owner와 pending owner를 검증한다. GIWA에서는 해당 블록이 `finalized`에 도달해야 한다. 통과한 경우에만 Token manifest의 admin을 Timelock으로 인수하고 `governanceHandoffs`에 이전 admin·proposal·execution tx·block 포함 증거를 append한다. 이것은 **검증한 로컬 manifest의 명시적 인수**이며 체인 거래를 대신 실행하는 모드가 아니다. 일반 check는 이 인수를 자동 수행하지 않으므로 준비한 pending transfer 구간의 drift를 무시하지 않는다.

이후 배포 명령 재실행에 사용하는 `BOUT_ADMIN_ADDRESS`도 검증한 Timelock 주소로 맞춘다. 초기 배포자의 임시 주소나 이전 bootstrap multisig를 계속 최종 admin으로 표시하지 않는다.

## 초기 공급량 0에서 안전하게 시작하기

토큰이 한 번도 배포되지 않았으므로 첫 mint부터 burn·투표 이력을 지원한다. 최초 Token/Gateway owner는 준비한 `BOUT_ADMIN_ADDRESS`로 두고 Governor를 배포했다는 이유만으로 자동 이전하지 않는다. 공급량·위임 의결권이 0인 상태에서 모든 관리권을 Governor/Timelock으로 넘기면 초기 발행 예산을 설정할 제안조차 성립하지 않을 수 있다.

1. Token/Gateway를 배포하고 기존 admin이 양쪽 소유권을 인수한다.
2. 승인된 초기 예산·지급 레일을 설정하고 정당한 Reward Claim으로 초기 공급량을 발행한다. 임의 admin mint나 거버넌스 전용 우회 mint는 추가하지 않는다.
3. 참여자가 self-delegate 또는 대표자 위임을 실행한다. 최소 한 블록이 지나 과거 의결권을 조회할 수 있어야 한다.
4. 검토된 양수 투표 설정으로 Governor/Timelock을 준비하고, quorum·제안 threshold를 실제 위임 의결권으로 충족할 수 있는지 확인한다. handoff 준비에서 **현재 비참여 공급과 전체 잔여 발행 여유를 반대편에 배정한 과반 검사**도 통과해야 한다. 필요하면 실제 협력 delegate를 늘리거나, 미지급 채무를 대사하고 admin의 발행 한도 조정·manifest 명시 인수를 먼저 수행한다. 단일 초기 holder가 지배하는 구성과 장기 분산 거버넌스를 같은 보장으로 표현하지 않는다.
5. 현재 admin이 Token/Gateway 각각의 pending owner를 Timelock으로 설정한다. 실제 owner는 인수가 끝날 때까지 admin으로 남는다.
6. Governor에 양쪽 `acceptOwnership()`을 실행하는 제안을 제출하고 snapshot 투표·queue·Timelock delay·execute를 완료한다.
7. 두 계약의 실제 owner가 Timelock인지, 이전 admin·bootstrap 주소에 불필요한 권한이 남지 않았는지 점검하고 manifest 기준을 승인 증거와 함께 인수한다.

인수 전까지의 bootstrap 관리권과 인수 이후의 보유자 투표권을 구분한다. Guardian은 긴급 정지·기존 Claim 무효화 역할을 유지할 수 있지만 예산 증액·정지 해제·새 signer 선택·UUPS 업그레이드 권한은 얻지 않는다.

## Snapshot이 막는 것과 남는 위험

과거 블록 snapshot은 같은 블록에서 토큰을 잠깐 빌려 현재 잔액으로 투표하고 돌려주는 즉시 대출과 전송을 이용한 중복 집계를 막는다. 하지만 snapshot 전에 빌려 snapshot을 가로질러 보유하는 대출, 표 매수, 위임 집중, 초기 배분 집중까지 제거하지 않는다. BOUT가 자유 전송 토큰이라는 정책은 유지한다. voting delay·period·threshold·quorum·실행 지연은 실제 공급·참여·운영 위험에 맞춰 검토한다.

Claim signer는 승인된 잔여 발행 예산 안에서 새 BOUT를 민팅하도록 권한을 서명할 수 있고, 수령자는 그 BOUT를 위임해 **미래 제안의 의결권**으로 만들 수 있다. signer가 침해되어 공격자가 자신에게 집중 발행·self-delegate하면 향후 snapshot에서 제안 threshold·quorum·실제 참여자의 찬반 구도를 장악할 수 있다. Token/Gateway owner가 Timelock으로 이전된 뒤에는 그 투표로 발행 한도 증액·재원 예산 변경·signer 교체·UUPS 업그레이드를 실행할 수 있으므로, signer 침해의 후속 피해 전체가 최초 승인 cap에 계속 묶인다고 볼 수 없다. cap은 우선 현재 설정에서의 직접 민팅량을 제한한다.

snapshot 이후의 민팅은 이미 열린 제안의 의결권·quorum에 반영되지 않지만 **다음 snapshot 이전에 발행·위임한 수량**까지 배제하지는 않는다. handoff 준비는 직전·현재 참여자 의결권과 전체 미발행 여유를 대조하는 보수적 과반 검사를 추가한다. 이 조건은 명시한 delegate들이 계속 협력하고 실제 투표에 참여한다는 전제에서 현재 한도의 민팅 여유를 평가한다. 위임·보유량 변화, 불참·표 매수·키 침해나 이후 통과한 거버넌스의 발행 한도 증액까지 영구히 막지 않는다. 특히 이후 issuanceLimit을 높이면 미래 의결권 위험을 다시 평가해야 한다. 역할·키 분리와 예산 cap만으로 이 상호작용이 제거되지는 않는다.

정상 통과한 거버넌스도 UUPS 업그레이드나 상한 증액 같은 강한 권한을 행사할 수 있다. Token/Gateway의 현 구현 불변식이 악의적인 투표 다수까지 제한한다고 주장하지 않는다. proposal target·calldata·토큰/Gateway 주소·금액·Timelock 역할·실행 시각을 검토하고 이벤트·manifest·release archive와 대사한다.
