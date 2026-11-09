// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SupportCurationVault} from "./SupportCurationVault.sol";

contract SupportTestToken is ERC20 {
    // Simulate unsupported transfer-tax assets and token callbacks without altering the vault.
    uint8 public feeMode;
    address public callbackTarget;
    bytes public callbackData;
    bool public callbackSucceeded;
    bytes4 public callbackError;
    constructor() ERC20("Support test", "BOUT") {}
    function mint(address to, uint256 value) external { _mint(to, value); }
    function setFeeMode(uint8 mode) external { feeMode = mode; }
    function setCallback(address target, bytes calldata data) external {
        callbackTarget = target;
        callbackData = data;
    }
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && value > 1) {
            if (feeMode == 1) {
                super._update(from, to, value - 1);
                super._update(from, address(0), 1);
            } else if (feeMode == 2) {
                super._update(from, to, value);
                super._update(from, address(0), 1);
            } else super._update(from, to, value);
            if (callbackTarget != address(0)) {
                bytes memory result;
                (callbackSucceeded, result) = callbackTarget.call(callbackData);
                callbackError = bytes4(result);
            }
        } else super._update(from, to, value);
    }
}

contract SupportCurationVaultTest is Test {
    bytes32 private constant POST = keccak256("post-1");
    bytes32 private constant OTHER_POST = keccak256("post-2");
    address private owner = makeAddr("owner");
    address private alice = makeAddr("alice");
    address private bob = makeAddr("bob");
    SupportTestToken private token;
    SupportCurationVault private vault;

    function setUp() public {
        token = new SupportTestToken();
        vault = new SupportCurationVault(address(token), owner, 1 days);
        token.mint(alice, 1_000 ether);
        token.mint(bob, 1_000 ether);
        vm.prank(alice); token.approve(address(vault), type(uint256).max);
        vm.prank(bob); token.approve(address(vault), type(uint256).max);
    }

    function test_PartialExitOnlyReturnsRequestedPrincipalToItsOwner() public {
        vm.prank(alice); vault.stake(POST, 100 ether);
        vm.prank(bob); vault.stake(POST, 80 ether);
        vm.prank(alice); vault.requestExit(POST, 40 ether);
        (uint256 principal, uint256 pending, uint256 availableAt) = vault.positions(POST, alice);
        assertEq(principal, 100 ether);
        assertEq(pending, 40 ether);
        assertEq(vault.activeSupport(POST, alice), 60 ether);
        assertEq(vault.totalPrincipal(), 180 ether);
        _assertPool(POST, 180 ether, 40 ether);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SupportCurationVault.ExitNotReady.selector, availableAt));
        vault.finalizeExit(POST);
        vm.warp(availableAt);
        vm.prank(bob); vm.expectRevert(SupportCurationVault.NoExitPending.selector);
        vault.finalizeExit(POST);
        vm.prank(alice); vault.finalizeExit(POST);
        assertEq(token.balanceOf(alice), 940 ether);
        assertEq(token.balanceOf(bob), 920 ether);
        assertEq(token.balanceOf(address(vault)), 140 ether);
        assertEq(vault.totalPrincipal(), 140 ether);
        (principal, pending, availableAt) = vault.positions(POST, alice);
        assertEq(principal, 60 ether);
        assertEq(pending, 0);
        assertEq(availableAt, 0);
        _assertPool(POST, 140 ether, 0);
        vm.prank(alice); vm.expectRevert(SupportCurationVault.NoExitPending.selector);
        vault.finalizeExit(POST);
    }

    function test_TopUpRetainsPendingAmountAndCooldown() public {
        vm.startPrank(alice);
        vault.stake(POST, 100 ether);
        vault.requestExit(POST, 40 ether);
        (,,uint256 availableAt) = vault.positions(POST, alice);
        vm.warp(block.timestamp + 1 hours);
        vault.stake(POST, 20 ether);
        (uint256 principal, uint256 pending, uint256 afterAvailableAt) = vault.positions(POST, alice);
        assertEq(principal, 120 ether);
        assertEq(pending, 40 ether);
        assertEq(afterAvailableAt, availableAt);
        assertEq(vault.activeSupport(POST, alice), 80 ether);
        _assertPool(POST, 120 ether, 40 ether);
        vm.expectRevert(SupportCurationVault.ExitAlreadyPending.selector);
        vault.requestExit(POST, 20 ether);
        vm.warp(availableAt);
        vault.finalizeExit(POST);
        assertEq(vault.activeSupport(POST, alice), 80 ether);
        vm.stopPrank();
    }

    function test_CancelRestoresSupportAndNewRequestStartsFreshCooldown() public {
        vm.startPrank(alice);
        vault.stake(POST, 100 ether);
        vault.requestExit(POST, 100 ether);
        assertEq(vault.activeSupport(POST, alice), 0);
        vm.warp(block.timestamp + 1 days);
        vault.cancelExit(POST);
        assertEq(vault.activeSupport(POST, alice), 100 ether);
        _assertPool(POST, 100 ether, 0);
        vm.expectRevert(SupportCurationVault.NoExitPending.selector);
        vault.cancelExit(POST);
        vault.requestExit(POST, 30 ether);
        (,,uint256 availableAt) = vault.positions(POST, alice);
        assertEq(availableAt, block.timestamp + 1 days);
        vm.expectRevert(abi.encodeWithSelector(SupportCurationVault.ExitNotReady.selector, availableAt));
        vault.finalizeExit(POST);
        vm.stopPrank();
    }

    function test_PauseBlocksNewStakeButCannotBlockRecoveryOrCancel() public {
        vm.prank(alice); vault.stake(POST, 100 ether);
        vm.prank(owner); vault.pause();
        vm.prank(alice); vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.stake(POST, 1 ether);
        vm.startPrank(alice);
        vault.requestExit(POST, 100 ether);
        vault.cancelExit(POST);
        vault.requestExit(POST, 100 ether);
        vm.warp(block.timestamp + 1 days);
        vault.finalizeExit(POST);
        vm.stopPrank();
        assertEq(token.balanceOf(alice), 1_000 ether);
        assertEq(vault.totalPrincipal(), 0);
        _assertPool(POST, 0, 0);
        vm.prank(owner); vault.unpause();
        vm.prank(alice); vault.stake(POST, 1 ether);
    }

    function test_OwnerCannotWithdrawOrCancelOthersAndControlUsesTwoStepOwnership() public {
        vm.prank(alice); vault.stake(POST, 100 ether);
        vm.prank(alice); vault.requestExit(POST, 100 ether);
        vm.prank(owner); vm.expectRevert(SupportCurationVault.NoExitPending.selector);
        vault.cancelExit(POST);
        vm.warp(block.timestamp + 1 days);
        vm.prank(owner); vm.expectRevert(SupportCurationVault.NoExitPending.selector);
        vault.finalizeExit(POST);
        vm.prank(alice); vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.pause();
        vm.prank(owner); vault.transferOwnership(bob);
        assertEq(vault.owner(), owner);
        vm.prank(bob); vault.acceptOwnership();
        assertEq(vault.owner(), bob);
        vm.prank(bob); vault.pause();
        vm.prank(alice); vault.finalizeExit(POST);
        assertEq(token.balanceOf(alice), 1_000 ether);
    }

    function test_PostPositionsAreIndependentAndDonationsDoNotCreateStake() public {
        vm.startPrank(alice);
        vault.stake(POST, 50 ether);
        vault.stake(OTHER_POST, 70 ether);
        token.transfer(address(vault), 10 ether);
        vm.expectRevert(SupportCurationVault.InsufficientPrincipal.selector);
        vault.requestExit(POST, 51 ether);
        vault.requestExit(POST, 50 ether);
        vm.warp(block.timestamp + 1 days);
        vault.finalizeExit(POST);
        vm.stopPrank();
        assertEq(vault.activeSupport(OTHER_POST, alice), 70 ether);
        assertEq(vault.totalPrincipal(), 70 ether);
        assertEq(token.balanceOf(address(vault)), 80 ether);
        _assertPool(POST, 0, 0);
        _assertPool(OTHER_POST, 70 ether, 0);
    }

    function test_RejectsInvalidConfigurationAndInput() public {
        vm.expectRevert(SupportCurationVault.InvalidToken.selector);
        new SupportCurationVault(address(0), owner, 1 days);
        vm.expectRevert(SupportCurationVault.InvalidToken.selector);
        new SupportCurationVault(alice, owner, 1 days);
        vm.expectRevert(SupportCurationVault.InvalidCooldown.selector);
        new SupportCurationVault(address(token), owner, 1 hours - 1);
        vm.expectRevert(SupportCurationVault.InvalidCooldown.selector);
        new SupportCurationVault(address(token), owner, 30 days + 1);
        vm.startPrank(alice);
        vm.expectRevert(SupportCurationVault.InvalidPostKey.selector); vault.stake(bytes32(0), 1);
        vm.expectRevert(SupportCurationVault.InvalidAmount.selector); vault.stake(POST, 0);
        vm.expectRevert(SupportCurationVault.InvalidAmount.selector); vault.requestExit(POST, 0);
        vm.expectRevert(SupportCurationVault.InsufficientPrincipal.selector); vault.requestExit(POST, 1);
        vm.stopPrank();
    }

    function test_FeeOnDepositCannotCreateUnbackedPrincipal() public {
        token.setFeeMode(1);
        vm.prank(alice); vm.expectRevert(SupportCurationVault.InexactTransfer.selector);
        vault.stake(POST, 100 ether);
        assertEq(vault.totalPrincipal(), 0);
        assertEq(token.balanceOf(address(vault)), 0);
        assertEq(token.balanceOf(alice), 1_000 ether);
        _assertPool(POST, 0, 0);
    }

    function test_OutgoingTransferFeesCannotSpendOthersPrincipalOrUnderpay() public {
        vm.prank(alice); vault.stake(POST, 100 ether);
        vm.prank(bob); vault.stake(POST, 100 ether);
        vm.prank(alice); vault.requestExit(POST, 100 ether);
        vm.warp(block.timestamp + 1 days);
        for (uint8 mode = 1; mode <= 2; mode++) {
            token.setFeeMode(mode);
            vm.prank(alice); vm.expectRevert(SupportCurationVault.InexactTransfer.selector);
            vault.finalizeExit(POST);
            assertEq(vault.totalPrincipal(), 200 ether);
            assertEq(token.balanceOf(address(vault)), 200 ether);
            _assertPool(POST, 200 ether, 100 ether);
        }
        token.setFeeMode(0);
        vm.prank(alice); vault.finalizeExit(POST);
        assertEq(token.balanceOf(alice), 1_000 ether);
        assertEq(vault.activeSupport(POST, bob), 100 ether);
    }

    function test_TokenCallbackCannotReenterStakeOrExit() public {
        token.setCallback(address(vault), abi.encodeCall(vault.stake, (POST, 1 ether)));
        vm.prank(alice); vault.stake(POST, 100 ether);
        assertFalse(token.callbackSucceeded());
        assertEq(token.callbackError(), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        token.setCallback(address(vault), abi.encodeCall(vault.finalizeExit, (POST)));
        vm.prank(alice); vault.requestExit(POST, 100 ether);
        vm.warp(block.timestamp + 1 days);
        vm.prank(alice); vault.finalizeExit(POST);
        assertFalse(token.callbackSucceeded());
        assertEq(token.callbackError(), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(token.balanceOf(alice), 1_000 ether);
        assertEq(vault.totalPrincipal(), 0);
    }

    function test_EventsCarryCanonicalPositionAmountsForProjection() public {
        vm.startPrank(alice);
        vm.expectEmit(true, true, false, true, address(vault));
        emit SupportCurationVault.SupportStaked(POST, alice, 100 ether, 100 ether);
        vault.stake(POST, 100 ether);
        vm.expectEmit(true, true, false, true, address(vault));
        emit SupportCurationVault.SupportExitRequested(POST, alice, 40 ether, block.timestamp + 1 days);
        vault.requestExit(POST, 40 ether);
        vm.expectEmit(true, true, false, true, address(vault));
        emit SupportCurationVault.SupportExitCancelled(POST, alice, 40 ether);
        vault.cancelExit(POST);
        vault.requestExit(POST, 30 ether);
        vm.warp(block.timestamp + 1 days);
        vm.expectEmit(true, true, false, true, address(vault));
        emit SupportCurationVault.SupportExited(POST, alice, 30 ether, 70 ether);
        vault.finalizeExit(POST);
        vm.stopPrank();
    }

    function testFuzz_CustodyAndPoolAccountingSurvivePartialExit(uint96 stakeAmount, uint96 exitAmount) public {
        uint256 amount = bound(uint256(stakeAmount), 1, 1_000 ether);
        uint256 exiting = bound(uint256(exitAmount), 1, amount);
        vm.startPrank(alice);
        vault.stake(POST, amount);
        vault.requestExit(POST, exiting);
        _assertPool(POST, amount, exiting);
        vm.warp(block.timestamp + 1 days);
        vault.finalizeExit(POST);
        vm.stopPrank();
        assertEq(vault.totalPrincipal(), amount - exiting);
        assertEq(token.balanceOf(address(vault)), amount - exiting);
        assertEq(token.balanceOf(alice), 1_000 ether - amount + exiting);
        _assertPool(POST, amount - exiting, 0);
    }

    function _assertPool(bytes32 postKey, uint256 expectedPrincipal, uint256 expectedPending) private view {
        (uint256 principal, uint256 pending) = vault.poolTotals(postKey);
        assertEq(principal, expectedPrincipal);
        assertEq(pending, expectedPending);
    }
}
