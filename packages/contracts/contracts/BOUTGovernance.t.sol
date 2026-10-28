// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";
import {IGovernor} from "@openzeppelin/contracts/governance/IGovernor.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {BOUTFixture} from "./BOUTSystem.t.sol";
import {BOUTToken} from "./BOUTToken.sol";
import {RewardClaimGateway} from "./RewardClaimGateway.sol";
import {BOUTGovernor} from "./BOUTGovernor.sol";
import {BOUTTimelock} from "./BOUTTimelock.sol";
import {BOUTSignatureWallet} from "./mocks/BOUTTestMocks.sol";

contract BOUTWrongClockFixture {
    function clock() external view returns (uint48) {
        return uint48(block.timestamp);
    }

    function CLOCK_MODE() external pure returns (string memory) {
        return "mode=timestamp";
    }
}

contract BOUTGovernanceTest is BOUTFixture {
    uint48 private constant VOTING_DELAY = 2;
    uint32 private constant VOTING_PERIOD = 10;
    uint256 private constant PROPOSAL_THRESHOLD = 10 ether;
    uint256 private constant QUORUM_PERCENT = 10;
    uint256 private constant EXECUTION_DELAY = 60;
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    BOUTGovernor private governor;
    BOUTTimelock private timelock;
    address private carol = makeAddr("governanceCarol");

    struct Proposal {
        address[] targets;
        uint256[] values;
        bytes[] calldatas;
        string description;
        uint256 id;
    }

    function setUp() public override {
        super.setUp();
        vm.roll(100);
        _claim(_authorization(keccak256("governance-bootstrap-reward"), 100 ether));
        _mint(bob, 60 ether);
        _mint(carol, 40 ether);
        vm.prank(alice);
        token.delegate(alice);
        vm.prank(bob);
        token.delegate(bob);
        vm.prank(carol);
        token.delegate(carol);
        vm.roll(101);

        timelock = new BOUTTimelock(EXECUTION_DELAY, address(this));
        governor = new BOUTGovernor(
            IVotes(address(token)), timelock, VOTING_DELAY, VOTING_PERIOD, PROPOSAL_THRESHOLD, QUORUM_PERCENT
        );
        timelock.grantRole(timelock.PROPOSER_ROLE(), address(governor));
        timelock.grantRole(timelock.CANCELLER_ROLE(), address(governor));
        timelock.sealGovernance(address(governor));
    }

    function test_GovernorUsesTokenBlockClockAndSeparateExecutionDelay() public view {
        assertEq(governor.name(), "Boutlet Governor");
        assertEq(governor.version(), "1");
        assertEq(address(governor.token()), address(token));
        assertEq(governor.timelock(), address(timelock));
        assertEq(governor.clock(), token.clock());
        assertEq(governor.CLOCK_MODE(), "mode=blocknumber&from=default");
        assertEq(governor.votingDelay(), VOTING_DELAY);
        assertEq(governor.votingPeriod(), VOTING_PERIOD);
        assertEq(governor.proposalThreshold(), PROPOSAL_THRESHOLD);
        assertEq(governor.quorumNumerator(), QUORUM_PERCENT);
        assertEq(governor.quorumDenominator(), 100);
        assertEq(timelock.getMinDelay(), EXECUTION_DELAY);
        assertEq(governor.COUNTING_MODE(), "support=bravo&quorum=for,abstain");
        assertEq(token.owner(), owner); // Deployment alone never transfers operational ownership.
        assertEq(gateway.owner(), owner);
    }

    function test_ConstructorRejectsZeroSafetyParametersOrUnsupportedTokenClock() public {
        vm.expectRevert();
        new BOUTGovernor(IVotes(address(token)), timelock, 0, VOTING_PERIOD, PROPOSAL_THRESHOLD, QUORUM_PERCENT);
        vm.expectRevert();
        new BOUTGovernor(IVotes(address(token)), timelock, VOTING_DELAY, 0, PROPOSAL_THRESHOLD, QUORUM_PERCENT);
        vm.expectRevert();
        new BOUTGovernor(IVotes(address(token)), timelock, VOTING_DELAY, VOTING_PERIOD, 0, QUORUM_PERCENT);
        vm.expectRevert();
        new BOUTGovernor(IVotes(address(token)), timelock, VOTING_DELAY, VOTING_PERIOD, PROPOSAL_THRESHOLD, 0);
        vm.expectRevert();
        new BOUTGovernor(IVotes(address(token)), timelock, VOTING_DELAY, VOTING_PERIOD, PROPOSAL_THRESHOLD, 101);
        vm.expectRevert();
        new BOUTGovernor(IVotes(address(0)), timelock, VOTING_DELAY, VOTING_PERIOD, PROPOSAL_THRESHOLD, QUORUM_PERCENT);
        vm.expectRevert();
        new BOUTGovernor(IVotes(address(token)), TimelockController(payable(address(0))), VOTING_DELAY, VOTING_PERIOD, PROPOSAL_THRESHOLD, QUORUM_PERCENT);
        TimelockController zeroDelay = new TimelockController(0, new address[](0), new address[](0), address(this));
        vm.expectRevert(BOUTGovernor.InvalidGovernanceConfiguration.selector);
        new BOUTGovernor(IVotes(address(token)), zeroDelay, VOTING_DELAY, VOTING_PERIOD, PROPOSAL_THRESHOLD, QUORUM_PERCENT);
        TimelockController absurdDelay = new TimelockController(type(uint48).max, new address[](0), new address[](0), address(this));
        vm.expectRevert(BOUTGovernor.InvalidGovernanceConfiguration.selector);
        new BOUTGovernor(IVotes(address(token)), absurdDelay, VOTING_DELAY, VOTING_PERIOD, PROPOSAL_THRESHOLD, QUORUM_PERCENT);
        BOUTWrongClockFixture timestampToken = new BOUTWrongClockFixture();
        vm.expectRevert(BOUTGovernor.UnsupportedVotingClock.selector);
        new BOUTGovernor(IVotes(address(timestampToken)), timelock, VOTING_DELAY, VOTING_PERIOD, PROPOSAL_THRESHOLD, QUORUM_PERCENT);
    }

    function test_TimelockRejectsZeroDelayAndMissingBootstrapAdmin() public {
        vm.expectRevert(BOUTTimelock.InvalidTimelockDelay.selector);
        new BOUTTimelock(0, address(this));
        vm.expectRevert(BOUTTimelock.InvalidBootstrapAdmin.selector);
        new BOUTTimelock(EXECUTION_DELAY, address(0));
        vm.expectRevert(BOUTTimelock.InvalidTimelockDelay.selector);
        new BOUTTimelock(type(uint48).max, address(this));
    }

    function test_ProposalRequiresPastDelegatedVotesRatherThanCurrentBalance() public {
        address newHolder = makeAddr("newGovernanceHolder");
        _mint(newHolder, 50 ether);
        vm.roll(block.number + 1);
        assertEq(token.balanceOf(newHolder), 50 ether);
        assertEq(token.getVotes(newHolder), 0);
        Proposal memory p = _draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "undelegated");
        vm.prank(newHolder);
        vm.expectRevert();
        governor.propose(p.targets, p.values, p.calldatas, p.description);

        vm.prank(newHolder);
        token.delegate(newHolder);
        // Delegating or borrowing only in this block does not satisfy the prior-block threshold.
        vm.prank(newHolder);
        vm.expectRevert();
        governor.propose(p.targets, p.values, p.calldatas, p.description);
        vm.roll(block.number + 1);
        vm.prank(newHolder);
        uint256 id = governor.propose(p.targets, p.values, p.calldatas, p.description);
        assertEq(governor.proposalProposer(id), newHolder);
    }

    function test_HoldersVoteToAcceptBothOwnershipsThenChangeTokenAndGatewayThroughTimelock() public {
        _handoffOwnership();
        assertEq(token.owner(), address(timelock));
        assertEq(gateway.owner(), address(timelock));
        address nextGuardian = makeAddr("votedGuardian");
        address nextSigner = makeAddr("votedSigner");
        Proposal memory p = _draft(address(token), abi.encodeCall(BOUTToken.setGuardian, (nextGuardian)), "change both systems");
        p.targets = new address[](2);
        p.values = new uint256[](2);
        p.calldatas = new bytes[](2);
        p.targets[0] = address(token);
        p.targets[1] = address(gateway);
        p.calldatas[0] = abi.encodeCall(BOUTToken.setGuardian, (nextGuardian));
        p.calldatas[1] = abi.encodeCall(RewardClaimGateway.rotateSigner, (nextSigner));
        p = _submit(p);
        _pass(p);
        _queueAndExecute(p);
        assertEq(token.guardian(), nextGuardian);
        assertEq(gateway.signer(), nextSigner);
        assertEq(gateway.signerEpoch(), 2);
        vm.prank(owner);
        vm.expectRevert();
        token.setGuardian(guardian);
        vm.prank(owner);
        vm.expectRevert();
        gateway.rotateSigner(signer);
    }

    function test_SuccessfulVoteCannotExecuteBeforeQueueAndTimelockDelay() public {
        _handoffOwnership();
        Proposal memory p = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "delayed ceiling"));
        _pass(p);
        vm.expectRevert();
        governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        governor.queue(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Queued));
        assertGe(governor.proposalEta(p.id), block.timestamp + EXECUTION_DELAY);
        vm.expectRevert();
        governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        vm.warp(governor.proposalEta(p.id));
        governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        assertEq(token.issuanceLimit(), CAP + 1);
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Executed));
        vm.expectRevert();
        governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
    }

    function test_TransfersAfterSnapshotCannotReuseTheSameVotesAtTwoAddresses() public {
        Proposal memory p = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "snapshot transfer"));
        _activate(p);
        vm.prank(alice);
        token.transfer(bob, 100 ether);
        assertEq(token.getVotes(alice), 0);
        assertEq(token.getVotes(bob), 160 ether);
        vm.prank(alice);
        assertEq(governor.castVote(p.id, 1), 100 ether);
        vm.prank(bob);
        assertEq(governor.castVote(p.id, 1), 60 ether);
        (, uint256 forVotes,) = governor.proposalVotes(p.id);
        assertEq(forVotes, 160 ether);
        vm.prank(alice);
        vm.expectRevert();
        governor.castVote(p.id, 1);
    }

    function test_BurnAndMintAfterSnapshotDoNotRewriteVotesOrQuorum() public {
        Proposal memory p = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "snapshot burn mint"));
        _activate(p);
        uint256 snapshot = governor.proposalSnapshot(p.id);
        assertEq(token.getPastTotalSupply(snapshot), 200 ether);
        assertEq(governor.quorum(snapshot), 20 ether);
        vm.prank(alice);
        token.burn(50 ether);
        _mint(bob, 100 ether);
        assertEq(token.totalSupply(), 250 ether);
        assertEq(token.totalMinted(), 300 ether);
        assertEq(token.getPastTotalSupply(snapshot), 200 ether);
        assertEq(governor.quorum(snapshot), 20 ether);
        vm.prank(alice);
        assertEq(governor.castVote(p.id, 1), 100 ether);
        vm.prank(bob);
        assertEq(governor.castVote(p.id, 1), 60 ether);
    }

    function test_NoQuorumOrAgainstMajorityPreventsExecution() public {
        Proposal memory against = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "against wins"));
        _activate(against);
        vm.prank(bob);
        governor.castVote(against.id, 0);
        vm.prank(carol);
        governor.castVote(against.id, 1);
        vm.roll(governor.proposalDeadline(against.id) + 1);
        assertEq(uint256(governor.state(against.id)), uint256(IGovernor.ProposalState.Defeated));
        vm.expectRevert();
        governor.queue(against.targets, against.values, against.calldatas, keccak256(bytes(against.description)));

        // Quorum uses all historical circulating supply, including undelegated units.
        _mint(makeAddr("nonVotingSupplyHolder"), CAP - token.totalMinted());
        vm.roll(block.number + 1);
        Proposal memory quorumFailure = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "quorum not reached"));
        _activate(quorumFailure);
        assertEq(governor.quorum(governor.proposalSnapshot(quorumFailure.id)), CAP / 10);
        vm.prank(alice);
        governor.castVote(quorumFailure.id, 1);
        vm.roll(governor.proposalDeadline(quorumFailure.id) + 1);
        assertEq(uint256(governor.state(quorumFailure.id)), uint256(IGovernor.ProposalState.Defeated));
        vm.expectRevert();
        governor.execute(quorumFailure.targets, quorumFailure.values, quorumFailure.calldatas, keccak256(bytes(quorumFailure.description)));
    }

    function test_VotingStartsAfterDelayAndEndsAtDeadline() public {
        Proposal memory p = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "vote boundaries"));
        vm.prank(alice);
        vm.expectRevert();
        governor.castVote(p.id, 1);
        vm.roll(governor.proposalSnapshot(p.id));
        vm.prank(alice);
        vm.expectRevert();
        governor.castVote(p.id, 1);
        vm.roll(governor.proposalSnapshot(p.id) + 1);
        vm.prank(alice);
        governor.castVote(p.id, 1);
        vm.roll(governor.proposalDeadline(p.id) + 1);
        vm.prank(bob);
        vm.expectRevert();
        governor.castVote(p.id, 1);
    }

    function test_RelayedVoteSignatureBindsSupportAndUsesGovernorNonceOnly() public {
        Proposal memory p = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "relayed ballot"));
        _activate(p);
        bytes memory signature = _signature(_ballotDigest(p.id, 1, alice), ALICE_KEY);
        vm.prank(relayer);
        vm.expectRevert();
        governor.castVoteBySig(p.id, 0, alice, signature);
        assertEq(governor.nonces(alice), 0);
        vm.prank(relayer);
        assertEq(governor.castVoteBySig(p.id, 1, alice, signature), 100 ether);
        assertEq(governor.nonces(alice), 1);
        assertEq(token.nonces(alice), 0);
        vm.prank(relayer);
        vm.expectRevert();
        governor.castVoteBySig(p.id, 1, alice, signature);
        assertEq(governor.nonces(alice), 1);
    }

    function test_ContractWalletCanVoteBySignatureWithoutASecondTokenNonce() public {
        BOUTSignatureWallet wallet = new BOUTSignatureWallet(alice);
        _mint(address(wallet), 30 ether);
        vm.prank(address(wallet));
        token.delegate(address(wallet));
        vm.roll(block.number + 1);
        Proposal memory p = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "contract wallet ballot"));
        _activate(p);
        bytes memory signature = _signature(_ballotDigest(p.id, 1, address(wallet)), ALICE_KEY);
        wallet.setEnabled(false);
        vm.expectRevert();
        governor.castVoteBySig(p.id, 1, address(wallet), signature);
        assertEq(governor.nonces(address(wallet)), 0);
        wallet.setEnabled(true);
        assertEq(governor.castVoteBySig(p.id, 1, address(wallet), signature), 30 ether);
        assertEq(governor.nonces(address(wallet)), 1);
        assertEq(token.nonces(address(wallet)), 0);
    }

    function test_TimelockBootstrapAdminCannotScheduleCancelOrGrantRolesAfterRenouncing() public {
        assertFalse(timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), address(this)));
        assertTrue(timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), address(timelock)));
        assertTrue(timelock.hasRole(timelock.PROPOSER_ROLE(), address(governor)));
        assertTrue(timelock.hasRole(timelock.CANCELLER_ROLE(), address(governor)));
        assertTrue(timelock.hasRole(timelock.EXECUTOR_ROLE(), address(0)));
        bytes32 proposerRole = timelock.PROPOSER_ROLE();
        vm.expectRevert();
        timelock.schedule(address(token), 0, abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), 0, 0, EXECUTION_DELAY);
        vm.expectRevert();
        timelock.grantRole(proposerRole, address(this));
        vm.expectRevert();
        timelock.cancel(bytes32(uint256(1)));
        // Anyone may execute a ready operation, but cannot invent an approved operation.
        vm.expectRevert();
        timelock.execute(address(token), 0, abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), 0, 0);
    }

    function test_OnlySuccessfulGovernanceCanChangeSettingsOrTimelock() public {
        vm.expectRevert();
        governor.setVotingDelay(3);
        vm.expectRevert();
        governor.setVotingPeriod(12);
        vm.expectRevert();
        governor.setProposalThreshold(5 ether);
        vm.expectRevert();
        governor.updateQuorumNumerator(20);
        vm.expectRevert();
        governor.updateTimelock(timelock);
        vm.prank(address(timelock));
        vm.expectRevert();
        governor.setVotingDelay(3); // Even the execution address needs a queued Governor operation.

        Proposal memory p = _draft(address(governor), abi.encodeWithSignature("setVotingDelay(uint48)", uint48(3)), "update governance settings");
        p.targets = new address[](4);
        p.values = new uint256[](4);
        p.calldatas = new bytes[](4);
        for (uint256 i; i < 4; ++i) p.targets[i] = address(governor);
        p.calldatas[0] = abi.encodeWithSignature("setVotingDelay(uint48)", uint48(3));
        p.calldatas[1] = abi.encodeWithSignature("setVotingPeriod(uint32)", uint32(12));
        p.calldatas[2] = abi.encodeWithSignature("setProposalThreshold(uint256)", 5 ether);
        p.calldatas[3] = abi.encodeWithSignature("updateQuorumNumerator(uint256)", 20);
        p = _submit(p);
        _pass(p);
        _queueAndExecute(p);
        assertEq(governor.votingDelay(), 3);
        assertEq(governor.votingPeriod(), 12);
        assertEq(governor.proposalThreshold(), 5 ether);
        assertEq(governor.quorumNumerator(), 20);
    }

    function test_GovernanceCannotDisablePositiveSafetyParameters() public {
        string[4] memory signatures = [
            "setVotingDelay(uint48)", "setVotingPeriod(uint32)", "setProposalThreshold(uint256)", "updateQuorumNumerator(uint256)"
        ];
        for (uint256 i; i < signatures.length; ++i) {
            Proposal memory p = _submit(_draft(address(governor), abi.encodeWithSignature(signatures[i], uint256(0)), string.concat("zero safety setting ", vm.toString(i))));
            _pass(p);
            governor.queue(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
            vm.warp(governor.proposalEta(p.id));
            vm.expectRevert();
            governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
            assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Queued));
        }
        assertEq(governor.votingDelay(), VOTING_DELAY);
        assertEq(governor.votingPeriod(), VOTING_PERIOD);
        assertEq(governor.proposalThreshold(), PROPOSAL_THRESHOLD);
        assertEq(governor.quorumNumerator(), QUORUM_PERCENT);
    }

    function test_TimelockDelayChangesOnlyThroughGovernanceAndStaysPositive() public {
        vm.expectRevert();
        timelock.updateDelay(120);
        Proposal memory p = _submit(_draft(address(timelock), abi.encodeWithSignature("updateDelay(uint256)", 120), "longer execution delay"));
        _pass(p);
        _queueAndExecute(p);
        assertEq(timelock.getMinDelay(), 120);
        Proposal memory zero = _submit(_draft(address(timelock), abi.encodeWithSignature("updateDelay(uint256)", 0), "zero execution delay"));
        _pass(zero);
        governor.queue(zero.targets, zero.values, zero.calldatas, keccak256(bytes(zero.description)));
        vm.warp(governor.proposalEta(zero.id));
        vm.expectRevert(BOUTTimelock.InvalidTimelockDelay.selector);
        governor.execute(zero.targets, zero.values, zero.calldatas, keccak256(bytes(zero.description)));
        assertEq(timelock.getMinDelay(), 120);
    }

    function test_GovernanceCannotMigrateToAnUndelayedTimelock() public {
        TimelockController zeroDelay = new TimelockController(0, new address[](0), new address[](0), address(this));
        Proposal memory p = _submit(_draft(address(governor), abi.encodeWithSignature("updateTimelock(address)", address(zeroDelay)), "reject undelayed migration"));
        _pass(p);
        governor.queue(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        vm.warp(governor.proposalEta(p.id));
        vm.expectRevert(BOUTGovernor.InvalidGovernanceConfiguration.selector);
        governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        assertEq(governor.timelock(), address(timelock));
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Queued));
    }

    function test_HoldersCanApproveAnExplicitTimelockMigration() public {
        BOUTTimelock replacement = new BOUTTimelock(120, address(this));
        replacement.grantRole(replacement.PROPOSER_ROLE(), address(governor));
        replacement.grantRole(replacement.CANCELLER_ROLE(), address(governor));
        replacement.sealGovernance(address(governor));
        Proposal memory migration = _submit(_draft(address(governor), abi.encodeWithSignature("updateTimelock(address)", address(replacement)), "reviewed timelock migration"));
        _pass(migration);
        _queueAndExecute(migration);
        assertEq(governor.timelock(), address(replacement));
        // Further Governor parameter changes execute under the replacement's delay.
        Proposal memory settings = _submit(_draft(address(governor), abi.encodeWithSignature("setVotingDelay(uint48)", uint48(4)), "settings under replacement"));
        _pass(settings);
        _queueAndExecute(settings);
        assertEq(governor.votingDelay(), 4);
    }

    function test_ApprovedVotesCannotAddAProposerCancellerAdminOrExecutor() public {
        bytes32[4] memory roles = [
            timelock.PROPOSER_ROLE(), timelock.CANCELLER_ROLE(),
            timelock.DEFAULT_ADMIN_ROLE(), timelock.EXECUTOR_ROLE()
        ];
        for (uint256 i; i < roles.length; ++i) {
            Proposal memory p = _submit(_draft(
                address(timelock), abi.encodeWithSignature("grantRole(bytes32,address)", roles[i], bob),
                string.concat("cannot open execution policy ", vm.toString(i))
            ));
            _pass(p);
            governor.queue(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
            vm.warp(governor.proposalEta(p.id));
            vm.expectRevert(BOUTTimelock.GovernanceRolesSealed.selector);
            governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
            assertFalse(timelock.hasRole(roles[i], bob));
            assertEq(timelock.getRoleMemberCount(roles[i]), 1);
        }
    }

    function test_ApprovedVotesCannotRevokeTheOnlyGovernorOrSelfAdmin() public {
        bytes32[3] memory roles = [
            timelock.PROPOSER_ROLE(), timelock.CANCELLER_ROLE(), timelock.DEFAULT_ADMIN_ROLE()
        ];
        for (uint256 i; i < roles.length; ++i) {
            address member = i == 2 ? address(timelock) : address(governor);
            Proposal memory p = _submit(_draft(
                address(timelock), abi.encodeWithSignature("revokeRole(bytes32,address)", roles[i], member),
                string.concat("cannot dismantle execution policy ", vm.toString(i))
            ));
            _pass(p);
            governor.queue(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
            vm.warp(governor.proposalEta(p.id));
            vm.expectRevert(BOUTTimelock.GovernanceRolesSealed.selector);
            governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
            assertTrue(timelock.hasRole(roles[i], member));
        }
        bytes32 proposer = timelock.PROPOSER_ROLE();
        vm.prank(address(governor));
        vm.expectRevert(BOUTTimelock.GovernanceRolesSealed.selector);
        timelock.renounceRole(proposer, address(governor));
    }

    function test_GovernanceCannotMigrateToUnsealedTimelockWithBootstrapAdmin() public {
        BOUTTimelock replacement = new BOUTTimelock(120, address(this));
        replacement.grantRole(replacement.PROPOSER_ROLE(), address(governor));
        replacement.grantRole(replacement.CANCELLER_ROLE(), address(governor));
        _expectMigrationRejected(replacement, BOUTGovernor.InvalidTimelockRoles.selector, "unsealed destination");
    }

    function test_GovernanceCannotMigrateToTimelockBoundToAnotherGovernor() public {
        BOUTTimelock replacement = new BOUTTimelock(120, address(this));
        replacement.grantRole(replacement.PROPOSER_ROLE(), address(this));
        replacement.grantRole(replacement.CANCELLER_ROLE(), address(this));
        replacement.sealGovernance(address(this));
        _expectMigrationRejected(replacement, BOUTGovernor.InvalidTimelockRoles.selector, "wrong Governor destination");
    }

    function test_GovernanceCannotMigrateToAnotherTimelockImplementation() public {
        address[] memory proposers = new address[](1);
        proposers[0] = address(governor);
        address[] memory executors = new address[](1);
        executors[0] = address(0);
        TimelockController replacement = new TimelockController(120, proposers, executors, address(0));
        _expectMigrationRejected(replacement, BOUTGovernor.InvalidGovernanceContract.selector, "unreviewed implementation");
    }

    function _expectMigrationRejected(TimelockController replacement, bytes4 expectedError, string memory reason) private {
        Proposal memory migration = _submit(_draft(
            address(governor), abi.encodeWithSignature("updateTimelock(address)", address(replacement)), reason
        ));
        _pass(migration);
        governor.queue(migration.targets, migration.values, migration.calldatas, keccak256(bytes(migration.description)));
        vm.warp(governor.proposalEta(migration.id));
        vm.expectRevert(expectedError);
        governor.execute(migration.targets, migration.values, migration.calldatas, keccak256(bytes(migration.description)));
        assertEq(governor.timelock(), address(timelock));
        assertFalse(governor.isProposalExecuted(migration.id));
    }

    function test_ProposerCanCancelPendingProposalButOtherHoldersCannot() public {
        Proposal memory p = _submit(_draft(address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "cancel pending"));
        vm.prank(bob);
        vm.expectRevert();
        governor.cancel(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        vm.prank(alice);
        governor.cancel(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Canceled));
        vm.expectRevert();
        governor.queue(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
    }

    function test_BurningUndelegatedTokensLowersOnlyFutureQuorumWithoutRemovingOtherVotes() public {
        address undelegatedHolder = makeAddr("undelegated burner");
        _mint(undelegatedHolder, 100 ether);
        vm.roll(block.number + 1);
        Proposal memory beforeBurn = _submit(_draft(
            address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "quorum before undelegated burn"
        ));
        _activate(beforeBurn);
        uint256 previousSnapshot = governor.proposalSnapshot(beforeBurn.id);
        assertEq(governor.quorum(previousSnapshot), 30 ether);
        assertEq(token.getVotes(undelegatedHolder), 0);
        vm.prank(undelegatedHolder);
        token.burn(100 ether);
        assertEq(token.getVotes(alice), 100 ether);
        assertEq(token.getVotes(bob), 60 ether);
        assertEq(token.getVotes(carol), 40 ether);
        assertEq(token.totalMinted(), 300 ether);
        assertEq(token.totalSupply(), 200 ether);
        Proposal memory afterBurn = _submit(_draft(
            address(token), abi.encodeCall(BOUTToken.setIssuanceLimit, (CAP + 1)), "quorum after undelegated burn"
        ));
        _activate(afterBurn);
        assertEq(governor.quorum(governor.proposalSnapshot(afterBurn.id)), 20 ether);
        assertEq(governor.quorum(previousSnapshot), 30 ether);
    }

    function test_GovernanceVotingAndRecoveryRemainUsableWhileTokenPaused() public {
        _handoffOwnership();
        vm.prank(guardian);
        token.pause();
        assertTrue(token.paused());
        vm.prank(alice);
        vm.expectRevert();
        token.burn(1 ether);
        Proposal memory p = _submit(_draft(address(token), abi.encodeWithSignature("unpause()"), "restore token transfers"));
        _pass(p);
        _queueAndExecute(p);
        assertFalse(token.paused());
        vm.prank(alice);
        token.burn(1 ether);
        assertEq(token.totalMinted(), 200 ether);
        assertEq(token.totalSupply(), 199 ether);
    }

    function _draft(address target, bytes memory data, string memory description) private pure returns (Proposal memory p) {
        p.targets = new address[](1);
        p.values = new uint256[](1);
        p.calldatas = new bytes[](1);
        p.targets[0] = target;
        p.calldatas[0] = data;
        p.description = description;
    }

    function _submit(Proposal memory p) private returns (Proposal memory) {
        vm.prank(alice);
        p.id = governor.propose(p.targets, p.values, p.calldatas, p.description);
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Pending));
        assertFalse(governor.isProposalExecuted(p.id));
        return p;
    }

    function _activate(Proposal memory p) private {
        vm.roll(governor.proposalSnapshot(p.id) + 1);
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Active));
    }

    function _pass(Proposal memory p) private {
        _activate(p);
        vm.prank(alice);
        governor.castVote(p.id, 1);
        vm.roll(governor.proposalDeadline(p.id) + 1);
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Succeeded));
    }

    function _queueAndExecute(Proposal memory p) private {
        governor.queue(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Queued));
        vm.warp(governor.proposalEta(p.id));
        vm.prank(relayer);
        governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
        assertEq(uint256(governor.state(p.id)), uint256(IGovernor.ProposalState.Executed));
        assertTrue(governor.isProposalExecuted(p.id));
    }

    function _handoffOwnership() private {
        vm.startPrank(owner);
        token.transferOwnership(address(timelock));
        gateway.transferOwnership(address(timelock));
        vm.stopPrank();
        Proposal memory p;
        p.targets = new address[](2);
        p.values = new uint256[](2);
        p.calldatas = new bytes[](2);
        p.targets[0] = address(token);
        p.targets[1] = address(gateway);
        p.calldatas[0] = abi.encodeWithSignature("acceptOwnership()");
        p.calldatas[1] = abi.encodeWithSignature("acceptOwnership()");
        p.description = "explicit governance ownership handoff";
        p = _submit(p);
        _pass(p);
        _queueAndExecute(p);
    }

    function _ballotDigest(uint256 proposalId, uint8 support, address voter) private view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(
            DOMAIN_TYPEHASH, keccak256("Boutlet Governor"), keccak256("1"), block.chainid, address(governor)
        ));
        bytes32 ballot = keccak256(abi.encode(governor.BALLOT_TYPEHASH(), proposalId, support, voter, governor.nonces(voter)));
        return keccak256(abi.encodePacked(hex"1901", domain, ballot));
    }
}
