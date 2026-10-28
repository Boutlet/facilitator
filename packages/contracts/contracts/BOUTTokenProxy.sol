// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// @notice ERC-1967 proxy initialized atomically with BOUTToken.initialize.
/// @dev All application integrations use this address, never the implementation.
contract BOUTTokenProxy is ERC1967Proxy {
    error MissingInitializationData();
    error InvalidInitializationData();

    bytes4 private constant INITIALIZE_SELECTOR = bytes4(keccak256("initialize(address,address,uint256)"));

    constructor(address implementation, bytes memory initializationData)
        ERC1967Proxy(implementation, _checkedInitializationData(initializationData))
    {}

    /// @dev Validate before the base constructor can delegatecall. Merely passing
    ///      non-empty view calldata would otherwise leave proxy ownership unset.
    function _checkedInitializationData(bytes memory initializationData) private pure returns (bytes memory) {
        if (initializationData.length == 0) revert MissingInitializationData();
        if (initializationData.length != 100 || bytes4(initializationData) != INITIALIZE_SELECTOR) {
            revert InvalidInitializationData();
        }
        return initializationData;
    }
}
