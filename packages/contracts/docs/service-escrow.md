# Paid service escrow v1 — implementation and activation

This implementation adds an independent **PER_RUN** service payment rail. Existing Paywall authorization domains, `settle` ABI, purchase IDs, checkout registry and routes keep their original semantics. No deployment, proxy upgrade, role change or real transfer has been executed as part of implementation.

## Contract boundary

- `ServiceEscrow`: immutable token and existing canonical Router; one order has one immutable slice. 100% stays in escrow until a full refund or a final payout. Accounts/terms/price/anchor/treasury are frozen at deposit. Buyer EIP-3009 nonce binds every field plus chain, escrow, token, Router, Vault and authorization validity.
- Default refund window is **604800 seconds (7 days)**. The contract also supports whole-day windows from3 to7 days for future approved plans. Server currently sends7 days explicitly. The clock starts at onchain `markResultReady`, which requires a nonfuture Boutlet durable commit timestamp; provider completion time is not sufficient. The platform result recorder is trusted to attest actual durable storage and availability.
- Prepare is allowed strictly after the refund deadline. Execute requires `now >= max(refundUntil +3600, preparedAt +3600)` and `now < preparation.validUntil`. Preparation expiry must be more than1 hour and at most24 hours ahead. These delays overlap rather than accumulate automatically.
- `setHold` cancels any preparation permanently and increments `stateNonce`; clearing a hold requires a fresh operation ID. A delayed or failed hold relay must pause automatic release at the application layer. A DB refund request alone cannot stop an already broadcast transaction.
- Refund is operator approved, full amount, fee-free and always to the original payer. It may complete after the request window when a timely case remains unresolved, but never after payout. Contract custody checks prevent drawing from another order. Application refund eligibility/quality review is still required.
- Stable `economicHash` includes order terms, operation ID, kind, chain/escrow/token/Router/Vault; excludes phase, time and state revision. `phaseApprovalHash` adds action, revision, expiry. Trusted role transactions provide authorization; these hashes are audit identifiers, not permissionless signed vouchers.
- `RevenueRouterV2.settleEscrow` only accepts allowlisted escrow callers and pulls their custody balance. It executes exactly floor90% seller, floor7% existing CurationVaultV3, remaining atomic units treasury. One transaction includes escrow ledger, transfer, Vault notification and all recipients; any failure rolls everything back. No-stake7% enters the existing reserve stream. A zero curator amount still binds the creator. Treasury is the order snapshot.
- A separate ERC-7201 storage namespace holds service roles/operation IDs/pause; original Router storage struct and storage slot are unchanged. `VERSION=2` and `REVENUE_POLICY=2` remain Vault compatible. Service final-release checkout IDs have a separate tag and are scoped by chain/escrow/order/slice. `EscrowSettled` is deliberately not a Paywall `Settled` event.
- Escrow custody token has **no recovery function**, even for owner. Foreign-token recovery cannot touch it. Refund remains available during service release/deposit pauses. Service pause and legacy Router pause are distinct; Vault pause alone does not pause revenue notifications.

Role bits: `DEPOSITOR=1`, `RESULT_RECORDER=2`, `SETTLER=4`, `REFUNDER=8`, `GUARDIAN=16`. Governance assigns explicit roles. Dedicated service facilitator holds1 only; lifecycle Worker holds30 initially (separate keys per function can be assigned). Guardian may pause but only owner may unpause. Production owner should be the reviewed governance/multisig address.

## Service facilitator wire protocol

All calls use `POST /facilitator/services/{verify,settle,reconcile}` with a dedicated `x-api-key`. Missing key, weak configured key (<32 characters), disabled flag or incomplete rail configuration fails closed. It does not share Paywall's development bypass. Routes have a16KiB body limit and local redacted error responses; payment signatures do not enter the application-wide body logger.

`verify`/`settle` body:

```json
{
  "terms": {
    "orderId": "0x<32bytes>",
    "sliceId": "0x<32bytes>",
    "termsHash": "0x<32bytes>",
    "anchorPostId": "0x<32bytes>",
    "payer": "0x<address>",
    "seller": "0x<address>",
    "treasury": "0x<address>",
    "amount": "1000000000000000000",
    "refundWindowSeconds": 604800
  },
  "authorization": {
    "validAfter": "1800000000",
    "validBefore": "1800000180",
    "nonce": "0x<32bytes>",
    "signature": "0x<65bytes>"
  }
}
```

Use `serviceDepositNonce` / `serviceDepositTypedData` in `src/lib/services/protocol.ts`; Solidity and TS hashing are tested against each other on local chain91342. ReceiveWithAuthorization domain is the configured token, recipient escrow, value full amount. Authorization span cannot exceed600 seconds. IDs are `keccak256(UTF8('boutlet:paid-service:order:' + DBid))` and `...:slice:`. Anchor follows the existing post-ID mapping supplied by Server. No separate issuer voucher is required: internal API authentication and contract DEPOSITOR role are the trusted issuer boundary. Seller API credentials never enter this request.

`reconcile` accepts `{terms, transaction?}`. Success requires canonical receipt + minimum2 confirmations + exact escrow `Deposited` event + complete onchain term match. States: `CONFIRMED`, `PENDING`, `UNKNOWN`, `REVERTED`, `NOT_FOUND`. Only `CONFIRMED` grants paid execution rights. A reverted transaction requires a new order; an unknown/pending transaction must never be replaced by a second payment.

Before broadcast the facilitator persists calldata, allocated EOA nonce, fees and raw signed transaction in `ServiceDepositJournal` with majority+journal write concern and no TTL. Unique order ID and unique `(chainId, relayer, nonce)` indexes coordinate replicas. Recovery can complete signing after a crash and replay exactly the saved bytes; RPC timeout does not mean failure. A permanently expired, signed deposit reverts rather than creating a new authorization; the same raw transaction consumes its nonce and subsequent orders can proceed. Mongo/Redis unavailable prevents new submissions. Worker must keep polling unresolved orders, including signed-but-not-yet-broadcast records. Do not delete/rewrite this journal or use its dedicated EOA outside this service rail.

Required environment:

```dotenv
SERVICE_ESCROW_ENABLED=false
SERVICE_FACILITATOR_API_KEY=<unique random secret at least32 characters>
SERVICE_FACILITATOR_PRIVATE_KEY=<dedicated deposit-only EOA; different from Paywall>
SERVICE_ESCROW_ADDRESS=<new reviewed ServiceEscrow>
SERVICE_ESCROW_TOKEN_ADDRESS=<BOUT token proxy>
SERVICE_ESCROW_ROUTER_ADDRESS=<existing canonical RevenueRouterV2 proxy>
SERVICE_ESCROW_VAULT_ADDRESS=<existing CurationVaultV3>
SERVICE_ESCROW_TOKEN_NAME=BOUT
SERVICE_ESCROW_TOKEN_VERSION=1
SERVICE_ESCROW_CONFIRMATIONS=2
SERVICE_MAX_GAS_PRICE_WEI=200000000000
SERVICE_MAX_GAS_LIMIT=800000
SERVICE_DAILY_GAS_BUDGET_WEI=10000000000000000
GIWA_RPC_URL=<approved RPC>
```

`MONGODB_URI` and `REDIS_URI` remain required for durable journal and conservative daily gas budget. Mongo unique index creation must succeed before enabling. No secrets are included in release manifests or generated review artifacts.

## Offline deployment preparation and activation checklist

1. Keep service purchase/release flags off. Record existing Router proxy implementation, owner, token, Vault, treasury and enabled asset settings. Pin source/compiler/artifact hashes of the deployed baseline. Compare original namespaced layout and run formal upgrade safety validation against that exact deployed baseline before approving the upgrade; passing local tests is not a deployed-state audit.
2. Compile using the production profile. Supply a local `SERVICE_RELEASE_MANIFEST` with `chainId`, `token`, `vault`, `existingRouter`, `owner`; optional reviewed `newRouterImplementation`, `escrow`, `depositor`, `worker` addresses. Run `hardhat run scripts/prepare-service-release.ts --build-profile production`. This script only creates deployment data, role calldata and ABI JSON in `releases/service-escrow-prepared`; it makes no RPC call or transaction. Zero addresses/fabricated production addresses must never be substituted.
3. Review and deploy the new Router implementation using the existing token/Vault. Upgrade the existing proxy with empty init data. **Do not create/swap a second canonical Router** and do not rerun `initialize`. Confirm existing Paywall facilitator permissions, treasury and past purchase IDs survive. Confirm `SERVICE_EXTENSION_VERSION=1`.
4. Deploy escrow only after the Router extension is live. Pause its deposits/releases, register the approved escrow on Router, assign the least-privilege roles, and verify escrow token/Router and Router Vault match registry. Check approved seller-owned anchor creator is0 or the immutable seller, including revenue-only anchors (`isRegistered=false` can still have a creator).
5. Deploy Server/Worker/facilitator with flags off; apply DB migrations/indexes; provision distinct deposit and lifecycle keys. Verify exact ABI, wire terms and hashes with the same registry. Confirm result persistence/private media access and refund intake/outbox/relay health before releasing custody.
6. Test one low-value service deposit, result-ready, refund, held preparation cancellation and final90/7/3 payout on GIWA Sepolia after deployment approval. Confirm no Paywall sale/entitlement is created from service events. Verify balances/receipts against DB after restart and RPC timeout. These live steps were **not executed** during implementation.
7. Unpause deposits and enable purchases after checks. Unpause automatic release only after refund endpoint/outbox monitoring is healthy. Monitor custody liabilities, oldest unsigned/pending journal row, EOA nonce gaps, receipt/reorg failures, gas budget, hold relay latency, and unresolved cases. Incident response pauses service release without disabling refund recovery.

## Implemented versus later phases

Implemented: full PER_RUN escrow deposit, fixed90/7/3 existing-pool payout,7day result-based window,1hour safeguards, trusted roles, holds/revisions, original-payer full refunds, durable signed transaction journal/reconcile, exported ABI and offline release prep.

Not implemented in this version: multiple consumable slices/passes, partial refunds, arbitrary payment tokens/chains, contract-level quality adjudication, permissionless vouchers, autonomous payout while refund intake is unavailable. Permanent paid-result retention is enforced in Server/Worker storage, not by this custody contract. New contracts remain subject to independent security/upgrade review before activation.

## Local verification

- Full Hardhat regression: 268 passing (193 Solidity and 75 Node), including the existing Paywall/Router/Vault suites and service typed-data integration. Two additional anchor-ownership drift tests were subsequently added; the complete service Solidity suite passes all 19 tests, including 256 fuzz runs.
- Service facilitator tests: 15 passing, covering request authentication, redaction, raw-transaction persistence before broadcast, identical-byte replay, signature/recipient binding, event matching, finality and reorg ambiguity. Existing x402 facilitator and Redis gas-budget regression tests also pass.
- Root `tsc --noEmit --incremental false` and changed-source ESLint pass. Contracts `tsc --noEmit --strictNullChecks` passes. The existing contracts tsconfig disables strict null checking, which breaks current viem type inference in both old and new code; that unrelated configuration was not changed.
- Production-profile compilation and offline release preparation pass using temporary dummy-address fixtures. Generated fixtures were removed. This checks encoding only; it does not validate deployed addresses or submit transactions.
- Live Mongo replica crash/failover, GIWA transactions, deployed Router storage compatibility and end-to-end provider delivery remain activation checks. Unit mocks are not evidence of those live checks.
