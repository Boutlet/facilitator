// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice Refundable recommendation stakes on any post, independent of revenue sharing.
/// @dev Token and cooldown are immutable. Ownership can only pause new stakes; neither the
///      owner nor a facilitator can redirect, sweep or indefinitely lock a curator's principal.
///      Deploy only with a standard, non-rebasing ERC20 (BOUT). Transfers must be exact.
contract SupportCurationVault is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant VERSION = 1;
    uint256 public constant MIN_WITHDRAWAL_COOLDOWN = 1 hours;
    uint256 public constant MAX_WITHDRAWAL_COOLDOWN = 30 days;

    IERC20 public immutable token;
    uint256 public immutable withdrawalCooldown;
    uint256 public totalPrincipal;

    struct Position {
        // Pending withdrawals remain custody liabilities, but no longer count as active support.
        uint256 principal;
        uint256 exitPending;
        uint256 exitAvailableAt;
    }

    mapping(bytes32 postKey => mapping(address curator => Position)) public positions;
    struct PoolTotals { uint256 principal; uint256 exitPending; }
    mapping(bytes32 postKey => PoolTotals) public poolTotals;

    error InvalidToken();
    error InvalidCooldown();
    error InvalidPostKey();
    error InvalidAmount();
    error InsufficientPrincipal();
    error ExitAlreadyPending();
    error NoExitPending();
    error ExitNotReady(uint256 availableAt);
    error InexactTransfer();

    event SupportStaked(bytes32 indexed postKey, address indexed curator, uint256 amount, uint256 principal);
    event SupportExitRequested(bytes32 indexed postKey, address indexed curator, uint256 amount, uint256 availableAt);
    event SupportExitCancelled(bytes32 indexed postKey, address indexed curator, uint256 amount);
    event SupportExited(bytes32 indexed postKey, address indexed curator, uint256 amount, uint256 principal);

    constructor(address token_, address initialOwner, uint256 withdrawalCooldown_) Ownable(initialOwner) {
        if (token_ == address(0) || token_.code.length == 0) revert InvalidToken();
        if (withdrawalCooldown_ < MIN_WITHDRAWAL_COOLDOWN || withdrawalCooldown_ > MAX_WITHDRAWAL_COOLDOWN) {
            revert InvalidCooldown();
        }
        token = IERC20(token_);
        withdrawalCooldown = withdrawalCooldown_;
    }

    /// @param postKey keccak256(bytes(postId)); identical on free and paid posts.
    /// @dev Top-ups never change an already requested exit's amount or unlock time.
    function stake(bytes32 postKey, uint256 amount) external nonReentrant whenNotPaused {
        if (postKey == bytes32(0)) revert InvalidPostKey();
        if (amount == 0) revert InvalidAmount();
        uint256 beforeBalance = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 afterBalance = token.balanceOf(address(this));
        if (afterBalance < beforeBalance || afterBalance - beforeBalance != amount) revert InexactTransfer();

        Position storage position = positions[postKey][msg.sender];
        position.principal += amount;
        totalPrincipal += amount;
        poolTotals[postKey].principal += amount;
        emit SupportStaked(postKey, msg.sender, amount, position.principal);
    }

    /// @notice Remove support immediately and schedule a partial or full principal return.
    /// @dev Only one request can be pending per position. Cancel first to change its amount.
    function requestExit(bytes32 postKey, uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidAmount();
        Position storage position = positions[postKey][msg.sender];
        if (position.exitPending != 0) revert ExitAlreadyPending();
        if (amount > position.principal) revert InsufficientPrincipal();
        position.exitPending = amount;
        position.exitAvailableAt = block.timestamp + withdrawalCooldown;
        poolTotals[postKey].exitPending += amount;
        emit SupportExitRequested(postKey, msg.sender, amount, position.exitAvailableAt);
    }

    /// @notice Restore the requested amount to active support, including during a staking pause.
    function cancelExit(bytes32 postKey) external nonReentrant {
        Position storage position = positions[postKey][msg.sender];
        uint256 amount = position.exitPending;
        if (amount == 0) revert NoExitPending();
        position.exitPending = 0;
        position.exitAvailableAt = 0;
        poolTotals[postKey].exitPending -= amount;
        emit SupportExitCancelled(postKey, msg.sender, amount);
    }

    /// @notice Return principal to its owner after cooldown. No server signature is needed.
    /// @dev Recovery intentionally has no pause guard or administrator-controlled destination.
    function finalizeExit(bytes32 postKey) external nonReentrant {
        Position storage position = positions[postKey][msg.sender];
        uint256 amount = position.exitPending;
        if (amount == 0) revert NoExitPending();
        if (block.timestamp < position.exitAvailableAt) revert ExitNotReady(position.exitAvailableAt);
        position.exitPending = 0;
        position.exitAvailableAt = 0;
        position.principal -= amount;
        totalPrincipal -= amount;
        poolTotals[postKey].principal -= amount;
        poolTotals[postKey].exitPending -= amount;

        uint256 vaultBefore = token.balanceOf(address(this));
        uint256 curatorBefore = token.balanceOf(msg.sender);
        token.safeTransfer(msg.sender, amount);
        uint256 vaultAfter = token.balanceOf(address(this));
        uint256 curatorAfter = token.balanceOf(msg.sender);
        // A fee charged to either side must not silently spend another curator's principal.
        if (vaultAfter > vaultBefore || vaultBefore - vaultAfter != amount
            || curatorAfter < curatorBefore || curatorAfter - curatorBefore != amount) revert InexactTransfer();
        emit SupportExited(postKey, msg.sender, amount, position.principal);
    }

    function activeSupport(bytes32 postKey, address curator) external view returns (uint256) {
        Position storage position = positions[postKey][curator];
        return position.principal - position.exitPending;
    }

    /// @notice Emergency control affects deposits only. Existing exits remain recoverable.
    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }
}
