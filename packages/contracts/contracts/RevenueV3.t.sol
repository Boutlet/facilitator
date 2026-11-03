// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {CurationVaultV3, IRevenueRouterV2Configuration} from "./CurationVaultV3.sol";
import {RevenueRouterV2, ICurationVaultV3} from "./RevenueRouterV2.sol";
import {RevenueRouterProxy} from "./RevenueRouterProxy.sol";
import {BOUTToken} from "./BOUTToken.sol";

contract MockPaymentAsset is ERC20, EIP712 {
    bytes32 public constant RECEIVE_TYPEHASH = keccak256("ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");
    uint8 private immutable _decimals;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) EIP712(name_, "1") { _decimals = decimals_; }
    function decimals() public view override returns (uint8) { return _decimals; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
    function DOMAIN_SEPARATOR() external view returns (bytes32) { return _domainSeparatorV4(); }
    function authorizationDigest(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(RECEIVE_TYPEHASH, from, to, value, validAfter, validBefore, nonce)));
    }
    function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external {
        require(to == msg.sender && block.timestamp > validAfter && block.timestamp < validBefore, "invalid window/payee");
        require(!authorizationState[from][nonce], "used authorization");
        require(ECDSA.recover(authorizationDigest(from, to, value, validAfter, validBefore, nonce), v, r, s) == from, "invalid payer");
        authorizationState[from][nonce] = true;
        _transfer(from, to, value);
    }
}

contract MockToggleSenderFeeAsset is MockPaymentAsset {
    bool public feeEnabled;
    constructor() MockPaymentAsset("Sender fee", "SFE", 6) {}
    function setFeeEnabled(bool enabled) external { feeEnabled = enabled; }
    function _update(address from, address to, uint256 value) internal override {
        if (feeEnabled && from != address(0) && to != address(0) && value > 0) {
            super._update(from, to, value);
            super._update(from, address(0), 1);
        } else super._update(from, to, value);
    }
}

contract MockBOUTMintGateway {
    BOUTToken public immutable token;
    constructor(BOUTToken token_) { token = token_; }
    function mint(address recipient, uint256 amount) external { token.mintReward(recipient, amount); }
}

contract MockFeeAsset is MockPaymentAsset {
    constructor() MockPaymentAsset("Fee asset", "FEE", 6) {}
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && value > 1) {
            super._update(from, to, value - 1);
            super._update(from, address(0), 1);
        } else super._update(from, to, value);
    }
}

contract RevenueV3Test is Test {
    struct StatefulTotals {
        uint256 fundedUsdc;
        uint256 fundedBout;
        uint256 claimedUsdc;
        uint256 claimedBout;
    }

    uint256 private constant SIGNER_KEY = 0xA11CE;
    uint256 private constant PAYER_KEY = 0xB0B;
    uint256 private constant USDC_UNIT = 1e6;
    uint256 private constant BOUT_UNIT = 1e18;
    bytes32 private constant POST_USDC = keccak256("post-usdc-stake");
    bytes32 private constant POST_BOUT = keccak256("post-bout-stake");
    bytes32 private constant PAYWALL = keccak256("paywall");

    address private owner = makeAddr("owner");
    address private treasury = makeAddr("treasury");
    address private facilitator = makeAddr("facilitator");
    address private creator = makeAddr("creator");
    address private curatorOne = makeAddr("curator-one");
    address private curatorTwo = makeAddr("curator-two");
    address private payer;
    MockPaymentAsset private usdc;
    MockPaymentAsset private bout;
    CurationVaultV3 private vault;
    RevenueRouterV2 private usdcRouter;
    RevenueRouterV2 private boutRouter;

    function setUp() public {
        payer = vm.addr(PAYER_KEY);
        usdc = new MockPaymentAsset("Mock USDC", "USDC", 6);
        bout = new MockPaymentAsset("Mock BOUT", "BOUT", 18);
        vault = new CurationVaultV3(vm.addr(SIGNER_KEY), owner, 1 hours);
        usdcRouter = _deployRouter(usdc);
        boutRouter = _deployRouter(bout);
        vm.startPrank(owner);
        vault.setStakeAsset(address(usdc), true, 1 * USDC_UNIT, 100 * USDC_UNIT);
        vault.setStakeAsset(address(bout), true, 1 * BOUT_UNIT, 100 * BOUT_UNIT);
        vault.setPaymentAsset(address(usdc), true);
        vault.setPaymentAsset(address(bout), true);
        vault.setRouter(address(usdcRouter), true);
        vault.setRouter(address(boutRouter), true);
        usdcRouter.setFacilitator(facilitator, true);
        boutRouter.setFacilitator(facilitator, true);
        vm.stopPrank();
        usdc.mint(payer, 1_000_000 * USDC_UNIT);
        bout.mint(payer, 1_000_000 * BOUT_UNIT);
        usdc.mint(curatorOne, 1_000 * USDC_UNIT);
        usdc.mint(curatorTwo, 1_000 * USDC_UNIT);
        bout.mint(curatorOne, 1_000 * BOUT_UNIT);
        bout.mint(curatorTwo, 1_000 * BOUT_UNIT);
        vm.prank(curatorOne); usdc.approve(address(vault), type(uint256).max);
        vm.prank(curatorOne); bout.approve(address(vault), type(uint256).max);
        vm.prank(curatorTwo); usdc.approve(address(vault), type(uint256).max);
        vm.prank(curatorTwo); bout.approve(address(vault), type(uint256).max);
    }

    function test_FourStakeAndPaymentCombinationsShareCuratorSetPerPost() public {
        _stake(POST_USDC, curatorOne, usdc, 100 * USDC_UNIT, "stake-usdc");
        _stake(POST_BOUT, curatorTwo, bout, 100 * BOUT_UNIT, "stake-bout");
        _settle(usdcRouter, usdc, POST_USDC, 100 * USDC_UNIT, "buy-1");
        _settle(boutRouter, bout, POST_USDC, 100 * BOUT_UNIT, "buy-2");
        _settle(usdcRouter, usdc, POST_BOUT, 100 * USDC_UNIT, "buy-3");
        _settle(boutRouter, bout, POST_BOUT, 100 * BOUT_UNIT, "buy-4");

        assertEq(vault.stakeTokenOf(POST_USDC), address(usdc));
        assertEq(vault.stakeTokenOf(POST_BOUT), address(bout));
        assertEq(vault.pendingReward(POST_USDC, curatorOne, address(usdc)), 7 * USDC_UNIT);
        assertEq(vault.pendingReward(POST_USDC, curatorOne, address(bout)), 7 * BOUT_UNIT);
        assertEq(vault.pendingReward(POST_BOUT, curatorTwo, address(usdc)), 7 * USDC_UNIT);
        assertEq(vault.pendingReward(POST_BOUT, curatorTwo, address(bout)), 7 * BOUT_UNIT);
        assertEq(usdc.balanceOf(creator), 180 * USDC_UNIT);
        assertEq(bout.balanceOf(creator), 180 * BOUT_UNIT);
        assertEq(usdc.balanceOf(treasury), 6 * USDC_UNIT);
        assertEq(bout.balanceOf(treasury), 6 * BOUT_UNIT);
        assertEq(vault.totalRewardReserve(address(usdc)), 14 * USDC_UNIT);
        assertEq(vault.totalRewardReserve(address(bout)), 14 * BOUT_UNIT);
    }

    function test_FirstSuccessfulStakeLocksTokenAndFailedRaceDoesNotConsumeNonce() public {
        bytes32 post = keccak256("racing-first-stake");
        bytes32 boutNonce = keccak256("race-bout");
        bytes memory boutSignature = _stakeSignature(post, curatorTwo, bout, 2 * BOUT_UNIT, boutNonce);
        _stake(post, curatorOne, usdc, 2 * USDC_UNIT, "race-usdc");
        vm.prank(curatorTwo);
        vm.expectRevert(CurationVaultV3.StakeAssetMismatch.selector);
        vault.stake(post, creator, address(bout), 2 * BOUT_UNIT, block.timestamp + 1 hours, boutNonce, boutSignature);
        assertFalse(vault.usedStakeAuthorizationNonces(boutNonce));
        assertEq(vault.stakeTokenOf(post), address(usdc));
    }

    function test_CheckoutIdIsConsumedAcrossRoutersAtomically() public {
        _stake(POST_USDC, curatorOne, usdc, 10 * USDC_UNIT, "checkout-stake");
        bytes32 checkout = keccak256("same-checkout");
        _settleWithIds(usdcRouter, usdc, POST_USDC, 100 * USDC_UNIT, keccak256("usdc-attempt"), checkout);
        bytes32 secondPurchase = keccak256("bout-attempt");
        RevenueRouterV2.Authorization memory second = _authorization(boutRouter, bout, POST_USDC, secondPurchase, checkout, 100 * BOUT_UNIT);
        vm.prank(facilitator);
        vm.expectRevert(CurationVaultV3.CheckoutAlreadyUsed.selector);
        boutRouter.settle(POST_USDC, PAYWALL, secondPurchase, checkout, creator, second);
        assertFalse(boutRouter.usedPurchaseIds(secondPurchase));
        assertFalse(bout.authorizationState(payer, second.nonce));
    }

    function test_LateRewardAssetAndExitRestakePreserveHistoricalClaims() public {
        _stake(POST_USDC, curatorOne, usdc, 100 * USDC_UNIT, "old-stake");
        _settle(usdcRouter, usdc, POST_USDC, 100 * USDC_UNIT, "old-usdc-buy");
        _stake(POST_USDC, curatorTwo, usdc, 100 * USDC_UNIT, "late-stake");
        _settle(boutRouter, bout, POST_USDC, 100 * BOUT_UNIT, "new-bout-buy");
        assertEq(vault.pendingReward(POST_USDC, curatorOne, address(usdc)), 7 * USDC_UNIT);
        assertEq(vault.pendingReward(POST_USDC, curatorTwo, address(usdc)), 0);
        assertEq(vault.pendingReward(POST_USDC, curatorOne, address(bout)), 4 * BOUT_UNIT);
        assertEq(vault.pendingReward(POST_USDC, curatorTwo, address(bout)), 3 * BOUT_UNIT);

        vm.prank(curatorOne); vault.requestExit(POST_USDC);
        _settle(boutRouter, bout, POST_USDC, 100 * BOUT_UNIT, "after-exit");
        assertEq(vault.pendingReward(POST_USDC, curatorOne, address(bout)), 4 * BOUT_UNIT);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(curatorOne); vault.finalizeExit(POST_USDC);
        assertEq(vault.pendingReward(POST_USDC, curatorOne, address(usdc)), 7 * USDC_UNIT);
        assertEq(vault.pendingReward(POST_USDC, curatorOne, address(bout)), 4 * BOUT_UNIT);
        _stake(POST_USDC, curatorOne, usdc, 100 * USDC_UNIT, "restake");
        _settle(usdcRouter, usdc, POST_USDC, 100 * USDC_UNIT, "after-restake");
        assertGt(vault.pendingReward(POST_USDC, curatorOne, address(usdc)), 7 * USDC_UNIT);
        vm.prank(facilitator); vault.claimFor(POST_USDC, curatorOne, address(bout));
        assertEq(vault.pendingReward(POST_USDC, curatorOne, address(bout)), 0);
    }

    function test_DisabledAssetCannotSettleButHistoricalRewardIsClaimable() public {
        _stake(POST_BOUT, curatorOne, bout, 10 * BOUT_UNIT, "disable-stake");
        _settle(boutRouter, bout, POST_BOUT, 100 * BOUT_UNIT, "before-disable");
        vm.prank(owner); vault.setPaymentAsset(address(bout), false);
        bytes32 purchase = keccak256("after-disable");
        bytes32 checkout = keccak256("after-disable-checkout");
        RevenueRouterV2.Authorization memory auth = _authorization(boutRouter, bout, POST_BOUT, purchase, checkout, 100 * BOUT_UNIT);
        vm.prank(facilitator);
        vm.expectRevert(CurationVaultV3.NotRouter.selector);
        boutRouter.settle(POST_BOUT, PAYWALL, purchase, checkout, creator, auth);
        vm.prank(curatorOne); vault.claim(POST_BOUT, address(bout));
        assertEq(vault.pendingReward(POST_BOUT, curatorOne, address(bout)), 0);
        vm.prank(owner); vault.setPaymentAsset(address(bout), true);
        _settle(boutRouter, bout, POST_BOUT, 100 * BOUT_UNIT, "after-reenable");
    }

    function test_SenderExtraFeeCannotDrainPrincipalOrOverchargePayer() public {
        MockToggleSenderFeeAsset fee = new MockToggleSenderFeeAsset();
        fee.mint(curatorOne, 100 * USDC_UNIT);
        fee.mint(payer, 201 * USDC_UNIT);
        RevenueRouterV2 feeRouter = _deployRouter(fee);
        vm.startPrank(owner);
        vault.setStakeAsset(address(fee), true, 1 * USDC_UNIT, 100 * USDC_UNIT);
        vault.setPaymentAsset(address(fee), true);
        vault.setRouter(address(feeRouter), true);
        feeRouter.setFacilitator(facilitator, true);
        vm.stopPrank();
        vm.prank(curatorOne); fee.approve(address(vault), type(uint256).max);
        bytes32 post = keccak256("sender-fee-post");
        bytes32 nonce = keccak256("sender-fee-stake-failed");
        bytes memory signature = _stakeSignature(post, curatorOne, fee, 10 * USDC_UNIT, nonce);
        fee.setFeeEnabled(true);
        vm.prank(curatorOne);
        vm.expectRevert(CurationVaultV3.InexactTransfer.selector);
        vault.stake(post, creator, address(fee), 10 * USDC_UNIT, block.timestamp + 1 hours, nonce, signature);
        assertEq(vault.creatorOf(post), address(0));
        fee.setFeeEnabled(false);
        _stake(post, curatorOne, fee, 10 * USDC_UNIT, "sender-fee-stake-good");
        _settle(feeRouter, fee, post, 100 * USDC_UNIT, "sender-fee-buy-good");
        assertEq(vault.totalPrincipalLiability(address(fee)), 10 * USDC_UNIT);
        assertEq(vault.totalRewardReserve(address(fee)), 7 * USDC_UNIT);
        fee.setFeeEnabled(true);
        vm.prank(curatorOne);
        vm.expectRevert(CurationVaultV3.InexactTransfer.selector);
        vault.claim(post, address(fee));
        assertEq(vault.pendingReward(post, curatorOne, address(fee)), 7 * USDC_UNIT);
        assertEq(fee.balanceOf(address(vault)), 17 * USDC_UNIT);
        bytes32 purchase = keccak256("sender-fee-buy-failed");
        bytes32 checkout = keccak256("sender-fee-checkout-failed");
        RevenueRouterV2.Authorization memory auth = _authorization(feeRouter, fee, post, purchase, checkout, 100 * USDC_UNIT);
        vm.prank(facilitator);
        vm.expectRevert(RevenueRouterV2.InexactTransfer.selector);
        feeRouter.settle(post, PAYWALL, purchase, checkout, creator, auth);
        assertFalse(vault.usedCheckoutIds(checkout));
        assertFalse(fee.authorizationState(payer, auth.nonce));
    }

    function test_UnknownRewardTokenCannotEmitClaimEvent() public {
        _stake(POST_USDC, curatorOne, usdc, 5 * USDC_UNIT, "unknown-reward-stake");
        vm.prank(curatorOne);
        vm.expectRevert(CurationVaultV3.UnsupportedPaymentAsset.selector);
        vault.claim(POST_USDC, makeAddr("unknown-reward-token"));
    }

    function test_EconomicTokenCannotBeRecoveredAndLiabilityConservesBalances() public {
        _stake(POST_USDC, curatorOne, usdc, 5 * USDC_UNIT, "liability-stake");
        _settle(usdcRouter, usdc, POST_USDC, 100 * USDC_UNIT, "liability-buy");
        assertEq(vault.totalPrincipalLiability(address(usdc)), 5 * USDC_UNIT);
        assertEq(vault.totalRewardReserve(address(usdc)), 7 * USDC_UNIT);
        assertEq(usdc.balanceOf(address(vault)), 12 * USDC_UNIT);
        vm.prank(owner);
        vm.expectRevert(CurationVaultV3.EconomicTokenRecoveryForbidden.selector);
        vault.recoverForeignToken(IERC20(address(usdc)), owner, 1);
        vm.prank(curatorOne); vault.claim(POST_USDC, address(usdc));
        assertEq(vault.totalRewardReserve(address(usdc)), 0);
        assertEq(usdc.balanceOf(address(vault)), 5 * USDC_UNIT);
    }

    function testFuzz_SmallPaymentConservesAllAtomicUnits(uint64 raw) public {
        uint256 value = bound(uint256(raw), 1, 1_000_000 * USDC_UNIT);
        _stake(POST_USDC, curatorOne, usdc, 1 * USDC_UNIT, "fuzz-stake");
        uint256 payerBefore = usdc.balanceOf(payer);
        uint256 creatorBefore = usdc.balanceOf(creator);
        uint256 treasuryBefore = usdc.balanceOf(treasury);
        uint256 vaultBefore = usdc.balanceOf(address(vault));
        _settle(usdcRouter, usdc, POST_USDC, value, "fuzz-buy");
        assertEq(payerBefore - usdc.balanceOf(payer), value);
        assertEq(usdc.balanceOf(creator) - creatorBefore + usdc.balanceOf(treasury) - treasuryBefore + usdc.balanceOf(address(vault)) - vaultBefore, value);
        assertGe(usdc.balanceOf(address(vault)), vault.totalPrincipalLiability(address(usdc)) + vault.totalRewardReserve(address(usdc)));
    }

    function test_PostStakeBoundsAreSnapshottedOnFirstStake() public {
        _stake(POST_USDC, curatorOne, usdc, 10 * USDC_UNIT, "bounds-first");
        (uint256 minStake, uint256 maxStake) = vault.postStakeBounds(POST_USDC);
        assertEq(minStake, 1 * USDC_UNIT);
        assertEq(maxStake, 100 * USDC_UNIT);
        vm.prank(owner);
        vault.setStakeAsset(address(usdc), true, 50 * USDC_UNIT, 50 * USDC_UNIT);
        _stake(POST_USDC, curatorTwo, usdc, 2 * USDC_UNIT, "bounds-existing");
        bytes32 fresh = keccak256("fresh-bounds-post");
        bytes32 nonce = keccak256("fresh-bounds-nonce");
        bytes memory signature = _stakeSignature(fresh, curatorOne, usdc, 2 * USDC_UNIT, nonce);
        vm.prank(curatorOne);
        vm.expectRevert(CurationVaultV3.StakeOutOfRange.selector);
        vault.stake(fresh, creator, address(usdc), 2 * USDC_UNIT, block.timestamp + 1 hours, nonce, signature);
    }

    function test_ExactBalanceDeltaRejectsTransferFeeForStakeAndPayment() public {
        MockFeeAsset fee = new MockFeeAsset();
        fee.mint(curatorOne, 100 * USDC_UNIT);
        fee.mint(payer, 100 * USDC_UNIT);
        vm.startPrank(owner);
        vault.setStakeAsset(address(fee), true, 1 * USDC_UNIT, 100 * USDC_UNIT);
        vault.setPaymentAsset(address(fee), true);
        vm.stopPrank();
        vm.prank(curatorOne); fee.approve(address(vault), type(uint256).max);
        bytes32 stakeNonce = keccak256("fee-stake");
        bytes memory signature = _stakeSignature(keccak256("fee-post"), curatorOne, fee, 10 * USDC_UNIT, stakeNonce);
        vm.prank(curatorOne);
        vm.expectRevert(CurationVaultV3.InexactTransfer.selector);
        vault.stake(keccak256("fee-post"), creator, address(fee), 10 * USDC_UNIT, block.timestamp + 1 hours, stakeNonce, signature);
        assertEq(vault.creatorOf(keccak256("fee-post")), address(0));
        RevenueRouterV2 feeRouter = _deployRouter(fee);
        vm.startPrank(owner);
        vault.setRouter(address(feeRouter), true);
        feeRouter.setFacilitator(facilitator, true);
        vm.stopPrank();
        bytes32 purchase = keccak256("fee-purchase");
        bytes32 checkout = keccak256("fee-checkout");
        RevenueRouterV2.Authorization memory auth = _authorization(feeRouter, fee, POST_USDC, purchase, checkout, 10 * USDC_UNIT);
        vm.prank(facilitator);
        vm.expectRevert(RevenueRouterV2.InexactTransfer.selector);
        feeRouter.settle(POST_USDC, PAYWALL, purchase, checkout, creator, auth);
        assertFalse(vault.usedCheckoutIds(checkout));
        assertFalse(fee.authorizationState(payer, auth.nonce));
    }

    function testFuzz_StatefulTwoPostsTwoAssetsPreserveRewardReserve(uint64 seed) public {
        _stake(POST_USDC, curatorOne, usdc, 10 * USDC_UNIT, "stateful-stake-1");
        _stake(POST_USDC, curatorTwo, usdc, 20 * USDC_UNIT, "stateful-stake-2");
        _stake(POST_BOUT, curatorTwo, bout, 10 * BOUT_UNIT, "stateful-stake-3");
        StatefulTotals memory totals;
        for (uint256 i; i < 12; ++i) {
            (bytes32 post, bool payBout, uint256 value) = _randomSettlement(seed, i);
            if (payBout) totals.fundedBout += value * 700 / 10_000;
            else totals.fundedUsdc += value * 700 / 10_000;
            if (i % 3 == 0) {
                address curator = post == POST_BOUT ? curatorTwo : (i % 2 == 0 ? curatorOne : curatorTwo);
                address rewardToken = payBout ? address(bout) : address(usdc);
                uint256 reward = vault.pendingReward(post, curator, rewardToken);
                if (reward != 0) {
                    vm.prank(curator); vault.claim(post, rewardToken);
                    if (payBout) totals.claimedBout += reward;
                    else totals.claimedUsdc += reward;
                }
            }
            if (i == 4) { vm.prank(curatorOne); vault.requestExit(POST_USDC); }
            if (i == 7) { vm.warp(block.timestamp + 1 hours); vm.prank(curatorOne); vault.finalizeExit(POST_USDC); }
            if (i == 8) _stake(POST_USDC, curatorOne, usdc, 10 * USDC_UNIT, "stateful-restake");
            assertEq(vault.totalRewardReserve(address(usdc)) + totals.claimedUsdc, totals.fundedUsdc);
            assertEq(vault.totalRewardReserve(address(bout)) + totals.claimedBout, totals.fundedBout);
            assertGe(usdc.balanceOf(address(vault)), vault.totalPrincipalLiability(address(usdc)) + vault.totalRewardReserve(address(usdc)));
            assertGe(bout.balanceOf(address(vault)), vault.totalPrincipalLiability(address(bout)) + vault.totalRewardReserve(address(bout)));
        }
    }

    function _randomSettlement(uint64 seed, uint256 i) private returns (bytes32 post, bool payBout, uint256 value) {
        uint256 choice = uint256(keccak256(abi.encode(seed, i)));
        post = (choice & 1) == 0 ? POST_USDC : POST_BOUT;
        payBout = (choice & 2) != 0;
        value = (1 + (choice % 100)) * (payBout ? BOUT_UNIT : USDC_UNIT);
        bytes32 purchase = keccak256(abi.encode(seed, i, "purchase"));
        bytes32 checkout = keccak256(abi.encode(seed, i, "checkout"));
        if (payBout) _settleWithIds(boutRouter, bout, post, value, purchase, checkout);
        else _settleWithIds(usdcRouter, usdc, post, value, purchase, checkout);
    }

    function test_EightLifetimePaymentAssetsBoundCheckpointGas() public {
        MockPaymentAsset[] memory assets = new MockPaymentAsset[](8);
        RevenueRouterV2[] memory paymentRouters = new RevenueRouterV2[](8);
        assets[0] = usdc; paymentRouters[0] = usdcRouter;
        assets[1] = bout; paymentRouters[1] = boutRouter;
        _stake(POST_USDC, curatorOne, usdc, 100 * USDC_UNIT, "eight-assets-first");
        _settle(usdcRouter, usdc, POST_USDC, 100 * USDC_UNIT, "eight-usdc");
        _settle(boutRouter, bout, POST_USDC, 100 * BOUT_UNIT, "eight-bout");
        for (uint256 i; i < 6; ++i) {
            MockPaymentAsset extra = new MockPaymentAsset("Extra", "EXT", 6);
            extra.mint(payer, 200 * USDC_UNIT);
            RevenueRouterV2 router = _deployRouter(extra);
            assets[i + 2] = extra;
            paymentRouters[i + 2] = router;
            vm.startPrank(owner);
            vault.setPaymentAsset(address(extra), true);
            vault.setRouter(address(router), true);
            router.setFacilitator(facilitator, true);
            vm.stopPrank();
            _settleWithIds(router, extra, POST_USDC, 100 * USDC_UNIT, keccak256(abi.encode(i, "extra-purchase")), keccak256(abi.encode(i, "extra-checkout")));
        }
        assertEq(vault.paymentAssetCount(), 8);
        assertEq(vault.getRewardTokens(POST_USDC).length, 8);
        MockPaymentAsset ninth = new MockPaymentAsset("Ninth", "NTH", 6);
        vm.prank(owner);
        vm.expectRevert(CurationVaultV3.PaymentAssetLimit.selector);
        vault.setPaymentAsset(address(ninth), true);
        uint256 gasBefore = gasleft();
        _stake(POST_USDC, curatorTwo, usdc, 100 * USDC_UNIT, "eight-assets-second");
        uint256 stakeGas = gasBefore - gasleft();
        for (uint256 i; i < 8; ++i) {
            uint256 value = i == 1 ? 100 * BOUT_UNIT : 100 * USDC_UNIT;
            _settleWithIds(paymentRouters[i], assets[i], POST_USDC, value, keccak256(abi.encode(i, "post-join-purchase")), keccak256(abi.encode(i, "post-join-checkout")));
        }
        gasBefore = gasleft();
        vm.prank(curatorTwo); vault.requestExit(POST_USDC);
        uint256 exitGas = gasBefore - gasleft();
        emit log_named_uint("V3 stake with eight reward assets gas", stakeGas);
        emit log_named_uint("V3 requestExit with eight reward assets gas", exitGas);
        assertLt(stakeGas, 1_500_000);
        assertLt(exitGas, 1_500_000);
    }

    function _deployRouter(MockPaymentAsset asset) private returns (RevenueRouterV2) {
        RevenueRouterV2 implementation = new RevenueRouterV2(IERC20(address(asset)), ICurationVaultV3(address(vault)));
        RevenueRouterProxy proxy = new RevenueRouterProxy(address(implementation), abi.encodeCall(RevenueRouterV2.initialize, (treasury, owner)));
        return RevenueRouterV2(address(proxy));
    }

    function _stake(bytes32 post, address curator, MockPaymentAsset asset, uint256 amount, string memory label) private {
        bytes32 nonce = keccak256(bytes(label));
        bytes memory signature = _stakeSignature(post, curator, asset, amount, nonce);
        vm.prank(curator);
        vault.stake(post, creator, address(asset), amount, block.timestamp + 1 hours, nonce, signature);
    }

    function _stakeSignature(bytes32 post, address curator, MockPaymentAsset asset, uint256 amount, bytes32 nonce) private view returns (bytes memory) {
        bytes32 digest = vault.stakeDigest(post, creator, curator, address(asset), amount, block.timestamp + 1 hours, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, digest);
        return abi.encodePacked(r, s, v);
    }

    function _settle(RevenueRouterV2 router, MockPaymentAsset asset, bytes32 post, uint256 value, string memory label) private {
        bytes32 purchase = keccak256(abi.encode(label, "purchase"));
        bytes32 checkout = keccak256(abi.encode(label, "checkout"));
        _settleWithIds(router, asset, post, value, purchase, checkout);
    }

    function _settleWithIds(RevenueRouterV2 router, MockPaymentAsset asset, bytes32 post, uint256 value, bytes32 purchase, bytes32 checkout) private {
        RevenueRouterV2.Authorization memory auth = _authorization(router, asset, post, purchase, checkout, value);
        vm.prank(facilitator);
        router.settle(post, PAYWALL, purchase, checkout, creator, auth);
    }

    function _authorization(RevenueRouterV2 router, MockPaymentAsset asset, bytes32 post, bytes32 purchase, bytes32 checkout, uint256 value) private view returns (RevenueRouterV2.Authorization memory) {
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 5 minutes;
        bytes32 nonce = router.settlementNonce(post, PAYWALL, purchase, checkout, creator, payer, value, validAfter, validBefore);
        bytes32 digest = asset.authorizationDigest(payer, address(router), value, validAfter, validBefore, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PAYER_KEY, digest);
        return RevenueRouterV2.Authorization(payer, value, validAfter, validBefore, nonce, v, r, s);
    }
}
