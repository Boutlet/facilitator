// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";

import {BOUTToken} from "./BOUTToken.sol";
import {BOUTTokenProxy} from "./BOUTTokenProxy.sol";
import {BOUTGovernor} from "./BOUTGovernor.sol";
import {BOUTTimelock} from "./BOUTTimelock.sol";
import {BOUTGovernanceBootstrap} from "./BOUTGovernanceBootstrap.sol";

contract BOUTGovernanceBootstrapTest is Test {
    uint48 private constant VOTING_DELAY = 1;
    uint32 private constant VOTING_PERIOD = 10;
    uint256 private constant THRESHOLD = 1e18;
    uint256 private constant QUORUM_PERCENT = 4;
    uint256 private constant TIMELOCK_DELAY = 1 days;

    address private tokenOwner = makeAddr("bootstrap-token-owner");
    address private guardian = makeAddr("bootstrap-token-guardian");
    address private attacker = makeAddr("bootstrap-attacker");

    BOUTToken private token;
    BOUTGovernanceBootstrap private bootstrap;
    BOUTGovernor private governor;
    BOUTTimelock private timelock;

    function setUp() public {
        BOUTToken implementation = new BOUTToken();
        token = BOUTToken(address(new BOUTTokenProxy(
            address(implementation),
            abi.encodeCall(BOUTToken.initialize, (tokenOwner, guardian, 1_000_000e18))
        )));
        bootstrap = _deployBootstrap();
        governor = bootstrap.governor();
        timelock = bootstrap.timelock();
    }

    function test_AtomicBootstrapBindsExactTokenGovernorAndTimelock() public view {
        assertEq(address(bootstrap.token()), address(token));
        assertEq(address(governor.token()), address(token));
        assertEq(governor.timelock(), address(timelock));
        assertEq(timelock.getMinDelay(), TIMELOCK_DELAY);
        assertEq(governor.votingDelay(), VOTING_DELAY);
        assertEq(governor.votingPeriod(), VOTING_PERIOD);
        assertEq(governor.proposalThreshold(), THRESHOLD);
        assertEq(governor.quorumNumerator(), QUORUM_PERCENT);
        assertEq(governor.clock(), token.clock());
        assertEq(governor.CLOCK_MODE(), token.CLOCK_MODE());
        assertEq(bootstrap.configHash(), keccak256(abi.encode(
            block.chainid, address(token), VOTING_DELAY, VOTING_PERIOD,
            THRESHOLD, QUORUM_PERCENT, TIMELOCK_DELAY
        )));
    }

    function test_OnlyGovernorReceivesSchedulingAndCancellationRoles() public view {
        bytes32 proposer = timelock.PROPOSER_ROLE();
        bytes32 canceller = timelock.CANCELLER_ROLE();
        assertTrue(timelock.hasRole(proposer, address(governor)));
        assertTrue(timelock.hasRole(canceller, address(governor)));

        address[5] memory unprivileged = [address(0), address(this), address(bootstrap), tokenOwner, attacker];
        for (uint256 i; i < unprivileged.length; ++i) {
            assertFalse(timelock.hasRole(proposer, unprivileged[i]));
            assertFalse(timelock.hasRole(canceller, unprivileged[i]));
        }
    }

    function test_BootstrapAndDeployerRetainNoAdminRole() public view {
        bytes32 admin = timelock.DEFAULT_ADMIN_ROLE();
        assertTrue(timelock.hasRole(admin, address(timelock)));
        assertFalse(timelock.hasRole(admin, address(bootstrap)));
        assertFalse(timelock.hasRole(admin, address(this)));
        assertFalse(timelock.hasRole(admin, tokenOwner));
        assertFalse(timelock.hasRole(admin, address(governor)));
        assertTrue(timelock.hasRole(timelock.EXECUTOR_ROLE(), address(0)));
    }

    function test_BootstrapAndDeployerCannotGrantRolesOrScheduleAfterConstruction() public {
        bytes32 proposer = timelock.PROPOSER_ROLE();
        vm.expectRevert();
        timelock.grantRole(proposer, attacker);
        vm.prank(address(bootstrap));
        vm.expectRevert();
        timelock.grantRole(proposer, attacker);

        vm.expectRevert();
        timelock.schedule(address(token), 0, bytes(""), bytes32(0), bytes32(0), TIMELOCK_DELAY);
        vm.prank(address(bootstrap));
        vm.expectRevert();
        timelock.schedule(address(token), 0, bytes(""), bytes32(0), bytes32(0), TIMELOCK_DELAY);
    }

    function test_BootstrapRuntimeHasNoArbitraryCallOrMutableSetupEntryPoint() public {
        bytes memory payload = abi.encodeWithSignature("grantRole(bytes32,address)", timelock.PROPOSER_ROLE(), attacker);
        (bool succeeded,) = address(bootstrap).call(payload);
        assertFalse(succeeded);
        assertFalse(timelock.hasRole(timelock.PROPOSER_ROLE(), attacker));
    }

    function test_OpenExecutorCannotExecuteAnUnscheduledOperation() public {
        vm.prank(attacker);
        vm.expectRevert();
        timelock.execute(address(token), 0, bytes(""), bytes32(0), bytes32(0));
    }

    function test_AtomicSetupDoesNotPrequeueAnyOperationsOrTakeTokenOwnership() public {
        vm.recordLogs();
        BOUTGovernanceBootstrap fresh = _deployBootstrap();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 callScheduled = keccak256("CallScheduled(bytes32,uint256,address,uint256,bytes,bytes32,uint256)");
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(fresh.timelock()) && logs[i].topics.length > 0) {
                assertNotEq(logs[i].topics[0], callScheduled);
            }
        }
        assertEq(token.owner(), tokenOwner);
        assertEq(token.pendingOwner(), address(0));
        assertEq(token.totalSupply(), 0);
    }

    function test_RejectsMissingVotingTokenCode() public {
        vm.expectRevert(BOUTGovernanceBootstrap.InvalidVotingToken.selector);
        new BOUTGovernanceBootstrap(IVotes(address(0)), VOTING_DELAY, VOTING_PERIOD, THRESHOLD, QUORUM_PERCENT, TIMELOCK_DELAY);
        vm.expectRevert(BOUTGovernanceBootstrap.InvalidVotingToken.selector);
        new BOUTGovernanceBootstrap(IVotes(attacker), VOTING_DELAY, VOTING_PERIOD, THRESHOLD, QUORUM_PERCENT, TIMELOCK_DELAY);
    }

    function test_InvalidGovernorConfigurationRevertsTheWholeBootstrap() public {
        vm.expectRevert();
        new BOUTGovernanceBootstrap(IVotes(address(token)), 0, VOTING_PERIOD, THRESHOLD, QUORUM_PERCENT, TIMELOCK_DELAY);
        vm.expectRevert();
        new BOUTGovernanceBootstrap(IVotes(address(token)), VOTING_DELAY, VOTING_PERIOD, THRESHOLD, 0, TIMELOCK_DELAY);
        vm.expectRevert();
        new BOUTGovernanceBootstrap(IVotes(address(token)), VOTING_DELAY, VOTING_PERIOD, THRESHOLD, QUORUM_PERCENT, 0);
    }

    function _deployBootstrap() private returns (BOUTGovernanceBootstrap) {
        return new BOUTGovernanceBootstrap(
            IVotes(address(token)), VOTING_DELAY, VOTING_PERIOD,
            THRESHOLD, QUORUM_PERCENT, TIMELOCK_DELAY
        );
    }
}
