// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {ERC20AuthorizationUpgradeable} from "../extensions/ERC20AuthorizationUpgradeable.sol";

/// @dev Test-only incompatible upgrade: changes the permanent gateway from
///      address to uint256 in the exact V1 storage namespace.
contract BOUTTokenIncompatibleLayoutTest is
    ERC20AuthorizationUpgradeable,
    Ownable2StepUpgradeable,
    PausableUpgradeable,
    UUPSUpgradeable
{
    /// @custom:storage-location erc7201:boutlet.storage.BOUTToken
    struct BOUTTokenStorage {
        uint256 gateway;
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

    function initialize(address initialOwner, address initialGuardian, uint256 initialIssuanceLimit) external initializer {
        __ERC20_init("BOUT", "BOUT");
        __ERC20Permit_init("BOUT");
        __Ownable_init(initialOwner);
        __Ownable2Step_init();
        __Pausable_init();
        BOUTTokenStorage storage state = _tokenStorage();
        state.guardian = initialGuardian;
        state.issuanceLimit = initialIssuanceLimit;
    }

    function gateway() external view returns (uint256) {
        return _tokenStorage().gateway;
    }

    function _tokenStorage() private pure returns (BOUTTokenStorage storage state) {
        assembly ("memory-safe") {
            state.slot := STORAGE_LOCATION
        }
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}
}
