// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {AccessControlEnumerable} from "@openzeppelin/contracts/access/extensions/AccessControlEnumerable.sol";

/// @title BOUT governance execution delay
/// @notice Bootstrap grants one Governor proposer and canceller roles, then
///         seals the role set permanently. Only approved votes can schedule work.
/// @dev Zero-address executor opens execution of already-approved, ready
///      operations; it never grants proposal or scheduling authority.
contract BOUTTimelock is TimelockController, AccessControlEnumerable {
    address public governanceGovernor;
    bool public governanceSealed;

    error InvalidTimelockDelay();
    error InvalidBootstrapAdmin();
    error InvalidGovernanceRoles();
    error GovernanceRolesSealed();
    error GovernanceNotSealed();

    event GovernanceRolesFinalized(address indexed governor);

    constructor(uint256 minDelaySeconds, address bootstrapAdmin)
        TimelockController(
            _checkedDelay(minDelaySeconds),
            new address[](0),
            _openExecutors(),
            _checkedAdmin(bootstrapAdmin)
        )
    {}

    /// @notice Permanently binds scheduling and cancellation to one Governor.
    /// @dev The bootstrap admin must first grant both Governor roles. Sealing
    ///      verifies every privileged role member, removes the temporary admin,
    ///      and disallows all later grants, revocations, or renunciations. A new
    ///      Timelock must be deployed and approved to change this execution set.
    function sealGovernance(address governor) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (governanceSealed) revert GovernanceRolesSealed();
        if (
            governor.code.length == 0 ||
            !_onlyMember(PROPOSER_ROLE, governor) ||
            !_onlyMember(CANCELLER_ROLE, governor) ||
            !_onlyMember(EXECUTOR_ROLE, address(0)) ||
            getRoleMemberCount(DEFAULT_ADMIN_ROLE) != 2 ||
            !hasRole(DEFAULT_ADMIN_ROLE, address(this)) ||
            _msgSender() == address(this)
        ) revert InvalidGovernanceRoles();

        _revokeRole(DEFAULT_ADMIN_ROLE, _msgSender());
        governanceGovernor = governor;
        governanceSealed = true;
        emit GovernanceRolesFinalized(governor);
    }

    /// @dev Prevent a temporary setup proposer from leaving a hidden operation
    ///      queued before roles are sealed and a migration is approved.
    function schedule(
        address target,
        uint256 value,
        bytes calldata data,
        bytes32 predecessor,
        bytes32 salt,
        uint256 delay
    ) public override {
        if (!governanceSealed) revert GovernanceNotSealed();
        super.schedule(target, value, data, predecessor, salt, delay);
    }

    function scheduleBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt,
        uint256 delay
    ) public override {
        if (!governanceSealed) revert GovernanceNotSealed();
        super.scheduleBatch(targets, values, payloads, predecessor, salt, delay);
    }

    function updateDelay(uint256 newDelay) public override {
        super.updateDelay(_checkedDelay(newDelay));
    }

    function supportsInterface(bytes4 interfaceId)
        public view override(TimelockController, AccessControlEnumerable) returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }

    function _grantRole(bytes32 role, address account)
        internal override(AccessControl, AccessControlEnumerable) returns (bool)
    {
        if (governanceSealed) revert GovernanceRolesSealed();
        return super._grantRole(role, account);
    }

    function _revokeRole(bytes32 role, address account)
        internal override(AccessControl, AccessControlEnumerable) returns (bool)
    {
        if (governanceSealed) revert GovernanceRolesSealed();
        return super._revokeRole(role, account);
    }

    function _onlyMember(bytes32 role, address account) private view returns (bool) {
        return getRoleMemberCount(role) == 1 && hasRole(role, account);
    }

    function _checkedDelay(uint256 delay) private view returns (uint256) {
        // Governor proposal execution ETA is stored as uint48 Unix seconds.
        if (delay == 0 || block.timestamp > type(uint48).max || delay > type(uint48).max - block.timestamp) {
            revert InvalidTimelockDelay();
        }
        return delay;
    }

    function _checkedAdmin(address admin) private view returns (address) {
        if (admin == address(0) || admin == address(this)) revert InvalidBootstrapAdmin();
        return admin;
    }

    function _openExecutors() private pure returns (address[] memory executors) {
        executors = new address[](1);
        executors[0] = address(0);
    }
}
