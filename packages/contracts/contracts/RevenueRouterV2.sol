// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";

interface IERC3009V2 {
    function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external;
}

interface ICurationVaultV3 {
    function creatorOf(bytes32 postId) external view returns (address);
    function hasActiveStake(bytes32 postId) external view returns (bool);
    function consumeCheckoutId(bytes32 checkoutId) external;
    function notifyRevenue(bytes32 postId, address creator, uint256 amount) external;
}

/// @notice One payment-asset x402 rail. Multiple rails share a V3 vault checkout registry.
/// @dev Deploy each implementation behind RevenueRouterProxy and initialize atomically.
contract RevenueRouterV2 is Ownable2StepUpgradeable, PausableUpgradeable, ReentrancyGuard, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    uint256 public constant VERSION = 2;
    uint256 public constant REVENUE_POLICY = 2;
    uint256 public constant BPS = 10_000;
    uint256 public constant CREATOR_BPS = 9_000;
    uint256 public constant CURATOR_BPS = 700;
    bytes32 public constant SETTLEMENT_NONCE_TYPEHASH = keccak256(
        "BoutletSettlementV2(uint256 chainId,address router,address token,bytes32 postId,bytes32 paywallKey,bytes32 purchaseId,bytes32 checkoutId,address creator,address payer,uint256 value,uint256 validAfter,uint256 validBefore)"
    );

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

    struct SettlementInput {
        bytes32 postId;
        bytes32 paywallKey;
        bytes32 purchaseId;
        bytes32 checkoutId;
        address creator;
        uint256 creatorAmount;
        uint256 curatorAmount;
        uint256 treasuryAmount;
        bool curationActive;
    }

    IERC20 public immutable token;
    ICurationVaultV3 public immutable vault;

    /// @custom:storage-location erc7201:boutlet.storage.RevenueRouterV2
    struct RevenueRouterV2Storage {
        address treasury;
        address pendingTreasury;
        mapping(address facilitator => bool allowed) facilitators;
        mapping(bytes32 purchaseId => bool used) usedPurchaseIds;
    }

    // keccak256(abi.encode(uint256(keccak256("boutlet.storage.RevenueRouterV2")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant REVENUE_ROUTER_V2_STORAGE_LOCATION =
        0x6ba0b6b295c28d2b9ad1c1a2213fe98f66f29ab9a8ec5258739605c5f9ab0c00;

    event Settled(bytes32 indexed postId, bytes32 indexed paywallKey, address indexed payer, bytes32 purchaseId, bytes32 checkoutId, address token, address creator, uint256 value, uint256 creatorAmount, uint256 curatorAmount, uint256 treasuryAmount, bool curationActive);
    event FacilitatorSet(address indexed facilitator, bool allowed);
    event TreasuryTransferStarted(address indexed currentTreasury, address indexed pendingTreasury);
    event TreasuryTransferred(address indexed previousTreasury, address indexed newTreasury);
    event TokenRecovered(address indexed token, uint256 amount);

    error ZeroAddress();
    error InvalidContract();
    error InvalidId();
    error NotFacilitator();
    error NotPendingTreasury();
    error ZeroValue();
    error AuthorizationNotYetValid();
    error AuthorizationExpired();
    error InvalidSettlementNonce();
    error PurchaseAlreadySettled();
    error CreatorMismatch();
    error InexactTransfer();
    error InvalidUpgradeConfiguration();

    modifier onlyFacilitator() {
        if (!_getStorage().facilitators[msg.sender]) revert NotFacilitator();
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor state-variable-immutable
    constructor(IERC20 token_, ICurationVaultV3 vault_) {
        if (address(token_) == address(0) || address(vault_) == address(0)) revert ZeroAddress();
        if (address(token_).code.length == 0 || address(vault_).code.length == 0) revert InvalidContract();
        token = token_;
        vault = vault_;
        _disableInitializers();
    }

    function initialize(address treasury_, address initialOwner_) external initializer {
        if (treasury_ == address(0) || initialOwner_ == address(0)) revert ZeroAddress();
        __Ownable_init(initialOwner_);
        __Ownable2Step_init();
        __Pausable_init();
        _getStorage().treasury = treasury_;
    }

    function setFacilitator(address facilitator, bool allowed) external onlyOwner {
        if (facilitator == address(0)) revert ZeroAddress();
        _getStorage().facilitators[facilitator] = allowed;
        emit FacilitatorSet(facilitator, allowed);
    }

    function beginTreasuryTransfer(address newTreasury) external onlyOwner {
        if (newTreasury == address(0)) revert ZeroAddress();
        RevenueRouterV2Storage storage $ = _getStorage();
        $.pendingTreasury = newTreasury;
        emit TreasuryTransferStarted($.treasury, newTreasury);
    }

    function acceptTreasury() external {
        RevenueRouterV2Storage storage $ = _getStorage();
        if (msg.sender != $.pendingTreasury) revert NotPendingTreasury();
        address previous = $.treasury;
        $.treasury = msg.sender;
        $.pendingTreasury = address(0);
        emit TreasuryTransferred(previous, msg.sender);
    }

    function treasury() public view returns (address) { return _getStorage().treasury; }
    function pendingTreasury() public view returns (address) { return _getStorage().pendingTreasury; }
    function facilitators(address facilitator) public view returns (bool) { return _getStorage().facilitators[facilitator]; }
    function usedPurchaseIds(bytes32 purchaseId) public view returns (bool) { return _getStorage().usedPurchaseIds[purchaseId]; }
    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    function recoverToken(IERC20 foreignToken, uint256 amount) external onlyOwner nonReentrant {
        if (address(foreignToken) == address(0)) revert ZeroAddress();
        foreignToken.safeTransfer(treasury(), amount);
        emit TokenRecovered(address(foreignToken), amount);
    }

    function _authorizeUpgrade(address newImplementation) internal view override onlyOwner {
        if (newImplementation.code.length == 0) revert InvalidUpgradeConfiguration();
        try RevenueRouterV2(newImplementation).REVENUE_POLICY() returns (uint256 policy) {
            if (policy != REVENUE_POLICY) revert InvalidUpgradeConfiguration();
        } catch { revert InvalidUpgradeConfiguration(); }
        try RevenueRouterV2(newImplementation).token() returns (IERC20 newToken) {
            if (address(newToken) != address(token)) revert InvalidUpgradeConfiguration();
        } catch { revert InvalidUpgradeConfiguration(); }
        try RevenueRouterV2(newImplementation).vault() returns (ICurationVaultV3 newVault) {
            if (address(newVault) != address(vault)) revert InvalidUpgradeConfiguration();
        } catch { revert InvalidUpgradeConfiguration(); }
    }

    function settlementNonce(bytes32 postId, bytes32 paywallKey, bytes32 purchaseId, bytes32 checkoutId, address creator, address payer, uint256 value, uint256 validAfter, uint256 validBefore) public view returns (bytes32) {
        return keccak256(abi.encode(
            SETTLEMENT_NONCE_TYPEHASH,
            block.chainid,
            address(this),
            address(token),
            postId,
            paywallKey,
            purchaseId,
            checkoutId,
            creator,
            payer,
            value,
            validAfter,
            validBefore
        ));
    }

    function settle(bytes32 postId, bytes32 paywallKey, bytes32 purchaseId, bytes32 checkoutId, address creator, Authorization calldata auth) external onlyFacilitator whenNotPaused nonReentrant {
        SettlementInput memory input = SettlementInput(postId, paywallKey, purchaseId, checkoutId, creator, 0, 0, 0, false);
        _settle(input, auth);
    }

    function _settle(SettlementInput memory input, Authorization calldata auth) private {
        if (input.postId == bytes32(0) || input.paywallKey == bytes32(0) || input.purchaseId == bytes32(0) || input.checkoutId == bytes32(0)) revert InvalidId();
        if (input.creator == address(0) || auth.from == address(0)) revert ZeroAddress();
        if (auth.value == 0) revert ZeroValue();
        if (block.timestamp <= auth.validAfter) revert AuthorizationNotYetValid();
        if (block.timestamp >= auth.validBefore) revert AuthorizationExpired();
        RevenueRouterV2Storage storage $ = _getStorage();
        if ($.usedPurchaseIds[input.purchaseId]) revert PurchaseAlreadySettled();
        if (auth.nonce != settlementNonce(input.postId, input.paywallKey, input.purchaseId, input.checkoutId, input.creator, auth.from, auth.value, auth.validAfter, auth.validBefore)) revert InvalidSettlementNonce();

        address registeredCreator = vault.creatorOf(input.postId);
        if (registeredCreator != address(0) && registeredCreator != input.creator) revert CreatorMismatch();
        input.curationActive = registeredCreator != address(0) && vault.hasActiveStake(input.postId);
        $.usedPurchaseIds[input.purchaseId] = true;
        vault.consumeCheckoutId(input.checkoutId);

        uint256 beforeBalance = token.balanceOf(address(this));
        uint256 payerBefore = token.balanceOf(auth.from);
        IERC3009V2(address(token)).receiveWithAuthorization(auth.from, address(this), auth.value, auth.validAfter, auth.validBefore, auth.nonce, auth.v, auth.r, auth.s);
        if (token.balanceOf(address(this)) - beforeBalance != auth.value || payerBefore - token.balanceOf(auth.from) != auth.value) revert InexactTransfer();

        input.curatorAmount = Math.mulDiv(auth.value, CURATOR_BPS, BPS);
        input.creatorAmount = Math.mulDiv(auth.value, CREATOR_BPS, BPS);
        input.treasuryAmount = auth.value - input.creatorAmount - input.curatorAmount;

        if (input.creatorAmount != 0) _sendExact(input.creator, input.creatorAmount);
        if (input.curatorAmount != 0) {
            token.forceApprove(address(vault), input.curatorAmount);
        }
        vault.notifyRevenue(input.postId, input.creator, input.curatorAmount);
        if (input.curatorAmount != 0) token.forceApprove(address(vault), 0);
        if (input.treasuryAmount != 0) _sendExact($.treasury, input.treasuryAmount);
        _emitSettled(input, auth);
    }

    function _emitSettled(SettlementInput memory input, Authorization calldata auth) private {
        emit Settled(input.postId, input.paywallKey, auth.from, input.purchaseId, input.checkoutId, address(token), input.creator, auth.value, input.creatorAmount, input.curatorAmount, input.treasuryAmount, input.curationActive);

    }

    function _sendExact(address to, uint256 amount) private {
        uint256 beforeBalance = token.balanceOf(to);
        uint256 routerBefore = token.balanceOf(address(this));
        token.safeTransfer(to, amount);
        if (token.balanceOf(to) - beforeBalance != amount || routerBefore - token.balanceOf(address(this)) != amount) revert InexactTransfer();
    }

    function _getStorage() private pure returns (RevenueRouterV2Storage storage $) {
        assembly { $.slot := REVENUE_ROUTER_V2_STORAGE_LOCATION }
    }
}
