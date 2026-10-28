# BOUT 보안·운영 불변식

대상은 [BOUTToken](../contracts/BOUTToken.sol), [서명 전송 확장](../contracts/extensions/ERC20AuthorizationUpgradeable.sol), [RewardClaimGateway](../contracts/RewardClaimGateway.sol)의 최초 V1과 선택적으로 연결하는 Governor·Timelock이다. 이 문서는 구현의 신뢰 경계와 운영 조건을 명시한다. 외부 보안 감사 보고서가 아니며 Server 지급 서비스 구현·실제 배포는 이번 범위에 포함하지 않는다. [Server 연동 규약](bout-server-integration.md)과 [배포 가이드](bout-deployment.md)를 함께 사용한다.

## 1. 지급 불변식

1. 한 `(rewardId, environment)`의 영구 지급 ID는 지갑·금액·nonce·revision·재원·chain·배포 주소가 바뀌어도 같다. `claimId32 = payoutId32`를 강제한다.
2. Gateway의 `consumedClaimId[id]`는 전역 영구 기록이다. distribution·signer·nonce·지급 방식마다 소비 영역을 나누지 않는다. TESTNET/MAINNET의 별도 허용 권리는 처음 ID 생성 단계에서만 구분한다.
3. 검증·ID 소비·authorization nonce 소비·예산 차감·민팅·`ClaimPaid`는 한 온체인 transaction이다. 실패하면 모두 rollback된다. Gateway는 재진입을 차단한다.
4. 취소·revision 증가·signer 회전·정지·예산 변경은 소비된 Claim을 다시 열지 않는다. 사용자의 잔액 감소·전송·공개 소각도 새 보상 권리를 만들지 않는다.
5. V1은 PLATFORM_MINT/MINT만 실행한다. escrow나 알 수 없는 지급 방식을 mint로 보충하지 않는다.
6. Token `totalMinted`, Distribution `spent`, FundingLot `spent`는 성공 지급으로만 누적된다. 예산 변경이나 비활성화·재활성화 때 0으로 초기화하지 않는다.

## 2. 권한과 신뢰 경계

| 주체                | 허용 권한                                                                                                                   | 보유하지 않는 권한                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Token owner         | 일회 Gateway 연결, 누적 발행 상한 설정, guardian 변경, 정지·해제, UUPS 업그레이드, 2단계 소유권 이전                        | V1의 일반 직접 mint·임의 Gateway 교체 함수    |
| Gateway owner       | 재원·Distribution 승인 예산·active 설정, signer 회전, guardian 변경, 정지·해제, 취소·revision/epoch 무효화, UUPS 업그레이드 | 토큰의 직접 mint 권한                         |
| Guardian            | 해당 계약 긴급 정지; Gateway에서는 authorization 취소·Claim revision 증가·전체 epoch 무효화                                 | 정지 해제, 예산 증액, signer 선택, 업그레이드 |
| Claim signer        | 현재 epoch의 정확한 EIP-712 권한 서명                                                                                       | cap 변경·업그레이드·토큰 직접 mint            |
| Relayer·일반 제출자 | 서명된 Claim 제출·가스 지불                                                                                                 | 수취인·금액·재원·ID 변조·무서명 mint          |
| Token holder        | 자유 전송·소각, allowance 내 burnFrom, Permit·EIP-3009, 위임·역사 의결권 조회                                               | 보상 재발급·mint                              |

최초 bootstrap owner는 별도 멀티시그로 구성하고 signer·relayer·guardian의 비밀키와 분리한다. 보유자 거버넌스 인수 이후 owner는 Governor가 실행하는 Timelock이다. Token에 투표 메서드가 있다는 사실만으로 owner 권한이 자동 이전되지는 않는다. 초기 배포자의 임시 소유권은 최종 owner의 `acceptOwnership()`가 온체인 완료되어야 이전된 것이다. pending owner만 보고 인수를 완료 처리하지 않는다.

GIWA 배포 준비 스크립트는 deployer·최종 admin·guardian·signer 네 주소가 서로 다름을 검사한다. 로컬 검증은 역할 중복을 허용해 인수·예외 경로를 테스트할 수 있다. 주소에 contract code가 존재하는지로 멀티시그 안전성을 증명하지 않으며, 멀티시그 구성·서명자 독립성·인수 절차는 운영자가 별도로 확인한다.

계약은 DB 보상 사실이나 사용자 귀속을 독립적으로 알 수 없다. Signer의 유효한 승인에 의존한다. Signer 침해 시 공격자가 다른 지급 ID로 허위 보상을 승인할 수 있으며, 별도 owner가 승인한 Distribution·FundingLot cap과 Token issuanceLimit은 **현재 설정에서의 직접 민팅량**을 제한한다. 발행한 BOUT를 위임하면 미래 거버넌스 의결권이 되므로, 이 한도를 signer 침해에 따른 후속 거버넌스 장악까지 포함한 영구적인 총피해 한도로 표현하지 않는다. 온체인 예산은 Server의 COMMITTED 채무·source-owner 검증을 대체하지 않는다.

멀티시그 owner도 업그레이드 권한을 통해 실행 로직을 변경할 수 있다. V1의 민팅·소비 불변식이 악의적인 upgrader까지 강제로 제한한다고 주장하지 않는다. 예산 증액·업그레이드·signer 교체는 검토·공개 기록·권한 분리·모니터링을 적용한다. Guardian 침해는 지급 중단이나 서명 무효화로 가용성을 해칠 수 있지만 스스로 새로운 지급 권한이나 예산을 만들 수 없다.

## 3. 서명과 재사용 방지 영역

| 영역               | 도메인·재사용 방지                                                                                         | 취소 의미                                                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| ERC-2612 Permit    | `BOUT / 1 / chainId / token proxy`, holder별 순차 `nonces(owner)`                                          | allowance 변경. Permit 자체가 지급·수취인 동의를 뜻하지 않는다.                                                            |
| 위임 delegateBySig | Token 도메인, **Permit와 같은 holder별 순차 nonce**                                                        | EOA 서명 위임. 실행된 nonce의 Permit·위임을 다시 사용할 수 없다.                                                           |
| EIP-3009           | 같은 Token 도메인, `(authorizer, bytes32 nonce)`                                                           | `cancelAuthorization` 서명이 사용·취소 공통 상태를 소비한다. `authorizationState=true`는 전송 성공과 취소를 모두 포함한다. |
| Reward Claim       | `BoutletRewardClaim / 1 / chainId / Gateway proxy`, 별도 nonce·최소 revision·signer epoch 및 영구 claim ID | Gateway의 취소·revision·epoch 변경은 지급 소비와 별도이며 토큰 EIP-3009 취소와 무관하다.                                   |

표준 Permit `v/r/s`는 OpenZeppelin ERC-2612 EOA 검증을 사용한다. `bytes` 오버로드는 같은 Permit typehash·도메인·순차 nonce를 공유하며 EOA와 ERC-1271을 지원한다. 두 진입점과 `delegateBySig`는 하나의 순차 nonce를 공유하므로 같은 nonce의 Permit·위임을 중복 실행할 수 없다. 표준 delegateBySig는 EOA용이며 ERC-1271 holder는 스마트계정의 직접 `delegate` 실행 경로를 사용한다. EIP-3009의 `v/r/s`·`bytes` 진입점은 같은 authorization 상태를 공유한다. low-s 및 EOA 서명 검증과 ERC-1271 magic value 확인은 OpenZeppelin SignatureChecker를 사용한다.

Claim의 platform signer도 EOA 또는 배포된 ERC-1271 계약을 사용할 수 있다. 이것은 **수취인의 지갑 소유·청구 동의**를 검증하는 기능이 아니다. Recipient의 인증·소유 snapshot·청구 의도는 Server가 별도로 확인한다. 미배포 스마트계정·ERC-6492 검증은 이 계약의 지원 범위가 아니다. ERC-1271의 현재 검증 결과는 시간에 따라 바뀔 수 있으므로 이미 성공한 과거 지급을 최신 결과로 부인하지 않는다. [ERC-1271](https://eips.ethereum.org/EIPS/eip-1271)

Governor의 `castVoteBySig`는 또 다른 도메인 `Boutlet Governor / 1 / chainId / Governor 주소`와 자체 `nonces(voter)`를 사용한다. EOA/ERC-1271 투표 서명은 지원하지만 Token의 서명 위임·Permit nonce나 Reward Claim 권한과 공유하지 않는다. holder 연결 서명을 위임·투표의 포괄 동의로 사용하지 않는다.

Claim의 유효 시간은 inclusive `validAfter <= now <= deadline`, EIP-3009는 strict `validAfter < now < validBefore`, Permit은 `now <= deadline`, `delegateBySig`는 `now <= expiry`다. 이 서명 시간은 UTC Unix seconds이고 투표 clock의 블록 번호와 다르다. Claim과 EIP-3009 모두 시작이 종료보다 작아야 한다. 다른 chain·proxy·도메인·typehash의 서명은 원래 holder의 권한으로 사용할 수 없다. 표준 delegateBySig처럼 holder를 ecrecover로 추론하는 API는 잘못된 도메인의 서명을 다른 빈 주소로 복구할 수 있으나 원래 holder의 위임·의결권·nonce를 변경하지 못한다. [ERC-2612](https://eips.ethereum.org/EIPS/eip-2612), [EIP-3009](https://eips.ethereum.org/EIPS/eip-3009)

EIP-3009를 다른 계약의 입금과 함께 사용할 때는 해당 수신 계약에서 `receiveWithAuthorization`을 호출한다. 수신자와 caller 일치 검사를 유지해야 wrapper 처리 없이 서명된 전송만 먼저 실행되는 문제를 피할 수 있다. 표준 Permit·전송은 서비스별 업무 권한·환불 보장을 대신하지 않는다.

## 4. 정지·취소·회전의 운영 의미

| 동작                                                 | Gateway 정지 중          | Token 정지 중                               |
| ---------------------------------------------------- | ------------------------ | ------------------------------------------- |
| Reward Claim                                         | 거절                     | mint 실패로 Gateway 상태·예산까지 rollback  |
| 일반 transfer·transferFrom·EIP-3009 transfer/receive | Token이 열려 있으면 가능 | 거절; 전송 nonce 소비 rollback              |
| burn·burnFrom                                        | Token이 열려 있으면 가능 | 거절; allowance·의결권·공급량 차감 rollback |
| delegate·delegateBySig·Governor 투표                 | 가능                     | 가능; 긴급 정지 중 거버넌스 복구 경로 유지  |
| approve·Permit                                       | 가능                     | 가능                                        |
| Token EIP-3009 cancelAuthorization                   | 가능                     | 가능                                        |
| Gateway 취소·revision/epoch 무효화·상태 조회         | 가능                     | 가능                                        |
| 예산·signer·guardian·owner의 관리 동작               | 각 권한자가 실행 가능    | 각 권한자가 실행 가능                       |

Token은 초기 unpaused이며 공급량 0, Gateway는 초기 paused다. Claim을 멈추는 것과 사용자의 기존 토큰 전송을 멈추는 것은 다르다. 정상 운영에서 신규 지급만 중지할 때는 Gateway를 사용한다. Token 정지는 모든 전송·mint·burn에 영향을 주는 긴급 통제다. 위임·투표·역사 조회는 이 이동 정지와 분리한다. 정지 중에도 approve·Permit이 가능하고 기존 approvals도 유지되므로 해제 시 allowance가 자동 소멸했다고 가정하지 않는다. 같은 allowance는 전송과 `burnFrom` 양쪽에 쓰인다. Token/Gateway pause로 이미 확보된 의결권의 투표를 막거나 관리권을 회수할 수 없으며 guardian에게 별도 거버넌스 veto나 정지 해제 권한은 없다.

`cancelClaimAuthorization(nonce)`는 특정 미사용 nonce를 차단한다. `invalidateClaim(id, newMinimumRevision)`은 단조 증가한 최소 revision 미만을 차단한다. `invalidateAllAuthorizations()`와 `rotateSigner(newSigner)`는 매번 epoch를 증가시킨다. 동일 signer나 예전 signer를 다시 지정해도 과거 epoch 서명이 되살아나지 않는다. DB CANCELED는 이 온체인 무효화를 대신하지 않는다.

취소와 지급이 경합할 때는 먼저 canonical 포함된 결과를 확인해야 한다. 지갑 변경·보상 정정의 새 서명은 이전 서명 무효화가 정한 finality를 통과하고 소비·미해결 tx를 대사한 다음에 공개한다. 취소가 송신되었다는 사실이나 서명의 wall-clock 만료만으로 이미 채굴된 지급이 없었다고 추정하지 않는다.

## 5. 예산과 발행 상한

V1은 Token lifetime `issuanceLimit`, Gateway Distribution cap, FundingLot cap을 모두 검사한다. 수치는 모두 atomic BOUT다. Token `setIssuanceLimit`은 `totalMinted` 아래로 낮출 수 없다. Gateway cap은 양수이며 이미 지출한 `spent`보다 작을 수 없다. Distribution의 환경과 FundingLot의 domain 연결은 최초 등록 후 바꿀 수 없다. 비활성화해도 이력·누적 지출은 남는다.

이 상한은 유통 공급량이 아니라 누적 민팅의 제한이다. 최초 V1의 공개 소각도 `totalMinted`를 감소시키지 않으며 발행 여유를 재생성하지 않는다. 소각 후 정상 관계는 `totalSupply <= totalMinted <= issuanceLimit <= MAX_VOTING_SUPPLY`다. 의결권 checkpoint의 uint208 안전 한도 때문에 최초/변경 issuanceLimit은 `2^208-1` atomic을 넘을 수 없다. owner가 상한을 올릴 수 있으므로 불변의 고정 총발행량 약속으로 표현하지 않는다. 경제 정책상 고정 한도가 필요하면 별도 정책·계약 검토가 필요하다.

`issuanceLimit`은 owner가 변경할 수 있는 운영상 누적 발행 ceiling이다. 이를 상수 `MAX_SUPPLY`나 변경 불가능한 tokenomics로 바꾸는 것은 별도 제품 정책 변경이다. 현 구현은 승인된 상한을 넘는 민팅을 거절하고 이미 발행한 누적량을 보존하며, 고정 총발행량 수치를 새로 약속하지 않는다.

cap 증감·active 변경은 outstanding authorization과 DB 미청구 채무를 고려해 승인한다. `cap >= spent`만 통과한다고 이미 약속한 권리를 안전하게 축소할 수 있다는 뜻은 아니다. Signer와 guardian에는 예산 증액 권한이 없다. 여러 FundingLot의 cap 합이 Distribution cap보다 크더라도 실제 지급은 Distribution 잔여 한도를 넘을 수 없으므로, 배정 단계의 초과 약속은 Server가 막아야 한다.

구체적으로 계약은 `sum(FundingLot.cap) <= Distribution.cap` 또는 `sum(Distribution.cap) <= Token.issuanceLimit`의 배정 합계 제약을 저장·강제하지 않는다. 각 지급 시 세 단계의 **실제 누적 지출** 상한을 모두 검사한다. 따라서 잘못 초과 배정된 여러 서명 중 일부가 먼저 지급되면 남은 서명이 예산 부족으로 거절될 수 있다. 이것은 초과 민팅을 막는 방어이며 모든 COMMITTED 채무의 지급 가능성을 보증하는 장치가 아니다. Server는 lot·distribution 간 예산 예약·채무 총합을 잠금 아래 검증하고, 상한 변경 전에 이미 공개한 서명과 함께 대사해야 한다.

## 6. 업그레이드·주소와 마이그레이션

- implementation의 생성자는 `_disableInitializers()`로 잠근다. 두 프록시는 생성자 calldata로 초기화한다. 프록시 wrapper는 base constructor의 delegatecall 전에 빈 calldata, 다른 함수 selector, 잘못된 길이를 거절한다. Token은 `initialize(address,address,uint256)`의 100바이트, Gateway는 `initialize(address,address,address,address)`의 132바이트만 받는다. 초기화되지 않은 프록시를 먼저 배포하고 나중에 연결하지 않는다.
- 커스텀 상태는 ERC-7201 namespace를 사용한다. Token의 gateway·guardian·상한·누적 발행, authorization nonce, Gateway의 signer·epoch·예산·spent·소비·취소·최소 revision을 보존한다.
- Token `initializeGateway`는 후보 contract code와 `token()==this`를 확인하는 일회 연결이다. V1에는 Gateway 교체나 추가 minter grant가 없다. 기존 Gateway 프록시의 같은 주소를 유지하며 구현체만 업그레이드한다.
- 신규 구현체의 UUPS 호환성만으로 storage layout·업무 의미가 안전하다고 결론 내리지 않는다. layout validation, compiler·OZ 버전 고정, V1→V2 상태 보존·replay·권한 테스트, 리뷰한 calldata를 함께 확인한다. 관리 owner만 업그레이드할 수 있다.
- 이번 구현은 checkpoint가 첫 mint부터 존재하는 최초 V1이다. 의결권 이력이 없는 기배포 BOUT를 단순 업그레이드하는 경로는 지원하지 않는다. 저장소 호환성은 과거 공급량·위임 이력의 소급 생성을 보장하지 않으며, 이력이 빈 상태에서의 과거 quorum을 올바른 것으로 취급하지 않는다.
- 새 Gateway 배포 또는 chain 이동은 새로운 경제권리가 아니다. EIP-712 도메인 분리는 과거 서명의 타 계약 실행을 막지만 같은 Reward를 다른 계약에서 새로 서명해 이중 지급하는 것까지 막지는 않는다.
- 주소 변경이 불가피하면 이전 계약 정지·미해결 tx와 서명 해소·영구 소비 이력과 예산 승계·DB 동결 Distribution 변경 절차·cutover 검증부터 별도로 설계한다. 독립된 소비 registry를 가진 새 minter를 일상 운영 API로 추가하지 않는다.

`derivePayoutId`에서 chain ID와 Gateway 주소를 의도적으로 제외한 이유는 경제권리의 영속성이다. 이 값을 hash에 추가하면 같은 보상을 다른 배포에서 새 지급 ID로 만들 수 있어 Server의 영구 권리 규약을 깨뜨린다. 같은 ID라도 **서로 다른 Gateway는 독립 저장소**이므로 새 Gateway에서 새 서명을 발급하면 다시 지급될 수 있다. ID에 배포 식별자를 넣는 수정으로 이 문제를 해결할 수는 없다. 동결된 Distribution, 이전 서명·tx 해소, 소비 registry 승계 및 새 발급 차단을 포함한 migration 프로토콜이 필요하다.

GIWA의 최초 배포 전 검증한 compiler reference archive를 준비하고 manifest에 lock hash·target·artifact identity를 고정한다. 이후 준비·점검·업그레이드 제안은 같은 pin을 검사한다. archive checksum만 맞는 새로운 reference를 자동 채택하지 않는다. 완료된 배포 명령 재실행은 공급량·pause를 초기화하지 않고 온체인 조회로 현재 상태를 보고한다. signer·guardian·상한·소유권의 예상 밖 변경은 현 상태를 새 baseline으로 삼지 않고 governance 증거를 확인하는 명시적 인수로 처리한다.

정상 인수 완료·운영 상태를 관찰하면 writer lock 아래 manifest의 관찰용 `status`만 갱신한다. 이 파일 쓰기는 체인 거래나 config·reference의 자동 인수가 아니다. 이미 `READY_PAUSED / LIVE`로 인수를 관찰·기록한 뒤 owner가 옛 배포자로 돌아오면 정상 pending handoff로 분류하지 않는다. 인수 대기 중 정지 해제·누적 민팅이 관찰되어도 drift로 거절한다. 기존 `AWAITING_ADMIN_ACCEPTANCE` 기록 이후 실제 인수·되돌림을 한 번도 관찰하지 못했다면 상태 snapshot만으로 전체 소유권 이력을 증명할 수 없으므로 governance 이벤트 대사가 필요하다.

checksum과 manifest pin은 보관한 검토 기준과 현재 파일의 일치를 검증한다. 공격자가 archive와 manifest를 모두 바꿀 수 있는 호스트까지 독립적으로 인증하는 장치는 아니다. 승인한 커밋·배포 tx·reference lock·manifest를 별도 접근 통제와 백업 아래 보존한다.

GIWA manifest는 contracts package 기준 `deployments/chain-91342/bout.json`으로 고정하여 cwd 변경이나 임의 `BOUT_MANIFEST` override가 우연히 새 bootstrap을 만들지 않도록 한다. 파일 삭제·새 checkout·다른 기기의 새 배포까지 막는 전역 registry는 아니다. manifest가 없어지면 기존 공개 배포 기록과 백업을 복구하고, 새 레일의 서명 발급은 소비 이력 승계·Distribution 동결 검증 전까지 차단한다.

[OpenZeppelin 업그레이드 지침](https://docs.openzeppelin.com/upgrades-plugins/writing-upgradeable), [프록시 설명](https://docs.openzeppelin.com/contracts/5.x/api/proxy)

## 7. 지급 확정과 장애 복구

체인과 DB는 하나의 transaction이 아니다. Server는 서명 영속화 후 공개, durable 제출, 이벤트 발견, canonical/finality 검증, immutable inclusion Receipt, reorg 시 RECONCILING 및 compensating ledger를 구현해야 한다. 상세 절차는 [Server 가이드](bout-server-integration.md)를 따른다.

`ClaimPaid`는 전체 18필드 authorization과 digest를 제공한다. indexed claim/domain/recipient만 보지 말고 전체 payload와 저장된 서명을 대조한다. 최신 Claim 설정과 달라도 과거 immutable authorization에 맞는 실제 지급은 보존한다. 사용자 현재 잔액은 자유 전송에 따라 달라지므로 지급 증거가 아니다.

GIWA의 sequencer 포함·Flashblocks·L2 N블록은 L1 finalized와 같지 않다. 운영 정책에 고정된 실제 finality와 canonical blockHash를 확인한다. reorg로 소비 상태가 달라져도 새 지급 ID를 만들지 않는다. 재포함과 기존 지급을 조사한 후 같은 Claim을 복구한다. [GIWA finality](https://docs.giwa.io/giwa-chain/en/network-information/diffs-ethereum-giwa)

## 8. 검토해야 할 사고 시나리오

| 시나리오                                            | 기대되는 대응                                                                                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 같은 Claim을 다른 nonce·금액·수취인·재원으로 재서명 | 영구 claim 소비로 추가 지급 거절                                                                                                       |
| 서명 payload·chain·proxy 변경                       | 서명 또는 문맥 검증 실패                                                                                                               |
| 예산 초과·Token pause·mint 실패                     | ID·nonce·spent까지 전체 rollback                                                                                                       |
| signer key 침해                                     | Gateway 정지·epoch 무효화·키 회전·지급 대사; cap은 당장의 민팅량만 제한하며 이미 발행·위임한 미래 의결권과 거버넌스 장악 가능성도 대사 |
| guardian key 침해                                   | owner가 guardian 교체·정책에 따라 복구; 중단·무효화된 권한은 재검증                                                                    |
| 지급과 취소·지갑 변경 경합                          | canonical 최종 결과 확인 후 동일 Claim 복구                                                                                            |
| broadcast 응답 유실·process 중단                    | durable hash/nonce와 이벤트로 발견·동일 권한 재시도                                                                                    |
| reorg·중복/충돌 이벤트                              | 모든 사실·포함 이력 보존, RECONCILING, 소비·예산·원장 대사                                                                             |
| Gateway 재배포로 지급 이력 초기화                   | 일상 운영에서 금지; 별도 승계 프로토콜 필요                                                                                            |
| 업그레이드 후 storage·nonce·소비 손상               | 배포 전 layout 검증·상태 보존 테스트로 차단                                                                                            |

## 9. 검토 항목의 판정과 반영

| 검토 항목                                                  | 판정                                                                                                         | 반영·남는 조건                                                                                                                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 원본 프로젝트의 전체 테스트가 실패한다는 보고              | 원본 기준의 강제 재컴파일과 전체 테스트에서 재현되지 않았다.                                                 | 기존 baseline과 수정 후 회귀 테스트를 구분하여 실제 runner 결과로 검증한다. OP 러너 제약과 일반 로컬 EVM 테스트 결과도 구분한다.                                                                 |
| 빈 초기화 데이터로 프록시 배포 가능                        | 고정한 OZ 5.6.1의 base constructor가 이미 거절한다. 빈 calldata가 허용된다는 전제는 해당 버전과 맞지 않는다. | 두 wrapper에도 명시적 검사를 두고, **비어 있지 않은 잘못된 selector·view 호출**까지 base delegatecall 전에 거절하도록 강화했다.                                                                  |
| 지급 ID에 chain·Gateway가 빠져 있음                        | 영구 경제권리 규칙에 따른 의도된 설계다. 배포 식별자를 ID에 넣지 않는다.                                     | 서명 domain으로 chain·Gateway를 바인딩한다. 새 서명을 발급하는 별도 배포의 중복 지급은 Distribution 동결·소비 registry 승계가 필요하다.                                                          |
| owner가 issuanceLimit을 바꿀 수 있음                       | 운영상 누적 발행 ceiling이며 변경 불가능한 tokenomics가 아니다.                                              | 실제 누적 발행량 아래로 낮출 수 없다. 경제 정책의 고정 총발행량을 새로 약속하지 않는다. ERC-5805 checkpoint를 위한 기술 상한 `MAX_VOTING_SUPPLY=2^208-1`은 별도로 강제한다.                      |
| FundingLot·Distribution cap 합계가 상위 cap을 넘을 수 있음 | V1은 각 지급의 세 누적 지출 상한을 강제하며 합계 배정 제약은 구현하지 않는다.                                | 초과 민팅은 거절되지만 모든 COMMITTED 채무의 지급 가능성을 보장하지는 않는다. Server의 예약·배정 합계·공개 권한 대사가 필요하다.                                                                 |
| 자유 전송과 기존 Server whitelist 전제 불일치              | 사용자가 자유 전송 ERC-20으로 확정한 정책을 따른다.                                                          | Token은 주소 whitelist를 두지 않는다. 기존 Server 문서의 전송 제한 전제 정정은 후속 연동 작업이며 이번에 Server 파일을 수정하지 않았다.                                                          |
| GIWA 운영 역할 중복                                        | 배포 준비 정책을 강화했다.                                                                                   | deployer·admin·guardian·signer의 pairwise 중복을 거절한다. 멀티시그 구현의 안전성을 스크립트가 인증한다고 표현하지 않는다.                                                                       |
| 배포 후 reference archive를 다른 기준으로 바꿀 수 있음     | 배포 manifest에 검토 기준의 identity를 고정한다.                                                             | GIWA archive가 필수이고 lock hash·target·artifact를 pin과 대조한다. 새 archive의 자체 checksum이 맞는 것만으로 baseline 교체를 허용하지 않는다.                                                  |
| 활성화·민팅 뒤 배포 명령 재실행이 초기 상태를 요구함       | 완료된 bootstrap과 새 배포를 구분한다.                                                                       | 완료 후 온체인 조회만 수행해 현재 상태를 보고하며 새 거래·자동 재배포·상태 초기화를 하지 않는다.                                                                                                 |
| 점검이 운영 설정 drift를 발견하지 못함                     | 설정별 fail-closed 검증을 적용한다.                                                                          | 정상 owner→pending admin 인수 대기는 보고하고, 그 외 signer·guardian·issuanceLimit·owner·pending owner 변경은 필드명과 함께 거절한다. 적법한 변경도 증거 기반의 명시적 manifest 인수가 필요하다. |
| 다른 manifest 경로로 우연히 새 GIWA 배포를 시작함          | canonical GIWA 경로를 contracts package에 고정했다.                                                          | 다른 resolve 경로의 override를 거절한다. 파일 삭제·다른 checkout·기기의 새 배포는 이 방어 범위 밖이며 registry 승계·Server 동결 절차가 필요하다.                                                 |

검토 반영을 외부 감사 완료나 메인넷 출시 승인으로 표현하지 않는다. 실제 검증 명령과 실행 환경은 [배포 가이드](bout-deployment.md)에 기록한다.

## 10. 최초 V1의 소각과 보유자 거버넌스

- `burn`은 caller 자신, `burnFrom`은 허용된 allowance 안의 holder 잔액만 파괴한다. owner·guardian에게 승인 없는 임의 사용자 소각 함수는 없다. 소각도 `_update`의 pause 검사와 ERC-5805 checkpoint를 거친다.
- 소각은 current supply와 위임 의결권을 줄이지만 lifetime `totalMinted`, Claim 소비 기록, 재원 `spent`를 줄이지 않는다. supply 감소를 민팅 예산 복구·Reward 재개로 해석하지 않는다.
- 의결권은 기본적으로 자동 위임되지 않는다. delegate/self-delegate, mint·transfer·burn 이력과 과거 블록 끝의 checkpoint로 결정된다. Permit·서명 위임은 순차 nonce를 공유하며 EIP-3009/Claim 영역과 분리한다.
- Governor는 현재 balance가 아니라 제안 snapshot의 `getPastVotes` 및 `getPastTotalSupply`를 사용한다. 이후 소각·민팅으로 진행 중 제안의 quorum을 바꾸지 못한다. snapshot 전 소각은 이후 제안의 총공급 분모와 quorum을 낮출 수 있고, 미위임 물량의 소각은 다른 delegate의 표를 줄이지 않는다. 같은 블록 flash loan·중복 전송 투표 방어를 snapshot을 가로지르는 대출·표 매수·snapshot 전 소각까지 차단하는 보장으로 표현하지 않는다.
- 승인된 잔여 민팅 예산은 동시에 **추가로 만들 수 있는 미래 의결권의 원천**이다. signer 침해로 공격자에게 집중 발행하고 위임한 수량이 다음 snapshot에서 충분한 투표 영향력을 가지면, Timelock owner 인수 이후의 cap 증액·signer 변경·UUPS 업그레이드까지 제안·투표로 통제할 수 있다. handoff 준비는 직전 snapshot과 현재 참여 delegate의 표 중 작은 합이 `floor((totalSupply + issuanceLimit - totalMinted) / 2)`보다 커야 통과한다. 비참여 공급과 모든 미발행 여유가 반대편에 모이는 가정을 사용하지만, 명시한 참여자의 협력·실제 투표를 전제하는 오프체인 준비 조건이다. 직접 소유권 이전을 온체인에서 막거나 이후 투표 불참·위임 변경·한도 증액까지 보장하지 않는다. 현재 cap의 직접 민팅 제한을 거버넌스 장악 이후에도 유지되는 총피해 상한으로 해석하지 않는다.
- Governor/Timelock에는 투표 없이 owner가 즉시 실행하는 관리 키를 남기지 않는다. atomic bootstrap의 `sealGovernance` 후 Governor 한 주소만 proposer/canceller, Timelock 자신만 admin, zero address만 executor이고 모든 역할 변경을 잠근다. 구성원 수·주소는 enumerable 조회와 점검으로 확인한다. 봉인 전 schedule/scheduleBatch는 거절해 임시 proposer의 사전 예약이 봉인·migration을 통과하지 못하게 한다. zero-address executor는 승인·지연 완료 작업의 실행을 개방할 뿐 schedule 권한이 아니다. `updateTimelock`도 동일 runtime code·양수 delay·봉인 상태·이 Governor 연결 및 네 역할의 정확한 단일 구성원을 확인한다.
- Token/Gateway의 최종 owner를 Timelock으로 연결하기 전에는 bootstrap multisig 관리권과 투표 기능을 구분한다. 공급량 0에서 바로 owner를 넘겨 초기 발행·제안이 영구 봉쇄되지 않도록 초기 Claim·위임·과거 투표권·실제 quorum을 준비한 뒤 별도 인수 제안을 통과시킨다.
- 보유자 거버넌스가 합법적으로 통과시킨 상한 증액·UUPS 업그레이드도 강한 관리 권한이다. 배포한 비업그레이드 Governor의 Timelock/설정 변경은 거버넌스 실행과 별도 기준 인수가 필요하다. 악의적인 다수나 권한 인수를 막는다는 주장을 하지 않는다.

정확한 API·clock·부트스트랩과 소유권 인수 절차는 [소각·거버넌스 가이드](bout-governance.md)를 따른다.
