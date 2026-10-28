// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Governor} from "@openzeppelin/contracts/governance/Governor.sol";
import {GovernorSettings} from "@openzeppelin/contracts/governance/extensions/GovernorSettings.sol";
import {GovernorCountingSimple} from "@openzeppelin/contracts/governance/extensions/GovernorCountingSimple.sol";
import {GovernorVotes} from "@openzeppelin/contracts/governance/extensions/GovernorVotes.sol";
import {GovernorVotesQuorumFraction} from "@openzeppelin/contracts/governance/extensions/GovernorVotesQuorumFraction.sol";
import {GovernorTimelockControl} from "@openzeppelin/contracts/governance/extensions/GovernorTimelockControl.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";
import {IERC6372} from "@openzeppelin/contracts/interfaces/IERC6372.sol";
import {BOUTTimelock} from "./BOUTTimelock.sol";

/// @title BOUT holder governance
/// @notice Snapshot voting followed by a delayed Timelock execution.
/// @dev This Governor is not upgradeable and has no privileged owner. Parameters
///      can change only through successful proposals executed by its Timelock.
///      Token units use 18 decimals; delay and period use the token's block clock.
contract BOUTGovernor is
    Governor,
    GovernorSettings,
    GovernorCountingSimple,
    GovernorVotes,
    GovernorVotesQuorumFraction,
    GovernorTimelockControl
{
    bytes32 private immutable _timelockRuntimeCodeHash = keccak256(type(BOUTTimelock).runtimeCode);

    error InvalidGovernanceConfiguration();
    error InvalidGovernanceContract();
    error UnsupportedVotingClock();
    error InvalidTimelockRoles();

    constructor(
        IVotes votingToken,
        TimelockController executionTimelock,
        uint48 votingDelayBlocks,
        uint32 votingPeriodBlocks,
        uint256 proposalThresholdAtomic,
        uint256 quorumNumeratorPercent
    )
        Governor("Boutlet Governor")
        GovernorSettings(votingDelayBlocks, votingPeriodBlocks, proposalThresholdAtomic)
        GovernorVotes(votingToken)
        GovernorVotesQuorumFraction(quorumNumeratorPercent)
        GovernorTimelockControl(executionTimelock)
    {
        if (
            votingDelayBlocks == 0 || votingPeriodBlocks == 0 || proposalThresholdAtomic == 0 ||
            quorumNumeratorPercent == 0 || quorumNumeratorPercent > 100
        ) revert InvalidGovernanceConfiguration();
        if (address(votingToken).code.length == 0) revert InvalidGovernanceContract();
        _validateTimelock(executionTimelock);
        if (
            keccak256(bytes(IERC6372(address(votingToken)).CLOCK_MODE())) !=
            keccak256("mode=blocknumber&from=default")
        ) revert UnsupportedVotingClock();
    }

    function votingDelay() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.votingDelay();
    }

    function votingPeriod() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.votingPeriod();
    }

    function quorum(uint256 timepoint) public view override(Governor, GovernorVotesQuorumFraction) returns (uint256) {
        return super.quorum(timepoint);
    }

    function proposalThreshold() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.proposalThreshold();
    }

    function state(uint256 proposalId) public view override(Governor, GovernorTimelockControl) returns (ProposalState) {
        return super.state(proposalId);
    }

    /// @notice Exposes execution without off-chain assumptions about enum ordinals.
    function isProposalExecuted(uint256 proposalId) external view returns (bool) {
        return state(proposalId) == ProposalState.Executed;
    }

    function proposalNeedsQueuing(uint256 proposalId) public view override(Governor, GovernorTimelockControl) returns (bool) {
        return super.proposalNeedsQueuing(proposalId);
    }

    /// @notice Timelock migration remains subject to successful governance.
    /// @dev Call the parent's authorization exactly once; an invalid destination
    ///      reverts its update and the complete proposal execution atomically.
    function updateTimelock(TimelockController newTimelock) public override {
        super.updateTimelock(newTimelock);
        _validateTimelock(newTimelock);
        BOUTTimelock candidate = BOUTTimelock(payable(address(newTimelock)));
        if (
            !candidate.governanceSealed() || candidate.governanceGovernor() != address(this) ||
            !_onlyRoleMember(candidate, candidate.PROPOSER_ROLE(), address(this)) ||
            !_onlyRoleMember(candidate, candidate.CANCELLER_ROLE(), address(this)) ||
            !_onlyRoleMember(candidate, candidate.DEFAULT_ADMIN_ROLE(), address(candidate)) ||
            !_onlyRoleMember(candidate, candidate.EXECUTOR_ROLE(), address(0))
        ) revert InvalidTimelockRoles();
    }

    function _onlyRoleMember(BOUTTimelock candidate, bytes32 role, address member) private view returns (bool) {
        return candidate.getRoleMemberCount(role) == 1 && candidate.hasRole(role, member);
    }

    function _validateTimelock(TimelockController candidate) private view {
        if (address(candidate).code.length == 0) revert InvalidGovernanceContract();
        uint256 delay = candidate.getMinDelay();
        if (delay == 0 || block.timestamp > type(uint48).max || delay > type(uint48).max - block.timestamp) {
            revert InvalidGovernanceConfiguration();
        }
        // Restrict migration to this audited Timelock implementation. Checking
        // getters alone would allow a candidate to lie about its role policy.
        if (address(candidate).codehash != _timelockRuntimeCodeHash) revert InvalidGovernanceContract();
    }

    function _setVotingDelay(uint48 newVotingDelay) internal override {
        if (newVotingDelay == 0) revert InvalidGovernanceConfiguration();
        super._setVotingDelay(newVotingDelay);
    }

    function _setProposalThreshold(uint256 newProposalThreshold) internal override {
        if (newProposalThreshold == 0) revert InvalidGovernanceConfiguration();
        super._setProposalThreshold(newProposalThreshold);
    }

    function _updateQuorumNumerator(uint256 newQuorumNumerator) internal override {
        if (newQuorumNumerator == 0) revert InvalidGovernanceConfiguration();
        super._updateQuorumNumerator(newQuorumNumerator);
    }

    function _queueOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint48) {
        return super._queueOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _executeOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) {
        super._executeOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _cancel(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint256) {
        return super._cancel(targets, values, calldatas, descriptionHash);
    }

    function _executor() internal view override(Governor, GovernorTimelockControl) returns (address) {
        return super._executor();
    }
}
