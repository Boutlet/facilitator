// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {ERC20AuthorizationUpgradeable} from "../extensions/ERC20AuthorizationUpgradeable.sol";

/// @dev Test-only legacy token with the same token storage namespace but no
///      ERC-5805 checkpoints. Layout compatibility cannot migrate its history.
contract BOUTLegacyNoVotesTest is
    ERC20AuthorizationUpgradeable,
    Ownable2StepUpgradeable,
    PausableUpgradeable,
    UUPSUpgradeable
{
    /// @custom:storage-location erc7201:boutlet.storage.BOUTToken
    struct BOUTTokenStorage {
        address gateway;
        address guardian;
        uint256 issuanceLimit;
        uint256 totalMinted;
    }

    bytes32 private constant STORAGE_LOCATION =
        0xb621ca36efe7416803bab451221ec6a57d1f19b267ed46f5f738b3503bc19f00;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address initialOwner, address initialGuardian, uint256 limit) external initializer {
        __ERC20_init("BOUT", "BOUT");
        __ERC20Permit_init("BOUT");
        __Ownable_init(initialOwner);
        __Ownable2Step_init();
        __Pausable_init();
        BOUTTokenStorage storage data = _tokenStorage();
        data.guardian = initialGuardian;
        data.issuanceLimit = limit;
    }

    function mintForTest(address recipient, uint256 amount) external onlyOwner {
        _tokenStorage().totalMinted += amount;
        _mint(recipient, amount);
    }

    function _tokenStorage() private pure returns (BOUTTokenStorage storage data) {
        assembly ("memory-safe") {
            data.slot := STORAGE_LOCATION
        }
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}
}
