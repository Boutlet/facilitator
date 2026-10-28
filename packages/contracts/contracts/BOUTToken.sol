// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import {ERC20BurnableUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20BurnableUpgradeable.sol";
import {ERC20PermitUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20PermitUpgradeable.sol";
import {ERC20VotesUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20VotesUpgradeable.sol";
import {NoncesUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/NoncesUpgradeable.sol";

import {ERC20AuthorizationUpgradeable} from "./extensions/ERC20AuthorizationUpgradeable.sol";

interface IBOUTRewardGateway {
    function token() external view returns (address);
}

/// @title BOUTToken
/// @notice Freely transferable, burnable BOUT with signature approvals, transfers and delegated vote history.
/// @dev The single permanent reward Gateway proxy is the only mint authority.
///      Upgrades must preserve its address, all nonce state, and lifetime issuance.
contract BOUTToken is
    ERC20AuthorizationUpgradeable,
    ERC20BurnableUpgradeable,
    ERC20VotesUpgradeable,
    Ownable2StepUpgradeable,
    PausableUpgradeable,
    UUPSUpgradeable
{
    /// @notice ERC-5805 checkpoints use uint208. Lifetime issuance is bounded to this safe supply as well.
    uint256 public constant MAX_VOTING_SUPPLY = type(uint208).max;

    /// @custom:storage-location erc7201:boutlet.storage.BOUTToken
    struct BOUTTokenStorage {
        address gateway;
        address guardian;
        uint256 issuanceLimit;
        uint256 totalMinted;
    }

    bytes32 private constant BOUT_TOKEN_STORAGE_LOCATION =
        0xb621ca36efe7416803bab451221ec6a57d1f19b267ed46f5f738b3503bc19f00;

    error UnauthorizedGateway();
    error GatewayAlreadyInitialized();
    error InvalidGateway();
    error InvalidMintRecipient();
    error InvalidMintAmount();
    error IssuanceLimitExceeded();
    error IssuanceLimitBelowMinted();
    error IssuanceLimitExceedsVotesSupplyCap(uint256 requested, uint256 maximum);
    error InvalidGuardian();
    error UnauthorizedGuardian();

    event GatewayInitialized(address indexed gateway);
    event GuardianUpdated(address indexed previousGuardian, address indexed newGuardian);
    event IssuanceLimitUpdated(uint256 previousLimit, uint256 newLimit);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Initializes a zero-supply BOUT proxy; must be called in its constructor.
    /// @param initialIssuanceLimit Cumulative issuance ceiling in atomic BOUT; zero disables issuance.
    function initialize(
        address initialOwner,
        address initialGuardian,
        uint256 initialIssuanceLimit
    ) external initializer {
        if (initialGuardian == address(0)) revert InvalidGuardian();
        if (initialIssuanceLimit > MAX_VOTING_SUPPLY) {
            revert IssuanceLimitExceedsVotesSupplyCap(initialIssuanceLimit, MAX_VOTING_SUPPLY);
        }
        __ERC20_init("BOUT", "BOUT");
        __ERC20Permit_init("BOUT");
        __ERC20Burnable_init();
        __ERC20Votes_init();
        __Ownable_init(initialOwner);
        __Ownable2Step_init();
        __Pausable_init();

        BOUTTokenStorage storage $ = _getBOUTTokenStorage();
        $.guardian = initialGuardian;
        $.issuanceLimit = initialIssuanceLimit;
        emit GuardianUpdated(address(0), initialGuardian);
        emit IssuanceLimitUpdated(0, initialIssuanceLimit);
    }

    /// @notice Permanently binds the only mint authority to the configured Gateway proxy.
    /// @dev There is deliberately no minter grant, replacement, or generic admin mint function.
    function initializeGateway(address gateway_) external onlyOwner {
        BOUTTokenStorage storage $ = _getBOUTTokenStorage();
        if ($.gateway != address(0)) revert GatewayAlreadyInitialized();
        if (gateway_ == address(this) || gateway_.code.length == 0) revert InvalidGateway();
        try IBOUTRewardGateway(gateway_).token() returns (address configuredToken) {
            if (configuredToken != address(this)) revert InvalidGateway();
        } catch {
            revert InvalidGateway();
        }
        $.gateway = gateway_;
        emit GatewayInitialized(gateway_);
    }

    /// @notice Mints a reward after the Gateway atomically consumes its permanent payout ID.
    function mintReward(address recipient, uint256 amount) external {
        BOUTTokenStorage storage $ = _getBOUTTokenStorage();
        if (_msgSender() != $.gateway) revert UnauthorizedGateway();
        if (recipient == address(0) || recipient == address(this) || recipient == $.gateway) {
            revert InvalidMintRecipient();
        }
        if (amount == 0) revert InvalidMintAmount();
        if (amount > $.issuanceLimit - $.totalMinted) revert IssuanceLimitExceeded();

        $.totalMinted += amount;
        _mint(recipient, amount);
    }

    function gateway() public view returns (address) {
        return _getBOUTTokenStorage().gateway;
    }

    function guardian() public view returns (address) {
        return _getBOUTTokenStorage().guardian;
    }

    function issuanceLimit() public view returns (uint256) {
        return _getBOUTTokenStorage().issuanceLimit;
    }

    function totalMinted() public view returns (uint256) {
        return _getBOUTTokenStorage().totalMinted;
    }

    /// @notice Changes the issuance ceiling without resetting lifetime issuance.
    function setIssuanceLimit(uint256 newLimit) external onlyOwner {
        BOUTTokenStorage storage $ = _getBOUTTokenStorage();
        if (newLimit < $.totalMinted) revert IssuanceLimitBelowMinted();
        if (newLimit > MAX_VOTING_SUPPLY) {
            revert IssuanceLimitExceedsVotesSupplyCap(newLimit, MAX_VOTING_SUPPLY);
        }
        uint256 previous = $.issuanceLimit;
        $.issuanceLimit = newLimit;
        emit IssuanceLimitUpdated(previous, newLimit);
    }

    function setGuardian(address newGuardian) external onlyOwner {
        if (newGuardian == address(0)) revert InvalidGuardian();
        BOUTTokenStorage storage $ = _getBOUTTokenStorage();
        address previous = $.guardian;
        $.guardian = newGuardian;
        emit GuardianUpdated(previous, newGuardian);
    }

    /// @notice Emergency stop for minting and transfers; approvals and cancellations remain available.
    function pause() external {
        if (_msgSender() != owner() && _msgSender() != guardian()) revert UnauthorizedGuardian();
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @dev Mint, transfer, authorized transfer and burn all share the same pause
    ///      gate and ERC-5805 checkpoint accounting. Burning never changes totalMinted.
    function _update(address from, address to, uint256 value)
        internal override(ERC20Upgradeable, ERC20VotesUpgradeable) whenNotPaused
    {
        super._update(from, to, value);
    }

    /// @notice ERC-2612 Permit (both overloads) and delegateBySig intentionally
    ///         share the OpenZeppelin sequential nonce. ERC-3009 nonces remain separate.
    function nonces(address holder)
        public view override(ERC20PermitUpgradeable, NoncesUpgradeable) returns (uint256)
    {
        return super.nonces(holder);
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}

    function _getBOUTTokenStorage() private pure returns (BOUTTokenStorage storage $) {
        assembly ("memory-safe") {
            $.slot := BOUT_TOKEN_STORAGE_LOCATION
        }
    }
}
