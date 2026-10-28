// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";

import {BOUTGovernor} from "./BOUTGovernor.sol";
import {BOUTTimelock} from "./BOUTTimelock.sol";

/// @title Atomic BOUT governance bootstrap
/// @notice Creates and connects the Governor and Timelock in one transaction.
/// @dev The temporary setup admin is this constructor, never the transaction
///      sender. Before construction returns, that role is removed and the role set is permanently sealed. There is
///      no externally callable setup window and the runtime exposes getters only.
///      This does not transfer ownership of the existing token or Claim Gateway.
contract BOUTGovernanceBootstrap {
    IVotes public immutable token;
    BOUTGovernor public immutable governor;
    BOUTTimelock public immutable timelock;
    bytes32 public immutable configHash;

    error InvalidVotingToken();

    event GovernanceBootstrapped(
        address indexed token,
        address indexed governor,
        address indexed timelock,
        bytes32 configHash
    );

    constructor(
        IVotes votingToken,
        uint48 votingDelayBlocks,
        uint32 votingPeriodBlocks,
        uint256 proposalThresholdAtomic,
        uint256 quorumNumeratorPercent,
        uint256 minDelaySeconds
    ) {
        if (address(votingToken).code.length == 0) revert InvalidVotingToken();

        BOUTTimelock executionTimelock = new BOUTTimelock(minDelaySeconds, address(this));
        BOUTGovernor holderGovernor = new BOUTGovernor(
            votingToken,
            executionTimelock,
            votingDelayBlocks,
            votingPeriodBlocks,
            proposalThresholdAtomic,
            quorumNumeratorPercent
        );

        executionTimelock.grantRole(executionTimelock.PROPOSER_ROLE(), address(holderGovernor));
        executionTimelock.grantRole(executionTimelock.CANCELLER_ROLE(), address(holderGovernor));
        executionTimelock.sealGovernance(address(holderGovernor));

        token = votingToken;
        governor = holderGovernor;
        timelock = executionTimelock;
        configHash = keccak256(abi.encode(
            block.chainid,
            address(votingToken),
            votingDelayBlocks,
            votingPeriodBlocks,
            proposalThresholdAtomic,
            quorumNumeratorPercent,
            minDelaySeconds
        ));

        emit GovernanceBootstrapped(address(votingToken), address(holderGovernor), address(executionTimelock), configHash);
    }
}
