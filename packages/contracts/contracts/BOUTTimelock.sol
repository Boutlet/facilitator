// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/// @title BOUT governance execution delay
/// @notice Starts without proposers. Bootstrap must grant the Governor proposer
///         and canceller roles, then renounce its temporary admin role.
/// @dev Zero-address executor opens execution of already-approved, ready
///      operations; it never grants proposal or scheduling authority.
contract BOUTTimelock is TimelockController {
    error InvalidTimelockDelay();
    error InvalidBootstrapAdmin();

    constructor(uint256 minDelaySeconds, address bootstrapAdmin)
        TimelockController(
            _checkedDelay(minDelaySeconds),
            new address[](0),
            _openExecutors(),
            _checkedAdmin(bootstrapAdmin)
        )
    {}

    function updateDelay(uint256 newDelay) public override {
        super.updateDelay(_checkedDelay(newDelay));
    }

    function _checkedDelay(uint256 delay) private view returns (uint256) {
        // Governor proposal execution ETA is stored as uint48 Unix seconds.
        if (delay == 0 || block.timestamp > type(uint48).max || delay > type(uint48).max - block.timestamp) {
            revert InvalidTimelockDelay();
        }
        return delay;
    }

    function _checkedAdmin(address admin) private pure returns (address) {
        if (admin == address(0)) revert InvalidBootstrapAdmin();
        return admin;
    }

    function _openExecutors() private pure returns (address[] memory executors) {
        executors = new address[](1);
        executors[0] = address(0);
    }
}
