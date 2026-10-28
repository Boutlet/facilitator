// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {VotesUpgradeable} from "@openzeppelin/contracts-upgradeable/governance/utils/VotesUpgradeable.sol";
import {NoncesUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/NoncesUpgradeable.sol";
import {BOUTFixture} from "./BOUTSystem.t.sol";
import {BOUTToken} from "./BOUTToken.sol";
import {BOUTTokenProxy} from "./BOUTTokenProxy.sol";
import {RewardClaimGateway} from "./RewardClaimGateway.sol";
import {BOUTTokenV2Test} from "./mocks/BOUTTestMocks.sol";

contract BOUTBurnVotesTest is BOUTFixture {
    bytes32 private constant DELEGATION_TYPEHASH =
        keccak256("Delegation(address delegatee,uint256 nonce,uint256 expiry)");

    function setUp() public override {
        super.setUp();
        vm.roll(100);
    }

    function test_FirstDeploymentHasBlockNumberClockAndNoAutomaticDelegation() public {
        assertEq(token.clock(), uint48(100));
        assertEq(token.CLOCK_MODE(), "mode=blocknumber&from=default");
        _mint(alice, 20 ether);
        assertEq(token.delegates(alice), address(0));
        assertEq(token.getVotes(alice), 0);
        vm.roll(101);
        assertEq(token.getPastTotalSupply(100), 20 ether);
        vm.prank(alice);
        token.delegate(alice);
        assertEq(token.getVotes(alice), 20 ether);
    }

    function test_BurnReducesBalanceSupplyAndVotesButNotLifetimeIssuance() public {
        _mint(alice, 100 ether);
        vm.prank(alice);
        token.delegate(alice);
        vm.roll(101);
        vm.prank(alice);
        token.burn(25 ether);
        assertEq(token.balanceOf(alice), 75 ether);
        assertEq(token.totalSupply(), 75 ether);
        assertEq(token.getVotes(alice), 75 ether);
        assertEq(token.totalMinted(), 100 ether);
        vm.roll(102);
        assertEq(token.getPastVotes(alice, 100), 100 ether);
        assertEq(token.getPastTotalSupply(100), 100 ether);
        assertEq(token.getPastVotes(alice, 101), 75 ether);
        assertEq(token.getPastTotalSupply(101), 75 ether);
    }

    function test_BurnFromRequiresAllowanceAndOwnerCannotConfiscateHolderTokens() public {
        _mint(alice, 20 ether);
        vm.prank(owner);
        vm.expectRevert();
        token.burnFrom(alice, 1 ether);
        vm.prank(alice);
        token.approve(relayer, 8 ether);
        vm.prank(relayer);
        token.burnFrom(alice, 5 ether);
        assertEq(token.allowance(alice, relayer), 3 ether);
        assertEq(token.balanceOf(alice), 15 ether);
        assertEq(token.totalSupply(), 15 ether);
        assertEq(token.totalMinted(), 20 ether);
        vm.prank(relayer);
        vm.expectRevert();
        token.burnFrom(alice, 4 ether);
        assertEq(token.allowance(alice, relayer), 3 ether);
    }

    function test_BurnFromInfiniteApprovalRemainsInfinite() public {
        _mint(alice, 20 ether);
        vm.prank(alice);
        token.approve(relayer, type(uint256).max);
        vm.prank(relayer);
        token.burnFrom(alice, 7 ether);
        assertEq(token.allowance(alice, relayer), type(uint256).max);
        assertEq(token.totalSupply(), 13 ether);
    }

    function test_PausedBurnAndBurnFromRollbackAllowanceAndVotingCheckpoints() public {
        _mint(alice, 20 ether);
        vm.startPrank(alice);
        token.delegate(alice);
        token.approve(relayer, 10 ether);
        vm.stopPrank();
        uint32 checkpointCount = token.numCheckpoints(alice);
        vm.prank(guardian);
        token.pause();
        vm.prank(alice);
        vm.expectRevert();
        token.burn(1 ether);
        vm.prank(relayer);
        vm.expectRevert();
        token.burnFrom(alice, 4 ether);
        assertEq(token.allowance(alice, relayer), 10 ether);
        assertEq(token.balanceOf(alice), 20 ether);
        assertEq(token.totalSupply(), 20 ether);
        assertEq(token.totalMinted(), 20 ether);
        assertEq(token.getVotes(alice), 20 ether);
        assertEq(token.numCheckpoints(alice), checkpointCount);
    }

    function test_BurningCannotReopenClaimOrLifetimeIssuanceCapacity() public {
        RewardClaimGateway.ClaimAuthorization memory paid = _authorization(keccak256("burn-paid-right"), CAP);
        _claim(paid);
        vm.prank(alice);
        token.burn(CAP);
        assertEq(token.totalSupply(), 0);
        assertEq(token.totalMinted(), CAP);
        assertTrue(gateway.consumedClaimId(paid.claimId32));
        vm.startPrank(owner);
        gateway.configureDistribution(DOMAIN, 0, CAP + 1, true);
        gateway.configureMintFunding(FUNDING, DOMAIN, CAP + 1, true);
        vm.stopPrank();
        RewardClaimGateway.ClaimAuthorization memory next = _authorization(keccak256("burn-new-right"), 1);
        bytes memory signature = _signature(gateway.hashClaim(next), SIGNER_KEY);
        vm.expectRevert(BOUTToken.IssuanceLimitExceeded.selector);
        gateway.claim(next, signature);
        assertFalse(gateway.consumedClaimId(next.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(next.nonce));
        assertEq(gateway.distribution(DOMAIN).spent, CAP);
        assertEq(gateway.funding(FUNDING).spent, CAP);
        signature = _signature(gateway.hashClaim(paid), SIGNER_KEY);
        vm.expectRevert(abi.encodeWithSelector(RewardClaimGateway.ClaimAlreadyConsumed.selector, paid.claimId32));
        gateway.claim(paid, signature);
    }

    function test_MintTransferAndBurnKeepPastProposalSnapshotsImmutable() public {
        vm.prank(alice);
        token.delegate(alice);
        vm.prank(bob);
        token.delegate(bob);
        _mint(alice, 100 ether);
        vm.roll(101);
        vm.prank(alice);
        token.transfer(bob, 30 ether);
        vm.roll(102);
        vm.prank(alice);
        token.burn(10 ether);
        vm.roll(103);
        _mint(bob, 25 ether);
        vm.roll(104);
        assertEq(token.getPastVotes(alice, 100), 100 ether);
        assertEq(token.getPastVotes(bob, 100), 0);
        assertEq(token.getPastTotalSupply(100), 100 ether);
        assertEq(token.getPastVotes(alice, 101), 70 ether);
        assertEq(token.getPastVotes(bob, 101), 30 ether);
        assertEq(token.getPastTotalSupply(101), 100 ether);
        assertEq(token.getPastVotes(alice, 102), 60 ether);
        assertEq(token.getPastTotalSupply(102), 90 ether);
        assertEq(token.getPastVotes(bob, 103), 55 ether);
        assertEq(token.getPastTotalSupply(103), 115 ether);
        assertEq(token.totalMinted(), 125 ether);
    }

    function test_RedelegationMovesOnlyDelegatedUnitsAndDoesNotChangeSupply() public {
        _mint(alice, 80 ether);
        _mint(bob, 20 ether);
        vm.prank(alice);
        token.delegate(bob);
        assertEq(token.getVotes(bob), 80 ether);
        vm.prank(bob);
        token.delegate(bob);
        assertEq(token.getVotes(bob), 100 ether);
        vm.prank(alice);
        token.delegate(address(0));
        assertEq(token.getVotes(bob), 20 ether);
        assertEq(token.getVotes(alice), 0);
        vm.roll(101);
        assertEq(token.getPastTotalSupply(100), 100 ether);
    }

    function test_VotesRejectCurrentAndFutureTimepointQueries() public {
        _mint(alice, 10 ether);
        vm.prank(alice);
        token.delegate(alice);
        vm.expectRevert(abi.encodeWithSelector(VotesUpgradeable.ERC5805FutureLookup.selector, uint256(100), uint48(100)));
        token.getPastVotes(alice, 100);
        vm.expectRevert(abi.encodeWithSelector(VotesUpgradeable.ERC5805FutureLookup.selector, uint256(101), uint48(100)));
        token.getPastTotalSupply(101);
        vm.roll(101);
        assertEq(token.getPastVotes(alice, 100), 10 ether);
    }

    function test_SameBlockCheckpointsCaptureTheFinalBalanceAndSupply() public {
        vm.prank(bob);
        token.delegate(bob);
        _mint(alice, 100 ether);
        vm.startPrank(alice);
        token.delegate(alice);
        token.transfer(bob, 10 ether);
        token.burn(5 ether);
        vm.stopPrank();
        assertEq(token.numCheckpoints(alice), 1);
        Checkpoints.Checkpoint208 memory checkpoint = token.checkpoints(alice, 0);
        assertEq(checkpoint._key, 100);
        assertEq(checkpoint._value, 85 ether);
        vm.roll(101);
        assertEq(token.getPastVotes(alice, 100), 85 ether);
        assertEq(token.getPastVotes(bob, 100), 10 ether);
        assertEq(token.getPastTotalSupply(100), 95 ether);
    }

    function test_DelegateBySigConsumesTheSameNonceAsStandardPermit() public {
        _mint(alice, 10 ether);
        uint256 expiry = block.timestamp + 1 hours;
        bytes32 stalePermit = _permitDigest(alice, relayer, 2 ether, expiry);
        _delegateBySig(bob, 0, expiry);
        assertEq(token.delegates(alice), bob);
        assertEq(token.getVotes(bob), 10 ether);
        assertEq(token.nonces(alice), 1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, stalePermit);
        vm.expectRevert();
        token.permit(alice, relayer, 2 ether, expiry, v, r, s);
        assertEq(token.nonces(alice), 1);
        (v, r, s) = vm.sign(ALICE_KEY, _permitDigest(alice, relayer, 2 ether, expiry));
        token.permit(alice, relayer, 2 ether, expiry, v, r, s);
        assertEq(token.nonces(alice), 2);
        _expectDelegationFailure(bob, 0, expiry, abi.encodeWithSelector(NoncesUpgradeable.InvalidAccountNonce.selector, alice, uint256(2)));
        assertEq(token.nonces(alice), 2);
    }

    function test_BytesPermitAndDelegateBySigAlsoShareOneNonce() public {
        _mint(alice, 10 ether);
        uint256 expiry = block.timestamp + 1 hours;
        bytes memory permitSignature = _signature(_permitDigest(alice, relayer, 2 ether, expiry), ALICE_KEY);
        token.permit(alice, relayer, 2 ether, expiry, permitSignature);
        assertEq(token.nonces(alice), 1);
        _expectDelegationFailure(bob, 0, expiry, abi.encodeWithSelector(NoncesUpgradeable.InvalidAccountNonce.selector, alice, uint256(1)));
        _delegateBySig(bob, 1, expiry);
        assertEq(token.nonces(alice), 2);
        assertEq(token.getVotes(bob), 10 ether);
    }

    function test_ExpiredOrFutureNonceDelegationDoesNotConsumeHolderNonce() public {
        _mint(alice, 5 ether);
        _expectDelegationFailure(bob, 0, block.timestamp - 1, bytes(""));
        assertEq(token.nonces(alice), 0);
        _expectDelegationFailure(bob, 1, block.timestamp + 1 hours, abi.encodeWithSelector(NoncesUpgradeable.InvalidAccountNonce.selector, alice, uint256(0)));
        assertEq(token.nonces(alice), 0);
        assertEq(token.delegates(alice), address(0));
    }

    function test_WrongChainDelegationSignatureCannotMoveTheHoldersVotes() public {
        _mint(alice, 10 ether);
        uint256 expiry = block.timestamp + 1 hours;
        bytes32 digest = _tokenDigest(keccak256(abi.encode(DELEGATION_TYPEHASH, bob, uint256(0), expiry)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, digest);
        vm.chainId(block.chainid + 1);
        // Standard delegateBySig infers its holder from ecrecover. A wrong-domain
        // signature may recover an unrelated empty account, but cannot authorize
        // a delegation or nonce change on Alice's funded account.
        token.delegateBySig(bob, 0, expiry, v, r, s);
        assertEq(token.nonces(alice), 0);
        assertEq(token.delegates(alice), address(0));
        assertEq(token.getVotes(bob), 0);
        assertEq(token.balanceOf(alice), 10 ether);
    }

    function test_DelegationRemainsAvailableDuringTokenPauseForGovernanceRecovery() public {
        _mint(alice, 10 ether);
        vm.prank(guardian);
        token.pause();
        vm.prank(alice);
        token.delegate(alice);
        assertEq(token.getVotes(alice), 10 ether);
        assertEq(token.totalSupply(), 10 ether);
        vm.expectRevert();
        vm.prank(alice);
        token.burn(1 ether);
    }

    function test_ERC3009RoutesMoveVotesWithoutSharingSequentialDelegationNonce() public {
        _mint(alice, 10 ether);
        vm.prank(alice);
        token.delegate(alice);
        vm.prank(bob);
        token.delegate(bob);
        _authorizedTransfer(false, keccak256("votes-transfer"), 3 ether);
        assertEq(token.getVotes(alice), 7 ether);
        assertEq(token.getVotes(bob), 3 ether);
        assertEq(token.nonces(alice), 0);
        _delegateBySig(alice, 0, block.timestamp + 1 hours);
        _authorizedTransfer(true, keccak256("votes-receive"), 2 ether);
        assertEq(token.getVotes(alice), 5 ether);
        assertEq(token.getVotes(bob), 5 ether);
        assertEq(token.nonces(alice), 1);
    }

    function test_IssuancePolicyCannotExceedTheVotingCheckpointSafeSupply() public {
        uint256 maximum = type(uint208).max;
        assertEq(token.MAX_VOTING_SUPPLY(), maximum);
        vm.expectRevert(abi.encodeWithSelector(BOUTToken.IssuanceLimitExceedsVotesSupplyCap.selector, maximum + 1, maximum));
        new BOUTTokenProxy(address(tokenImplementation), abi.encodeCall(BOUTToken.initialize, (owner, guardian, maximum + 1)));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(BOUTToken.IssuanceLimitExceedsVotesSupplyCap.selector, maximum + 1, maximum));
        token.setIssuanceLimit(maximum + 1);
        vm.prank(owner);
        token.setIssuanceLimit(maximum);
        assertEq(token.issuanceLimit(), maximum);
    }

    function test_TheMaximumSafeSupplyCanBeMintedDelegatedAndBurnedWithoutOverflow() public {
        uint256 maximum = type(uint208).max;
        vm.prank(owner);
        token.setIssuanceLimit(maximum);
        _mint(alice, maximum);
        vm.prank(alice);
        token.delegate(bob);
        assertEq(token.getVotes(bob), maximum);
        vm.prank(alice);
        token.burn(1);
        assertEq(token.getVotes(bob), maximum - 1);
        assertEq(token.totalSupply(), maximum - 1);
        assertEq(token.totalMinted(), maximum);
        vm.prank(address(gateway));
        vm.expectRevert(BOUTToken.IssuanceLimitExceeded.selector);
        token.mintReward(alice, 1);
    }

    function test_FutureUpgradePreservesBurnedSupplyDelegationNoncesAndVoteHistory() public {
        _mint(alice, 100 ether);
        vm.prank(alice);
        token.delegate(alice);
        vm.roll(101);
        vm.prank(alice);
        token.burn(25 ether);
        _delegateBySig(bob, 0, block.timestamp + 1 hours);
        vm.roll(102);
        BOUTTokenV2Test next = new BOUTTokenV2Test();
        vm.prank(owner);
        token.upgradeToAndCall(address(next), bytes(""));
        assertEq(BOUTTokenV2Test(address(token)).version(), 2);
        assertEq(token.balanceOf(alice), 75 ether);
        assertEq(token.totalSupply(), 75 ether);
        assertEq(token.totalMinted(), 100 ether);
        assertEq(token.nonces(alice), 1);
        assertEq(token.delegates(alice), bob);
        assertEq(token.getVotes(bob), 75 ether);
        assertEq(token.getPastVotes(alice, 100), 100 ether);
        assertEq(token.getPastVotes(bob, 101), 75 ether);
        assertEq(token.getPastTotalSupply(100), 100 ether);
        assertEq(token.getPastTotalSupply(101), 75 ether);
        vm.prank(alice);
        token.burn(5 ether);
        assertEq(token.getVotes(bob), 70 ether);
        assertEq(token.totalMinted(), 100 ether);
    }

    function testFuzz_BurningConservesLifetimeIssuanceAndDelegatedSupply(uint96 rawMint, uint96 rawBurn) public {
        uint256 issued = bound(uint256(rawMint), 1, CAP);
        uint256 burned = bound(uint256(rawBurn), 0, issued);
        _mint(alice, issued);
        vm.prank(alice);
        token.delegate(bob);
        vm.prank(alice);
        token.burn(burned);
        assertEq(token.balanceOf(alice), issued - burned);
        assertEq(token.totalSupply(), issued - burned);
        assertEq(token.getVotes(bob), issued - burned);
        assertEq(token.totalMinted(), issued);
    }

    function _delegateBySig(address delegatee, uint256 nonce, uint256 expiry) private {
        bytes32 digest = _tokenDigest(keccak256(abi.encode(DELEGATION_TYPEHASH, delegatee, nonce, expiry)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, digest);
        token.delegateBySig(delegatee, nonce, expiry, v, r, s);
    }

    function _expectDelegationFailure(address delegatee, uint256 nonce, uint256 expiry, bytes memory expected) private {
        // Build the signature before expectRevert: DOMAIN_SEPARATOR is itself
        // an external getter and must not intercept the next-call expectation.
        bytes32 digest = _tokenDigest(keccak256(abi.encode(DELEGATION_TYPEHASH, delegatee, nonce, expiry)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, digest);
        if (expected.length == 0) vm.expectRevert();
        else vm.expectRevert(expected);
        token.delegateBySig(delegatee, nonce, expiry, v, r, s);
    }

    function _authorizedTransfer(bool receiveAuthorization, bytes32 nonce, uint256 amount) private {
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 1 hours;
        bytes memory signature = _signature(
            _transferDigest(receiveAuthorization, alice, bob, amount, validAfter, validBefore, nonce), ALICE_KEY
        );
        if (receiveAuthorization) {
            vm.prank(bob);
            token.receiveWithAuthorization(alice, bob, amount, validAfter, validBefore, nonce, signature);
        } else {
            vm.prank(relayer);
            token.transferWithAuthorization(alice, bob, amount, validAfter, validBefore, nonce, signature);
        }
    }
}
