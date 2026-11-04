# Revenue V3 interface (GIWA)

V2 legacy posts, `RevenueRouter`, and `CurationVault` remain active without changes. V3 is for newly curated posts. No live deployment is performed by this repository work.

## Contracts and assets

- One `CurationVaultV3` accepts authorized USDC or BOUT stake per post. The first successful stake permanently fixes that post's stake token, including after all positions exit. Separate per-token stake bounds apply in atomic units.
- Each payment asset has one active token-specific `RevenueRouterV2`. Its `token()` is immutable. The V3 vault has separate stake and payment allowlists. `routerForToken(token)` is the canonical authorized router for a payment asset.
- `CurationVaultV3.VERSION()` returns `3`; `RevenueRouterV2.VERSION()` returns `2`. Both expose `REVENUE_POLICY() == 2`; the vault exposes `RESERVE_RELEASE_DURATION() == 604800` seconds.
- At most eight distinct payment assets may ever be registered with a vault. Disabling an asset does not free a slot because its historical claims remain available. Disable its canonical router with `setRouter(router,false)` and then disable the payment asset with `setPaymentAsset(token,false)`; historical rewards remain claimable. The read-only check expects a disabled payment asset to have no active canonical router.

## Vault ABI

```solidity
function setStakeAsset(address token, bool enabled, uint256 minStake, uint256 maxStakePerPosition) external;
function setPaymentAsset(address token, bool enabled) external;
function setRouter(address router, bool allowed) external;
function stakeAssetConfigs(address token) external view returns (bool enabled, uint256 minStake, uint256 maxStakePerPosition);
function postStakeBounds(bytes32 postId) external view returns (uint256 minStake, uint256 maxStakePerPosition);
function paymentAssetConfigs(address token) external view returns (bool enabled);
function routers(address router) external view returns (bool);
function routerForToken(address token) external view returns (address);
function usedCheckoutIds(bytes32 checkoutId) external view returns (bool);
function stakeTokenOf(bytes32 postId) external view returns (address);
function creatorOf(bytes32 postId) external view returns (address);
function hasActiveStake(bytes32 postId) external view returns (bool);
function isRegistered(bytes32 postId) external view returns (bool);
function pools(bytes32 postId) external view returns (address creator, address stakeToken, uint64 registeredAt, uint64 lastSequence, uint64 activeStakerCount, uint256 totalPrincipal, uint256 totalWeight);
function positions(bytes32 postId, address curator) external view returns (uint256 amount, uint256 weight, uint64 sequence, uint64 withdrawalAvailableAt, PositionState state);
function stakeDigest(bytes32 postId, address creator, address curator, address stakeToken, uint256 amount, uint256 deadline, bytes32 nonce) external view returns (bytes32);
function stake(bytes32 postId, address creator, address stakeToken, uint256 amount, uint256 deadline, bytes32 nonce, bytes calldata signature) external;
function stakeWithPermit(bytes32 postId, address creator, address stakeToken, uint256 amount, uint256 deadline, bytes32 nonce, bytes calldata signature, uint256 permitDeadline, uint8 v, bytes32 r, bytes32 s) external;
function requestExit(bytes32 postId) external;
function finalizeExit(bytes32 postId) external;
function emergencyExit(bytes32 postId) external;
function pendingReward(bytes32 postId, address curator, address rewardToken) external view returns (uint256);
function previewRewardPool(bytes32 postId, address rewardToken) external view returns (uint256 queuedReserve, uint256 streamRemaining, uint256 remainingActiveSeconds, uint256 totalFunded, uint256 totalAllocated, uint256 totalClaimed);
function claim(bytes32 postId, address rewardToken) external;
function claimFor(bytes32 postId, address curator, address rewardToken) external;
function consumeCheckoutId(bytes32 checkoutId) external;
function notifyRevenue(bytes32 postId, address creator, uint256 amount) external;
```

The first successful stake snapshots the stake asset's min/max bounds in `postStakeBounds`; later global bound changes affect only new posts. A payment before any stake binds the post creator but leaves `stakeTokenOf(postId) == address(0)`, `isRegistered(postId) == false`, and the stake bounds unset. Disabling a stake asset still stops new positions in existing posts.

The EIP-712 domain is `Boutlet CurationVault` version `3`, current chain ID, and V3 vault address. The signed type is:

```text
Stake(bytes32 postId,address creator,address curator,address stakeToken,uint256 amount,uint256 deadline,bytes32 nonce)
```

`PositionState`: NONE=0, ACTIVE=1, WITHDRAWING=2. `finalizeExit` returns only the stake principal. Unclaimed rewards survive exit and later restaking; claims can be made for each reward token separately. `claimFor` always sends to the curator, regardless of caller.

## Router ABI

```solidity
struct Authorization {
  address from;
  uint256 value;
  uint256 validAfter;
  uint256 validBefore;
  bytes32 nonce;
  uint8 v;
  bytes32 r;
  bytes32 s;
}
function token() external view returns (address);
function vault() external view returns (address);
function settlementNonce(bytes32 postId, bytes32 paywallKey, bytes32 purchaseId, bytes32 checkoutId, address creator, address payer, uint256 value, uint256 validAfter, uint256 validBefore) external view returns (bytes32);
function settle(bytes32 postId, bytes32 paywallKey, bytes32 purchaseId, bytes32 checkoutId, address creator, Authorization calldata auth) external;
function usedPurchaseIds(bytes32 purchaseId) external view returns (bool);
```

`checkoutId` is stable across payment asset attempts for one checkout. `purchaseId` identifies one signed payment attempt. All V3 routers consume `checkoutId` through the V3 vault in one transaction, preventing settlement of multiple V3 asset attempts for one checkout. The legacy V2 flow is scoped to legacy posts; its contracts are unchanged.

The payer signs the payment token's EIP-3009 `ReceiveWithAuthorization`, with `to` equal to the token-specific router. `auth.nonce` must equal `settlementNonce(...)`. The router computes:

```text
keccak256(abi.encode(
  keccak256("BoutletSettlementV2(uint256 chainId,address router,address token,bytes32 postId,bytes32 paywallKey,bytes32 purchaseId,bytes32 checkoutId,address creator,address payer,uint256 value,uint256 validAfter,uint256 validBefore)"),
  chainId, router, token, postId, paywallKey, purchaseId, checkoutId,
  creator, payer, value, validAfter, validBefore
))
```

Every settlement uses 90% creator / 7% curator vault / 3% treasury, subject to atomic-unit rounding; the treasury receives the rounding remainder. A payment with no active stake puts its 7% share into a reserve for that post and payment asset. The first stake starts releasing that reserve over seven **active stake days**. The stream pauses when no stake is active and resumes with the same remaining time on restake. Further payments while no stake is active join one queued tranche, which begins only after the current tranche completes. Payments while stake is active are allocated immediately. `pendingReward` and `previewRewardPool` include release accrued through the current block timestamp. `totalFunded - totalClaimed` remains in the vault reserve until claimed; `totalAllocated` includes immediate allocations and streamed reserve releases.

## Events

```solidity
event PostRegistered(bytes32 indexed postId, address indexed creator, address indexed firstCurator, address stakeToken, uint64 registeredAt);
event RevenuePoolInitialized(bytes32 indexed postId, address indexed creator);
event Staked(bytes32 indexed postId, address indexed curator, address indexed stakeToken, uint256 amount, uint256 weight, uint64 sequence);
event RevenueNotified(bytes32 indexed postId, address indexed rewardToken, uint256 amount, uint256 totalWeight);
event RevenueAllocated(bytes32 indexed postId, address indexed rewardToken, uint256 amount, bool fromReserve);
event Claimed(bytes32 indexed postId, address indexed curator, address indexed rewardToken, uint256 reward);
event ExitRequested(bytes32 indexed postId, address indexed curator, uint64 withdrawalAvailableAt);
event Exited(bytes32 indexed postId, address indexed curator, address indexed stakeToken, uint256 principal);
event Settled(bytes32 indexed postId, bytes32 indexed paywallKey, address indexed payer, bytes32 purchaseId, bytes32 checkoutId, address token, address creator, uint256 value, uint256 creatorAmount, uint256 curatorAmount, uint256 treasuryAmount, bool curationActive);
```

`RevenuePoolInitialized` fires on the first creator binding, whether payment or stake comes first. `PostRegistered` fires only on the first successful stake. `RevenueNotified` records a positive curator share deposited, including deposits with `totalWeight == 0`; `RevenueAllocated` records the amount indexed to active stake, distinguishing streamed reserves with `fromReserve == true`.

## Operator configuration

`deploy-revenue-v3.ts` reads `GIWA_PAYMENT_ASSETS_JSON`, `GIWA_STAKE_ASSETS_JSON`, and `V3_STAKE_BOUNDS_JSON` before deploying, plus `CURATION_SIGNER_ADDRESS`, `TREASURY_ADDRESS`, and `FACILITATOR_ADDRESS`. `V3_STAKE_BOUNDS_JSON` is an array of `{address,minStakeAtomic,maxStakePerPositionAtomic}` with integer strings. It must include both USDC and BOUT when both are in the stake config. Example bounds are policy choices, not hardcoded defaults; BOUT uses 18 decimal atomic units. The script prints the deployed vault address, router addresses, start block, and the two application JSON settings with `CURATION_V3_NEW_POSTS_ENABLED=false`. The matching `check-revenue-v3.ts` reads and checks those addresses without sending transactions.

BOUT transfers, including principal exit and BOUT reward claim, fail while the BOUT token itself is paused; vault emergency exit cannot bypass the token pause. The local `hardhatGiwaTest` network uses chain ID 91342 with L1 EVM simulation to exercise signing and settlement, and does not reproduce OP gas/finality behavior.

The deploy script creates a vault only when `GIWA_CURATION_V3_VAULT_ADDRESS` is empty. After an interrupted run, set that variable to the deployed vault and run the script again to finish stake, payment, and router configuration. Matching on-chain settings are skipped. A router proxy already created by the deployer for the same token, vault, and treasury is reused. It only affects V3 contracts, and the legacy V2 routes continue serving legacy posts. Final owners must call `acceptOwnership()` if a transfer to multisig is requested.
