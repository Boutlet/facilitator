// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// @notice UUPS gateway proxy. Constructor calldata MUST initialize the proxy.
contract RewardClaimGatewayProxy is ERC1967Proxy {
    error MissingInitializationData();
    error InvalidInitializationData();

    bytes4 private constant INITIALIZE_SELECTOR = bytes4(keccak256("initialize(address,address,address,address)"));

    constructor(address implementation, bytes memory initializationData)
        ERC1967Proxy(implementation, _checkedInitializationData(initializationData))
    {}

    /// @dev Validate before any delegatecall, including non-empty view calldata
    ///      that would succeed without setting ownership or signer configuration.
    function _checkedInitializationData(bytes memory initializationData) private pure returns (bytes memory) {
        if (initializationData.length == 0) revert MissingInitializationData();
        if (initializationData.length != 132 || bytes4(initializationData) != INITIALIZE_SELECTOR) {
            revert InvalidInitializationData();
        }
        return initializationData;
    }
}
