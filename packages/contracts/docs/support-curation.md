# Support curation vault

`SupportCurationVault` is the refundable recommendation rail for both free and paid posts. It does not confer a revenue share or alter `CurationVaultV2`, `CurationVaultV3`, or their routers. Revenue-sharing positions remain separate contracts and accounting records.

## Custody and lifecycle

- The stake token and withdrawal cooldown are fixed at deployment. Use BOUT or another standard, non-rebasing, fee-free ERC20. The default deployment cooldown is 24 hours; the contract permits 1 hour–30 days.
- A post key is `keccak256(bytes(postId))`, or `keccak256(stringToHex(postId))` in viem. Do not prefix, lowercase, or ABI-encode the identifier.
- `stake(postKey, amount)` transfers tokens from `msg.sender` after ERC20 approval. Top-ups are permitted and never reset a pending withdrawal's amount or deadline.
- `requestExit(postKey, amount)` reserves a partial or complete withdrawal. Only one request may be pending per post/wallet. Its amount stops contributing to active support immediately.
- `cancelExit(postKey)` restores the pending amount to active support. A later exit request starts a new cooldown.
- `finalizeExit(postKey)` returns the requested amount only to `msg.sender` once `block.timestamp >= exitAvailableAt`. It cannot be replayed or redirected. Recovery never needs an API signature, curator approval, or a live server.
- The owner may pause new stakes, and ownership transfers require acceptance. Pause does not block request, cancellation, or finalization. There is no principal sweep, slashing, reward-distribution function, or admin recipient override.
- Token-level pauses or token upgrades remain an external dependency. Inexact transfer amounts revert atomically; unsupported taxed/rebasing tokens are not made safe by this check.

`positions(postKey, curator)` returns `(principal, exitPending, exitAvailableAt)` as `uint256`. Principal includes the pending amount. Active support is `principal - exitPending`. `poolTotals(postKey)` returns the sum `(principal, exitPending)`, including unmapped wallets. `totalPrincipal()` is the custody liability across all pools. Direct ERC20 transfers do not create a position and cannot be withdrawn through this contract.

## Event ABI and projection

```solidity
SupportStaked(bytes32 indexed postKey, address indexed curator, uint256 amount, uint256 principal)
SupportExitRequested(bytes32 indexed postKey, address indexed curator, uint256 amount, uint256 availableAt)
SupportExitCancelled(bytes32 indexed postKey, address indexed curator, uint256 amount)
SupportExited(bytes32 indexed postKey, address indexed curator, uint256 amount, uint256 principal)
```

Index by chain ID, vault address, transaction hash and log index; retain the block hash for reorg reconciliation. Apply logs in block/transaction/log order and read `positions` / `poolTotals` at the same confirmed block. Never attribute an unknown historical wallet to whoever currently has that address registered. A submitted browser transaction is not a finalized curation signal until on-chain confirmation.

## Deployment and export

From `packages/contracts`, configure:

```dotenv
SUPPORT_CURATION_TOKEN_ADDRESS=<BOUT token proxy>
SUPPORT_CURATION_OWNER_ADDRESS=<owner or multisig>
SUPPORT_CURATION_COOLDOWN_SECONDS=86400
# Set after deployment to verify/reuse it on subsequent runs:
SUPPORT_CURATION_VAULT_ADDRESS=<SupportCurationVault address>
```

`npm run deploy:support-curation:giwa` explicitly deploys to the configured GIWA Sepolia network. `npm run deploy:support-curation:local` targets localhost. These commands are separate from revenue vault deployment; neither is run automatically. Record the receipt's deployment block for Worker event backfill. A resumed run only validates the configured contract; it does not change ownership, pause state, token or cooldown.

`npm run support-curation:export` writes ABI and key-derivation vectors to `bundle/support-curation`. Enable the Server/WebApp support rail only after deploying the contract, registering its address and token, and configuring the Worker's starting block. Preserve the independent revenue vault addresses so old positions can still recover principal and claim revenue.

## Local verification

`npm run build`, `npm run typecheck`, and `npm run test:support-curation` exercise custody isolation, partial exits, top-ups, cooldown boundaries, cancellation, paused recovery, owner permissions, transfer fees, callbacks, and fuzzed principal accounting. Tests use simulated networks and do not spend real or testnet funds.
