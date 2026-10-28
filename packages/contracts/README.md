# Boutlet contracts (Hardhat 3 + viem)

기존 USDC/매출 계약과 자유 전송 가능한 BOUT 토큰·Reward Claim Gateway를 포함합니다.

- [BOUT 배포 준비·운영](docs/bout-deployment.md)
- [Server 연동 명세](docs/bout-server-integration.md)
- [BOUT 보안 불변식](docs/bout-security.md)
- [소각·보유자 거버넌스](docs/bout-governance.md)
- [공개 설정 예시](bout.env.example)

Facilitator 루트에서 검증합니다.

```sh
yarn contracts:build
yarn workspace contracts typecheck
yarn contracts:test
yarn contracts:bout:validate-upgrades
yarn contracts:bout:export
```

마지막 명령은 Server 후속 작업용 ABI·서명 helper·고정 테스트 벡터를 `packages/contracts/bundle/bout`에 생성합니다.

최초 배포용 BOUT는 18 decimals, 초기 공급량 0, UUPS, ERC-2612 Permit, EIP-3009, ERC-1271 bytes Permit, 공개 burn/burnFrom, ERC-5805/6372 위임 투표 checkpoint를 지원합니다. 소각해도 lifetime totalMinted나 이미 소비된 Claim이 복원되지 않습니다. Gateway만 민팅할 수 있고, 영구 지급 ID의 1회 소비와 서명 취소·재발급·예산을 독립적으로 검사합니다. 초기 Gateway는 정지되어 있고 PLATFORM_MINT/MINT만 지원합니다. Server 코드와 실제 배포는 별도 작업입니다.

발행 상한은 관리자가 변경할 수 있는 누적 민팅 ceiling이며 고정 총발행량 약속이 아닙니다. 지급 시 Token·Distribution·FundingLot의 세 누적 지출 한도를 검사하지만 예산 배정 합계와 COMMITTED 채무 검증은 후속 Server 작업입니다. 지급 ID는 chain·Gateway 변경에도 유지하며, 새 배포에서의 이중 지급 방지는 별도 소비 registry 승계와 Distribution 동결 절차가 필요합니다.

로컬 노드는 `yarn contracts:node:local`, BOUT 배포 준비 스크립트는 `yarn contracts:deploy:bout:local` 또는 `yarn contracts:deploy:bout:giwa`입니다. 배포 가이드의 필수 설정과 소유권 인수 절차를 먼저 따릅니다.

로컬 노드는 `hardhatOp` 네트워크를 사용합니다. GIWA 배포에는 서로 다른 deployer/admin/guardian/signer 주소와 미리 검증한 `BOUT_REFERENCE_BUILD_INFO_DIR` archive가 필요합니다. 배포 manifest는 해당 archive identity를 고정합니다. bootstrap 완료 후 배포 명령 재실행은 온체인 조회만 수행하며 `READY_PAUSED`, 정상 인수 대기, 또는 `LIVE` 상태를 보고합니다. signer·guardian·상한·소유권 drift는 승인 증거를 확인해 manifest를 명시적으로 인수하기 전까지 거절합니다.

정상 인수 완료·운영 상태를 관찰한 배포 재실행과 check는 로컬 manifest의 관찰 `status`를 갱신합니다. 체인 거래나 config·reference pin의 자동 변경은 수행하지 않습니다. 인수 완료가 기록된 뒤 이전 배포자에게 돌아간 소유권이나 인수 전 활성화·민팅은 drift로 거절합니다.

GIWA manifest는 contracts package의 `deployments/chain-91342/bout.json`으로 고정됩니다. 다른 manifest 경로로 우연히 새 레일을 만드는 동작을 거절하지만, 파일 삭제·다른 checkout·기기의 새 배포까지 막는 전역 registry는 아닙니다. 배포 이력과 reference를 백업하고 레일 교체 시 별도 소비 이력 승계를 수행해야 합니다.

기존 USDC와 매출 계약에는 각각 `contracts:deploy:usdc:*`, `contracts:deploy:revenue:*` 명령을 사용합니다. 기존 Counter용 Ignition 샘플 명령은 BOUT 배포 경로가 아닙니다.

보유자는 자기 주소로라도 `delegate`해야 의결권을 얻습니다. 투표는 block-number snapshot을 사용하고 실제 제안·집계·지연 실행은 별도 비업그레이드 `BOUTGovernor`와 `BOUTTimelock`이 담당합니다. 초기 발행 전 관리권을 자동으로 Governor에 넘기지 않으며, 정당한 초기 Claim·위임과 의결권 준비 이후 별도 거버넌스 제안으로 Token/Gateway owner를 Timelock에 인수합니다. 아직 배포되지 않은 BOUT의 최초 구현에 기능을 포함한 것이며 production V2 배포가 아닙니다.

소유권 handoff 준비는 threshold·quorum에 더해 참여 delegate들의 직전·현재 의결권 중 작은 합이 현재 공급량과 전체 미발행 여유 합의 과반인지 검사합니다. 봉인된 Timelock은 Governor 단독 proposer/canceller·self admin·open executor 구성을 유지하며 이후 역할 변경을 거절합니다. 세부 전제와 실패 시 절차는 [소각·거버넌스 가이드](docs/bout-governance.md)를 따릅니다.
