// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {BOUTToken} from "./BOUTToken.sol";
import {BOUTTokenProxy} from "./BOUTTokenProxy.sol";
import {RewardClaimGateway} from "./RewardClaimGateway.sol";
import {RewardClaimGatewayProxy} from "./RewardClaimGatewayProxy.sol";
import {
    BOUTSignatureWallet,
    BOUTTokenV2Test,
    BOUTGatewayV2Test,
    BOUTReentrantMintToken
} from "./mocks/BOUTTestMocks.sol";

abstract contract BOUTFixture is Test {
    uint256 internal constant SIGNER_KEY = 0xA11CE;
    uint256 internal constant ALICE_KEY = 0xB0B;
    uint256 internal constant OTHER_SIGNER_KEY = 0xC0FFEE;
    uint256 internal constant CAP = 1_000_000 ether;
    bytes32 internal constant DOMAIN = keccak256("boutlet:distribution:testnet:season-0");
    bytes32 internal constant FUNDING = keccak256("boutlet:funding:testnet:season-0");
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    address internal owner = makeAddr("boutOwner");
    address internal guardian = makeAddr("boutGuardian");
    address internal bob = makeAddr("boutBob");
    address internal relayer = makeAddr("boutRelayer");
    address internal alice;
    address internal signer;
    BOUTToken internal token;
    BOUTToken internal tokenImplementation;
    RewardClaimGateway internal gateway;
    RewardClaimGateway internal gatewayImplementation;

    function setUp() public virtual {
        vm.warp(1_000_000);
        alice = vm.addr(ALICE_KEY);
        signer = vm.addr(SIGNER_KEY);
        tokenImplementation = new BOUTToken();
        token = BOUTToken(address(new BOUTTokenProxy(
            address(tokenImplementation),
            abi.encodeCall(BOUTToken.initialize, (owner, guardian, CAP))
        )));
        gatewayImplementation = new RewardClaimGateway();
        gateway = RewardClaimGateway(address(new RewardClaimGatewayProxy(
            address(gatewayImplementation),
            abi.encodeCall(RewardClaimGateway.initialize, (address(token), owner, signer, guardian))
        )));
        vm.startPrank(owner);
        token.initializeGateway(address(gateway));
        gateway.configureDistribution(DOMAIN, 0, CAP, true);
        gateway.configureMintFunding(FUNDING, DOMAIN, CAP, true);
        gateway.unpause();
        vm.stopPrank();
    }

    function _authorization(bytes32 id, uint256 value)
        internal view returns (RewardClaimGateway.ClaimAuthorization memory a)
    {
        a.domainKey32 = DOMAIN;
        a.claimId32 = id;
        a.payoutId32 = id;
        a.fundingKey32 = FUNDING;
        a.fundingLegIdHash32 = keccak256(abi.encode("funding-leg", id));
        a.fundingLegRevision = 0;
        a.environment = 0;
        a.fundingKind = 0;
        a.payoutMethod = 0;
        a.token = address(token);
        a.recipient = alice;
        a.amountAtomic = value;
        a.claimRevision = 0;
        a.ledgerVersion = 1;
        a.nonce = keccak256(abi.encode("authorization", id));
        a.validAfter = block.timestamp - 1;
        a.deadline = block.timestamp + 1 hours;
        a.signerEpoch = gateway.signerEpoch();
    }

    function _signature(bytes32 digest, uint256 key) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _claim(RewardClaimGateway.ClaimAuthorization memory a) internal {
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.prank(relayer);
        gateway.claim(a, signature);
    }

    function _mint(address recipient, uint256 value) internal {
        vm.prank(address(gateway));
        token.mintReward(recipient, value);
    }

    function _tokenDigest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", token.DOMAIN_SEPARATOR(), structHash));
    }

    function _permitDigest(address holder, address spender, uint256 value, uint256 deadline)
        internal view returns (bytes32)
    {
        return _tokenDigest(keccak256(abi.encode(
            PERMIT_TYPEHASH, holder, spender, value, token.nonces(holder), deadline
        )));
    }

    function _transferDigest(
        bool receiveAuthorization,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    ) internal view returns (bytes32) {
        bytes32 typehash = receiveAuthorization
            ? token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH()
            : token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH();
        return _tokenDigest(keccak256(abi.encode(typehash, from, to, value, validAfter, validBefore, nonce)));
    }

    function _cancelDigest(address authorizer, bytes32 nonce) internal view returns (bytes32) {
        return _tokenDigest(keccak256(abi.encode(token.CANCEL_AUTHORIZATION_TYPEHASH(), authorizer, nonce)));
    }
}

contract BOUTTokenTest is BOUTFixture {
    function test_InitialMetadataAndNoPremint() public view {
        assertEq(token.name(), "BOUT");
        assertEq(token.symbol(), "BOUT");
        assertEq(token.decimals(), 18);
        assertEq(token.totalSupply(), 0);
        assertEq(token.totalMinted(), 0);
        assertEq(token.owner(), owner);
        assertEq(token.guardian(), guardian);
        assertEq(token.gateway(), address(gateway));
        assertEq(token.issuanceLimit(), CAP);
    }

    function test_ImplementationAndProxyCannotBeInitializedAgain() public {
        vm.expectRevert();
        tokenImplementation.initialize(owner, guardian, CAP);
        vm.expectRevert();
        token.initialize(owner, guardian, CAP);
        vm.expectRevert();
        new BOUTTokenProxy(address(tokenImplementation), bytes(""));
    }

    function test_OnlyPermanentGatewayMintsAndBindingCannotChange() public {
        vm.prank(owner);
        vm.expectRevert();
        token.mintReward(alice, 1 ether);
        vm.prank(signer);
        vm.expectRevert();
        token.mintReward(alice, 1 ether);
        vm.prank(relayer);
        vm.expectRevert();
        token.mintReward(alice, 1 ether);
        vm.prank(owner);
        vm.expectRevert();
        token.initializeGateway(address(gateway));
        _mint(alice, 1 ether);
        assertEq(token.balanceOf(alice), 1 ether);
        assertEq(token.totalMinted(), 1 ether);
    }

    function test_GatewayBindingRejectsUnrelatedOrEOAAddress() public {
        BOUTToken fresh = BOUTToken(address(new BOUTTokenProxy(
            address(tokenImplementation), abi.encodeCall(BOUTToken.initialize, (owner, guardian, CAP))
        )));
        vm.prank(owner);
        vm.expectRevert();
        fresh.initializeGateway(alice);
        vm.prank(owner);
        vm.expectRevert();
        fresh.initializeGateway(address(gateway));
    }

    function test_FreeTransfersAndExternalSpender() public {
        _mint(alice, 100 ether);
        vm.prank(alice);
        token.transfer(bob, 20 ether);
        vm.prank(alice);
        token.approve(relayer, 30 ether);
        vm.prank(relayer);
        token.transferFrom(alice, bob, 30 ether);
        assertEq(token.balanceOf(alice), 50 ether);
        assertEq(token.balanceOf(bob), 50 ether);
        assertEq(token.allowance(alice, relayer), 0);
    }

    function testFuzz_FreeTransferConservesSupply(uint96 rawMint, uint96 rawTransfer) public {
        uint256 issued = bound(uint256(rawMint), 1, CAP);
        uint256 moved = bound(uint256(rawTransfer), 0, issued);
        _mint(alice, issued);
        vm.prank(alice);
        token.transfer(bob, moved);
        assertEq(token.balanceOf(alice) + token.balanceOf(bob), issued);
        assertEq(token.totalSupply(), issued);
        assertEq(token.totalMinted(), issued);
    }

    function test_IssuanceLimitAndInvalidRecipients() public {
        _mint(alice, CAP);
        vm.prank(address(gateway));
        vm.expectRevert();
        token.mintReward(alice, 1);
        vm.prank(owner);
        vm.expectRevert();
        token.setIssuanceLimit(CAP - 1);
        vm.prank(owner);
        token.setIssuanceLimit(CAP + 1);
        _mint(alice, 1);
        assertEq(token.totalMinted(), CAP + 1);
        vm.prank(address(gateway));
        vm.expectRevert();
        token.mintReward(address(0), 1);
        vm.prank(address(gateway));
        vm.expectRevert();
        token.mintReward(address(token), 1);
        vm.prank(address(gateway));
        vm.expectRevert();
        token.mintReward(address(gateway), 1);
        vm.prank(address(gateway));
        vm.expectRevert();
        token.mintReward(alice, 0);
    }

    function test_GuardianCanPauseButCannotUnpauseOrRaiseLimit() public {
        _mint(alice, 5 ether);
        vm.prank(guardian);
        token.pause();
        vm.prank(alice);
        vm.expectRevert();
        token.transfer(bob, 1 ether);
        vm.prank(address(gateway));
        vm.expectRevert();
        token.mintReward(alice, 1 ether);
        vm.prank(guardian);
        vm.expectRevert();
        token.unpause();
        vm.prank(guardian);
        vm.expectRevert();
        token.setIssuanceLimit(CAP + 1);
        vm.prank(owner);
        token.unpause();
        vm.prank(alice);
        token.transfer(bob, 1 ether);
        assertEq(token.balanceOf(bob), 1 ether);
    }

    function test_PermitStandardAndBytesShareOneNonce() public {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _permitDigest(alice, bob, 5 ether, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, digest);
        token.permit(alice, bob, 5 ether, deadline, v, r, s);
        assertEq(token.allowance(alice, bob), 5 ether);
        assertEq(token.nonces(alice), 1);
        vm.expectRevert();
        token.permit(alice, bob, 5 ether, deadline, abi.encodePacked(r, s, v));
        token.permit(alice, bob, 7 ether, deadline, _signature(_permitDigest(alice, bob, 7 ether, deadline), ALICE_KEY));
        assertEq(token.nonces(alice), 2);
        assertEq(token.allowance(alice, bob), 7 ether);
    }

    function test_PermitRejectsWrongChainWrongProxyAndExpiredWithoutConsumingNonce() public {
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory signature = _signature(_permitDigest(alice, bob, 5 ether, deadline), ALICE_KEY);
        uint256 originalChain = block.chainid;
        vm.chainId(originalChain + 1);
        vm.expectRevert();
        token.permit(alice, bob, 5 ether, deadline, signature);
        assertEq(token.nonces(alice), 0);
        vm.chainId(originalChain);
        BOUTToken other = BOUTToken(address(new BOUTTokenProxy(
            address(tokenImplementation), abi.encodeCall(BOUTToken.initialize, (owner, guardian, CAP))
        )));
        vm.expectRevert();
        other.permit(alice, bob, 5 ether, deadline, signature);
        vm.warp(deadline + 1);
        vm.expectRevert();
        token.permit(alice, bob, 5 ether, deadline, signature);
        assertEq(token.nonces(alice), 0);
    }

    function test_BytesPermitSupportsERC1271AndChecksCurrentValidity() public {
        BOUTSignatureWallet wallet = new BOUTSignatureWallet(alice);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory signature = _signature(_permitDigest(address(wallet), bob, 5 ether, deadline), ALICE_KEY);
        wallet.setEnabled(false);
        vm.expectRevert();
        token.permit(address(wallet), bob, 5 ether, deadline, signature);
        assertEq(token.nonces(address(wallet)), 0);
        wallet.setEnabled(true);
        token.permit(address(wallet), bob, 5 ether, deadline, signature);
        assertEq(token.allowance(address(wallet), bob), 5 ether);
        assertEq(token.nonces(address(wallet)), 1);
    }

    function test_PermitAndAuthorizationCancellationRemainAvailableWhilePaused() public {
        vm.prank(guardian);
        token.pause();
        uint256 deadline = block.timestamp + 1 hours;
        token.permit(alice, bob, 1 ether, deadline, _signature(_permitDigest(alice, bob, 1 ether, deadline), ALICE_KEY));
        bytes32 nonce = keccak256("paused-cancel");
        token.cancelAuthorization(alice, nonce, _signature(_cancelDigest(alice, nonce), ALICE_KEY));
        assertEq(token.allowance(alice, bob), 1 ether);
        assertTrue(token.authorizationState(alice, nonce));
    }

    function test_TransferAuthorizationVRSAndBytesShareConsumption() public {
        _mint(alice, 10 ether);
        bytes32 nonce = keccak256("transfer-vrs");
        uint256 after_ = block.timestamp - 1;
        uint256 before_ = block.timestamp + 1 hours;
        bytes32 digest = _transferDigest(false, alice, bob, 3 ether, after_, before_, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, digest);
        vm.prank(relayer);
        token.transferWithAuthorization(alice, bob, 3 ether, after_, before_, nonce, v, r, s);
        assertEq(token.balanceOf(bob), 3 ether);
        assertTrue(token.authorizationState(alice, nonce));
        assertEq(token.nonces(alice), 0);
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 3 ether, after_, before_, nonce, abi.encodePacked(r, s, v));
    }

    function test_ReceiveAuthorizationRequiresPayeeAndOwnTypeHash() public {
        _mint(alice, 10 ether);
        bytes32 nonce = keccak256("receive");
        uint256 after_ = block.timestamp - 1;
        uint256 before_ = block.timestamp + 1 hours;
        bytes memory signature = _signature(_transferDigest(true, alice, bob, 2 ether, after_, before_, nonce), ALICE_KEY);
        vm.prank(relayer);
        vm.expectRevert();
        token.receiveWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, signature);
        assertFalse(token.authorizationState(alice, nonce));
        vm.prank(bob);
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, signature);
        vm.prank(bob);
        token.receiveWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, signature);
        assertEq(token.balanceOf(bob), 2 ether);
        assertTrue(token.authorizationState(alice, nonce));
    }

    function test_CancelAuthorizationVRSBlocksTransferAndReceive() public {
        _mint(alice, 10 ether);
        bytes32 nonce = keccak256("canceled-transfer");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, _cancelDigest(alice, nonce));
        token.cancelAuthorization(alice, nonce, v, r, s);
        uint256 after_ = block.timestamp - 1;
        uint256 before_ = block.timestamp + 1 hours;
        bytes memory transferSig = _signature(_transferDigest(false, alice, bob, 2 ether, after_, before_, nonce), ALICE_KEY);
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, transferSig);
        bytes memory receiveSig = _signature(_transferDigest(true, alice, bob, 2 ether, after_, before_, nonce), ALICE_KEY);
        vm.prank(bob);
        vm.expectRevert();
        token.receiveWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, receiveSig);
        vm.expectRevert();
        token.cancelAuthorization(alice, nonce, abi.encodePacked(r, s, v));
        assertEq(token.balanceOf(alice), 10 ether);
    }

    function test_AuthorizationStrictTimeBoundariesAndInvalidWindow() public {
        _mint(alice, 10 ether);
        bytes32 nonce = keccak256("time-window");
        uint256 after_ = block.timestamp;
        uint256 before_ = block.timestamp + 10;
        bytes memory signature = _signature(_transferDigest(false, alice, bob, 2 ether, after_, before_, nonce), ALICE_KEY);
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, signature);
        assertFalse(token.authorizationState(alice, nonce));
        vm.warp(before_);
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, signature);
        assertFalse(token.authorizationState(alice, nonce));
        vm.warp(after_ + 1);
        token.transferWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, signature);
        bytes32 otherNonce = keccak256("bad-window");
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 1, before_, after_, otherNonce, bytes(""));
        assertFalse(token.authorizationState(alice, otherNonce));
    }

    function test_AuthorizationSignatureAndBalanceFailuresDoNotConsumeNonce() public {
        bytes32 nonce = keccak256("failed-transfer");
        uint256 after_ = block.timestamp - 1;
        uint256 before_ = block.timestamp + 1 hours;
        bytes memory signature = _signature(_transferDigest(false, alice, bob, 2 ether, after_, before_, nonce), ALICE_KEY);
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 3 ether, after_, before_, nonce, signature);
        assertFalse(token.authorizationState(alice, nonce));
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, signature);
        assertFalse(token.authorizationState(alice, nonce));
        _mint(alice, 2 ether);
        token.transferWithAuthorization(alice, bob, 2 ether, after_, before_, nonce, signature);
        assertEq(token.balanceOf(bob), 2 ether);
    }

    function test_ERC1271TransferAuthorizationAndMalformedSignatures() public {
        BOUTSignatureWallet wallet = new BOUTSignatureWallet(alice);
        _mint(address(wallet), 10 ether);
        bytes32 nonce = keccak256("1271-transfer");
        uint256 after_ = block.timestamp - 1;
        uint256 before_ = block.timestamp + 1 hours;
        bytes memory signature = _signature(_transferDigest(false, address(wallet), bob, 2 ether, after_, before_, nonce), ALICE_KEY);
        wallet.setEnabled(false);
        vm.expectRevert();
        token.transferWithAuthorization(address(wallet), bob, 2 ether, after_, before_, nonce, signature);
        wallet.setEnabled(true);
        token.transferWithAuthorization(address(wallet), bob, 2 ether, after_, before_, nonce, signature);
        assertEq(token.balanceOf(bob), 2 ether);
        bytes32 malformed = keccak256("malformed");
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 1, after_, before_, malformed, hex"deadbeef");
        assertFalse(token.authorizationState(alice, malformed));
        vm.expectRevert();
        token.cancelAuthorization(address(0), malformed, bytes(""));
    }

    function test_ReceiveAuthorizationVRSAndNonceScopePerAuthorizer() public {
        _mint(alice, 5 ether);
        address other = vm.addr(OTHER_SIGNER_KEY);
        _mint(other, 5 ether);
        bytes32 nonce = keccak256("shared-random-nonce");
        uint256 after_ = block.timestamp - 1;
        uint256 before_ = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            ALICE_KEY, _transferDigest(true, alice, bob, 1 ether, after_, before_, nonce)
        );
        vm.prank(bob);
        token.receiveWithAuthorization(alice, bob, 1 ether, after_, before_, nonce, v, r, s);
        bytes memory otherSignature = _signature(
            _transferDigest(false, other, bob, 2 ether, after_, before_, nonce), OTHER_SIGNER_KEY
        );
        token.transferWithAuthorization(other, bob, 2 ether, after_, before_, nonce, otherSignature);
        assertTrue(token.authorizationState(alice, nonce));
        assertTrue(token.authorizationState(other, nonce));
        assertEq(token.balanceOf(bob), 3 ether);
    }

    function test_PausedAuthorizationRollsBackAndHighSSignatureIsRejected() public {
        _mint(alice, 5 ether);
        bytes32 nonce = keccak256("paused-authorization");
        uint256 after_ = block.timestamp - 1;
        uint256 before_ = block.timestamp + 1 hours;
        bytes32 digest = _transferDigest(false, alice, bob, 1 ether, after_, before_, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, digest);
        vm.prank(guardian);
        token.pause();
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 1 ether, after_, before_, nonce, v, r, s);
        assertFalse(token.authorizationState(alice, nonce));
        vm.prank(owner);
        token.unpause();
        bytes32 highS = bytes32(
            0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141 - uint256(s)
        );
        uint8 alternateV = v == 27 ? 28 : 27;
        vm.expectRevert();
        token.transferWithAuthorization(alice, bob, 1 ether, after_, before_, nonce, alternateV, r, highS);
        assertFalse(token.authorizationState(alice, nonce));
        token.transferWithAuthorization(alice, bob, 1 ether, after_, before_, nonce, v, r, s);
        assertEq(token.balanceOf(bob), 1 ether);
    }

    function test_OnlyOwnerCanUpgradeAndAllTokenStateSurvives() public {
        _mint(alice, 10 ether);
        uint256 deadline = block.timestamp + 1 hours;
        token.permit(alice, bob, 5 ether, deadline, _signature(_permitDigest(alice, bob, 5 ether, deadline), ALICE_KEY));
        bytes32 nonce = keccak256("before-upgrade");
        token.cancelAuthorization(alice, nonce, _signature(_cancelDigest(alice, nonce), ALICE_KEY));
        bytes32 separator = token.DOMAIN_SEPARATOR();
        BOUTTokenV2Test next = new BOUTTokenV2Test();
        vm.prank(guardian);
        vm.expectRevert();
        token.upgradeToAndCall(address(next), bytes(""));
        vm.prank(owner);
        token.upgradeToAndCall(address(next), bytes(""));
        assertEq(BOUTTokenV2Test(address(token)).version(), 2);
        assertEq(token.balanceOf(alice), 10 ether);
        assertEq(token.allowance(alice, bob), 5 ether);
        assertEq(token.nonces(alice), 1);
        assertTrue(token.authorizationState(alice, nonce));
        assertEq(token.DOMAIN_SEPARATOR(), separator);
        assertEq(token.totalMinted(), 10 ether);
        assertEq(token.issuanceLimit(), CAP);
        assertEq(token.gateway(), address(gateway));
        assertEq(token.owner(), owner);
        assertEq(token.guardian(), guardian);
        vm.prank(owner);
        vm.expectRevert();
        token.initializeGateway(address(gateway));
    }
}

contract BOUTGatewayTest is BOUTFixture {
    event ClaimPaid(
        bytes32 indexed claimId32,
        bytes32 indexed domainKey32,
        address indexed recipient,
        RewardClaimGateway.ClaimAuthorization authorization,
        bytes32 authorizationDigest
    );

    function test_GatewayInitializedAndImplementationsLocked() public {
        assertEq(gateway.owner(), owner);
        assertEq(gateway.guardian(), guardian);
        assertEq(gateway.signer(), signer);
        assertEq(gateway.signerEpoch(), 1);
        assertEq(gateway.token(), address(token));
        assertFalse(gateway.paused());
        vm.expectRevert();
        gateway.initialize(address(token), owner, signer, guardian);
        vm.expectRevert();
        gatewayImplementation.initialize(address(token), owner, signer, guardian);
        vm.expectRevert();
        new RewardClaimGatewayProxy(address(gatewayImplementation), bytes(""));
        RewardClaimGateway fresh = RewardClaimGateway(address(new RewardClaimGatewayProxy(
            address(gatewayImplementation),
            abi.encodeCall(RewardClaimGateway.initialize, (address(token), owner, signer, guardian))
        )));
        assertTrue(fresh.paused());
    }

    function test_AnyoneCanExecuteSignedClaimOnlyToSignedRecipient() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("reward-1"), 10 ether);
        _claim(a);
        assertEq(token.balanceOf(alice), 10 ether);
        assertEq(token.balanceOf(relayer), 0);
        assertEq(token.totalMinted(), 10 ether);
        assertTrue(gateway.consumedClaimId(a.claimId32));
        assertTrue(gateway.usedAuthorizationNonce(a.nonce));
        assertEq(gateway.funding(FUNDING).spent, 10 ether);
        assertEq(gateway.distribution(DOMAIN).spent, 10 ether);
    }

    function test_ClaimEventContainsCompleteImmutablePaymentContext() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("receipt-context"), 10 ether);
        bytes32 digest = gateway.hashClaim(a);
        bytes memory signature = _signature(digest, SIGNER_KEY);
        vm.expectEmit(true, true, true, true, address(gateway));
        emit ClaimPaid(a.claimId32, a.domainKey32, a.recipient, a, digest);
        gateway.claim(a, signature);
    }

    function test_InvalidTimeWindowAndMalformedSignaturePreserveRights() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("invalid-window"), 1 ether);
        a.deadline = a.validAfter;
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        a.deadline = a.validAfter - 1;
        signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        a.deadline = block.timestamp + 1 hours;
        vm.expectRevert();
        gateway.claim(a, hex"deadbeef");
        assertFalse(gateway.consumedClaimId(a.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(a.nonce));
        _claim(a);
    }

    function test_ConsumedClaimCannotBeReissuedWithNewNonceWalletAmountOrSigner() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("permanent-reward"), 10 ether);
        _claim(a);
        a.nonce = keccak256("new-attempt");
        a.recipient = bob;
        a.amountAtomic = 11 ether;
        a.claimRevision = 1;
        a.fundingLegRevision = 1;
        a.ledgerVersion = 2;
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        vm.prank(owner);
        gateway.rotateSigner(vm.addr(OTHER_SIGNER_KEY));
        a.signerEpoch = gateway.signerEpoch();
        signature = _signature(gateway.hashClaim(a), OTHER_SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertTrue(gateway.consumedClaimId(a.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(a.nonce));
        assertEq(token.balanceOf(alice), 10 ether);
        assertEq(token.balanceOf(bob), 0);
    }

    function test_ConsumedClaimCannotMoveToAnotherDistributionAndFundingLot() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("moved-reward"), 1 ether);
        _claim(a);
        bytes32 otherDomain = keccak256("other-distribution");
        bytes32 otherFunding = keccak256("other-funding");
        vm.startPrank(owner);
        gateway.configureDistribution(otherDomain, 0, CAP, true);
        gateway.configureMintFunding(otherFunding, otherDomain, CAP, true);
        vm.stopPrank();
        a.domainKey32 = otherDomain;
        a.fundingKey32 = otherFunding;
        a.nonce = keccak256("moved-authorization");
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertEq(gateway.funding(otherFunding).spent, 0);
        assertEq(token.totalMinted(), 1 ether);
    }

    function test_AllSignedFieldsAreBoundAndInvalidAttemptsPreserveState() public {
        RewardClaimGateway.ClaimAuthorization memory original = _authorization(keccak256("signed-fields"), 10 ether);
        bytes memory signature = _signature(gateway.hashClaim(original), SIGNER_KEY);
        for (uint256 i; i < 18; ++i) {
            RewardClaimGateway.ClaimAuthorization memory a = _authorization(original.claimId32, original.amountAtomic);
            if (i == 0) a.domainKey32 = keccak256("changed-domain");
            else if (i == 1) { a.claimId32 = keccak256("changed-id"); a.payoutId32 = a.claimId32; }
            else if (i == 2) a.payoutId32 = keccak256("wrong-payout");
            else if (i == 3) a.fundingKey32 = keccak256("changed-funding");
            else if (i == 4) a.fundingLegIdHash32 = keccak256("changed-leg");
            else if (i == 5) a.fundingLegRevision += 1;
            else if (i == 6) a.environment = 1;
            else if (i == 7) a.fundingKind = 1;
            else if (i == 8) a.payoutMethod = 1;
            else if (i == 9) a.token = bob;
            else if (i == 10) a.recipient = bob;
            else if (i == 11) a.amountAtomic += 1;
            else if (i == 12) a.claimRevision += 1;
            else if (i == 13) a.ledgerVersion += 1;
            else if (i == 14) a.nonce = keccak256("changed-nonce");
            else if (i == 15) a.validAfter -= 1;
            else if (i == 16) a.deadline += 1;
            else a.signerEpoch += 1;
            vm.expectRevert();
            gateway.claim(a, signature);
            assertFalse(gateway.consumedClaimId(original.claimId32));
            assertFalse(gateway.usedAuthorizationNonce(original.nonce));
        }
        assertEq(token.totalMinted(), 0);
        assertEq(gateway.funding(FUNDING).spent, 0);
        _claim(original);
        assertEq(token.balanceOf(alice), original.amountAtomic);
    }

    function test_ChainAndGatewayDomainsPreventReplay() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("cross-domain"), 1 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        uint256 originalChain = block.chainid;
        vm.chainId(originalChain + 1);
        vm.expectRevert();
        gateway.claim(a, signature);
        vm.chainId(originalChain);
        RewardClaimGateway other = RewardClaimGateway(address(new RewardClaimGatewayProxy(
            address(gatewayImplementation),
            abi.encodeCall(RewardClaimGateway.initialize, (address(token), owner, signer, guardian))
        )));
        vm.startPrank(owner);
        other.configureDistribution(DOMAIN, 0, CAP, true);
        other.configureMintFunding(FUNDING, DOMAIN, CAP, true);
        other.unpause();
        vm.stopPrank();
        vm.expectRevert();
        other.claim(a, signature);
        assertFalse(other.consumedClaimId(a.claimId32));
        assertFalse(gateway.consumedClaimId(a.claimId32));
        _claim(a);
    }

    function test_InvalidClaimIdsRecipientsAndAmountsNeverConsumeRights() public {
        for (uint256 i; i < 7; ++i) {
            RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("invalid-claim"), 1 ether);
            if (i == 0) a.claimId32 = bytes32(0);
            else if (i == 1) a.recipient = address(0);
            else if (i == 2) a.recipient = address(token);
            else if (i == 3) a.recipient = address(gateway);
            else if (i == 4) a.amountAtomic = 0;
            else if (i == 5) a.nonce = bytes32(0);
            else a.ledgerVersion = 0;
            bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
            vm.expectRevert();
            gateway.claim(a, signature);
            assertFalse(gateway.consumedClaimId(a.claimId32));
        }
        assertEq(token.totalMinted(), 0);
    }

    function test_UnsupportedEscrowCannotFallBackToMint() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("escrow-reward"), 10 ether);
        a.fundingKind = 1;
        a.payoutMethod = 1;
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        a.fundingKind = 255;
        a.payoutMethod = 255;
        signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertFalse(gateway.consumedClaimId(a.claimId32));
        assertEq(token.totalMinted(), 0);
    }

    function test_AuthorizationNonceCannotPayAnotherClaim() public {
        RewardClaimGateway.ClaimAuthorization memory first = _authorization(keccak256("first-nonce-claim"), 1 ether);
        _claim(first);
        RewardClaimGateway.ClaimAuthorization memory second = _authorization(keccak256("second-nonce-claim"), 1 ether);
        second.nonce = first.nonce;
        bytes memory signature = _signature(gateway.hashClaim(second), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(second, signature);
        assertFalse(gateway.consumedClaimId(second.claimId32));
        assertEq(token.totalMinted(), 1 ether);
    }

    function test_CancellationDoesNotConsumeClaimAndFreshNonceCanPayIt() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("cancel-reissue"), 1 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.prank(guardian);
        gateway.cancelClaimAuthorization(a.nonce);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertFalse(gateway.consumedClaimId(a.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(a.nonce));
        assertTrue(gateway.canceledAuthorizationNonce(a.nonce));
        a.nonce = keccak256("replacement-nonce");
        _claim(a);
        assertTrue(gateway.consumedClaimId(a.claimId32));
        vm.prank(guardian);
        vm.expectRevert();
        gateway.cancelClaimAuthorization(a.nonce);
    }

    function test_RevisionInvalidatesOldWalletWithoutOpeningPaidClaimAgain() public {
        RewardClaimGateway.ClaimAuthorization memory old = _authorization(keccak256("wallet-change"), 10 ether);
        bytes memory oldSignature = _signature(gateway.hashClaim(old), SIGNER_KEY);
        vm.prank(guardian);
        gateway.invalidateClaim(old.claimId32, 1);
        vm.expectRevert();
        gateway.claim(old, oldSignature);
        vm.prank(guardian);
        vm.expectRevert();
        gateway.invalidateClaim(old.claimId32, 1);
        old.claimRevision = 1;
        old.recipient = bob;
        old.nonce = keccak256("new-wallet-authorization");
        _claim(old);
        assertEq(token.balanceOf(alice), 0);
        assertEq(token.balanceOf(bob), 10 ether);
        vm.prank(guardian);
        gateway.invalidateClaim(old.claimId32, 2);
        old.claimRevision = 2;
        old.nonce = keccak256("after-paid-revision");
        bytes memory signature = _signature(gateway.hashClaim(old), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(old, signature);
        assertTrue(gateway.consumedClaimId(old.claimId32));
    }

    function test_SignerRotationBackToOriginalNeverRevivesOldSignatures() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("signer-epoch"), 1 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.startPrank(owner);
        gateway.rotateSigner(vm.addr(OTHER_SIGNER_KEY));
        gateway.rotateSigner(signer);
        vm.stopPrank();
        assertEq(gateway.signerEpoch(), 3);
        vm.expectRevert();
        gateway.claim(a, signature);
        vm.prank(guardian);
        gateway.invalidateAllAuthorizations();
        assertEq(gateway.signerEpoch(), 4);
        a.signerEpoch = gateway.signerEpoch();
        _claim(a);
    }

    function test_ContractSignerUsesERC1271AndChecksCurrentValidity() public {
        BOUTSignatureWallet wallet = new BOUTSignatureWallet(signer);
        vm.prank(owner);
        gateway.rotateSigner(address(wallet));
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("contract-signer"), 1 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        wallet.setEnabled(false);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertFalse(gateway.consumedClaimId(a.claimId32));
        wallet.setEnabled(true);
        gateway.claim(a, signature);
        assertEq(token.balanceOf(alice), 1 ether);
    }

    function test_ClaimTimeBoundariesAreInclusiveAndFailureDoesNotConsume() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("claim-time"), 1 ether);
        a.validAfter = block.timestamp + 10;
        a.deadline = block.timestamp + 20;
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        vm.warp(a.deadline + 1);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertFalse(gateway.usedAuthorizationNonce(a.nonce));
        vm.warp(a.validAfter);
        gateway.claim(a, signature);
        RewardClaimGateway.ClaimAuthorization memory b = _authorization(keccak256("claim-deadline"), 1 ether);
        bytes memory otherSignature = _signature(gateway.hashClaim(b), SIGNER_KEY);
        vm.warp(b.deadline);
        gateway.claim(b, otherSignature);
        assertEq(token.balanceOf(alice), 2 ether);
    }

    function test_ExpiredClaimCanBeReissuedWithoutCreatingNewRight() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("expired-reissue"), 1 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.warp(a.deadline + 1);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertFalse(gateway.consumedClaimId(a.claimId32));
        a.nonce = keccak256("after-expiry-nonce");
        a.validAfter = block.timestamp;
        a.deadline = block.timestamp + 1 hours;
        _claim(a);
        assertTrue(gateway.consumedClaimId(a.claimId32));
    }

    function test_FundingAndDistributionCapsBothEnforced() public {
        vm.startPrank(owner);
        gateway.configureDistribution(DOMAIN, 0, 10 ether, true);
        gateway.configureMintFunding(FUNDING, DOMAIN, 5 ether, true);
        vm.stopPrank();
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("funding-cap"), 6 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertFalse(gateway.consumedClaimId(a.claimId32));
        assertEq(gateway.funding(FUNDING).spent, 0);
        vm.prank(owner);
        gateway.configureMintFunding(FUNDING, DOMAIN, 20 ether, true);
        _claim(a);
        RewardClaimGateway.ClaimAuthorization memory b = _authorization(keccak256("distribution-cap"), 5 ether);
        signature = _signature(gateway.hashClaim(b), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(b, signature);
        assertFalse(gateway.usedAuthorizationNonce(b.nonce));
        assertEq(gateway.distribution(DOMAIN).spent, 6 ether);
        assertEq(gateway.funding(FUNDING).spent, 6 ether);
    }

    function test_FundingAndDistributionConfigurationPreserveSpendAndContext() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("budget-state"), 5 ether);
        _claim(a);
        vm.startPrank(owner);
        gateway.configureDistribution(DOMAIN, 0, 10 ether, false);
        gateway.configureMintFunding(FUNDING, DOMAIN, 10 ether, false);
        gateway.configureDistribution(DOMAIN, 0, 20 ether, true);
        gateway.configureMintFunding(FUNDING, DOMAIN, 20 ether, true);
        vm.expectRevert();
        gateway.configureDistribution(DOMAIN, 0, 4 ether, true);
        vm.expectRevert();
        gateway.configureMintFunding(FUNDING, DOMAIN, 4 ether, true);
        vm.expectRevert();
        gateway.configureDistribution(DOMAIN, 1, CAP, true);
        bytes32 otherDomain = keccak256("another-domain");
        gateway.configureDistribution(otherDomain, 0, CAP, true);
        vm.expectRevert();
        gateway.configureMintFunding(FUNDING, otherDomain, CAP, true);
        vm.stopPrank();
        assertEq(gateway.distribution(DOMAIN).spent, 5 ether);
        assertEq(gateway.funding(FUNDING).spent, 5 ether);
        assertEq(gateway.funding(FUNDING).domainKey32, DOMAIN);
    }

    function test_UnregisteredInactiveAndMismatchedFundingRailsAreRejected() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("inactive-rail"), 1 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.prank(owner);
        gateway.configureMintFunding(FUNDING, DOMAIN, CAP, false);
        vm.expectRevert();
        gateway.claim(a, signature);
        vm.startPrank(owner);
        gateway.configureMintFunding(FUNDING, DOMAIN, CAP, true);
        gateway.configureDistribution(DOMAIN, 0, CAP, false);
        vm.stopPrank();
        vm.expectRevert();
        gateway.claim(a, signature);
        bytes32 otherDomain = keccak256("registered-other-domain");
        vm.startPrank(owner);
        gateway.configureDistribution(DOMAIN, 0, CAP, true);
        gateway.configureDistribution(otherDomain, 0, CAP, true);
        vm.stopPrank();
        a.domainKey32 = otherDomain;
        signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertEq(token.totalMinted(), 0);
    }

    function test_MintFailureRollsBackClaimNonceAndBothBudgets() public {
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("rollback-mint"), 10 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.prank(guardian);
        token.pause();
        vm.expectRevert();
        gateway.claim(a, signature);
        assertFalse(gateway.consumedClaimId(a.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(a.nonce));
        assertEq(gateway.distribution(DOMAIN).spent, 0);
        assertEq(gateway.funding(FUNDING).spent, 0);
        assertEq(token.totalMinted(), 0);
        vm.prank(owner);
        token.unpause();
        gateway.claim(a, signature);
        assertEq(token.balanceOf(alice), 10 ether);
    }

    function test_TokenIssuanceCapFailureRollsBackAndRetryUsesSameClaim() public {
        vm.prank(owner);
        token.setIssuanceLimit(1 ether);
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("token-cap-retry"), 2 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
        assertFalse(gateway.consumedClaimId(a.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(a.nonce));
        assertEq(gateway.funding(FUNDING).spent, 0);
        vm.prank(owner);
        token.setIssuanceLimit(2 ether);
        gateway.claim(a, signature);
        assertEq(token.totalMinted(), 2 ether);
    }

    function test_GatewayPauseDoesNotFreezeExistingTokenTransfersAndRevokeWorks() public {
        _claim(_authorization(keccak256("paid-before-pause"), 5 ether));
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("paused-claim"), 1 ether);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.prank(guardian);
        gateway.pause();
        vm.expectRevert();
        gateway.claim(a, signature);
        vm.prank(alice);
        token.transfer(bob, 1 ether);
        vm.prank(guardian);
        gateway.cancelClaimAuthorization(a.nonce);
        assertTrue(gateway.canceledAuthorizationNonce(a.nonce));
        assertEq(token.balanceOf(bob), 1 ether);
        vm.prank(guardian);
        vm.expectRevert();
        gateway.unpause();
    }

    function test_SignerRelayerAndGuardianCannotEscalatePermissions() public {
        address[3] memory unauthorized = [signer, relayer, guardian];
        for (uint256 i; i < unauthorized.length; ++i) {
            vm.startPrank(unauthorized[i]);
            vm.expectRevert();
            gateway.configureDistribution(DOMAIN, 0, CAP * 2, true);
            vm.expectRevert();
            gateway.configureMintFunding(FUNDING, DOMAIN, CAP * 2, true);
            vm.expectRevert();
            gateway.rotateSigner(unauthorized[i]);
            vm.expectRevert();
            gateway.setGuardian(unauthorized[i]);
            vm.stopPrank();
        }
        vm.startPrank(relayer);
        vm.expectRevert();
        gateway.pause();
        vm.expectRevert();
        gateway.invalidateAllAuthorizations();
        vm.expectRevert();
        gateway.cancelClaimAuthorization(keccak256("unauthorized-revoke"));
        vm.expectRevert();
        gateway.invalidateClaim(keccak256("unauthorized-revision"), 1);
        vm.stopPrank();
    }

    function test_ReentrancyCannotPaySecondValidClaimDuringMint() public {
        BOUTReentrantMintToken maliciousToken = new BOUTReentrantMintToken();
        RewardClaimGateway isolated = RewardClaimGateway(address(new RewardClaimGatewayProxy(
            address(gatewayImplementation),
            abi.encodeCall(RewardClaimGateway.initialize, (address(maliciousToken), owner, signer, guardian))
        )));
        vm.startPrank(owner);
        isolated.configureDistribution(DOMAIN, 0, CAP, true);
        isolated.configureMintFunding(FUNDING, DOMAIN, CAP, true);
        isolated.unpause();
        vm.stopPrank();
        RewardClaimGateway.ClaimAuthorization memory first = _authorization(keccak256("outer-claim"), 1 ether);
        first.token = address(maliciousToken);
        RewardClaimGateway.ClaimAuthorization memory second = _authorization(keccak256("reentrant-claim"), 2 ether);
        second.token = address(maliciousToken);
        bytes memory secondSignature = _signature(isolated.hashClaim(second), SIGNER_KEY);
        maliciousToken.configure(address(isolated), abi.encodeCall(RewardClaimGateway.claim, (second, secondSignature)));
        isolated.claim(first, _signature(isolated.hashClaim(first), SIGNER_KEY));
        assertFalse(maliciousToken.reentrySucceeded());
        assertTrue(isolated.consumedClaimId(first.claimId32));
        assertFalse(isolated.consumedClaimId(second.claimId32));
        assertEq(maliciousToken.totalMinted(), 1 ether);
        assertEq(isolated.funding(FUNDING).spent, 1 ether);
    }

    function test_OnlyOwnerCanUpgradeAndCompleteGatewayStateSurvives() public {
        RewardClaimGateway.ClaimAuthorization memory paid = _authorization(keccak256("paid-before-gateway-upgrade"), 5 ether);
        _claim(paid);
        bytes32 revokedNonce = keccak256("revoked-before-upgrade");
        bytes32 revisionClaim = keccak256("revision-before-upgrade");
        vm.startPrank(guardian);
        gateway.cancelClaimAuthorization(revokedNonce);
        gateway.invalidateClaim(revisionClaim, 4);
        gateway.invalidateAllAuthorizations();
        vm.stopPrank();
        bytes32 separator = gateway.DOMAIN_SEPARATOR();
        BOUTGatewayV2Test next = new BOUTGatewayV2Test();
        vm.prank(signer);
        vm.expectRevert();
        gateway.upgradeToAndCall(address(next), bytes(""));
        vm.prank(owner);
        gateway.upgradeToAndCall(address(next), bytes(""));
        assertEq(BOUTGatewayV2Test(address(gateway)).version(), 2);
        assertEq(gateway.token(), address(token));
        assertEq(gateway.owner(), owner);
        assertEq(gateway.guardian(), guardian);
        assertEq(gateway.signer(), signer);
        assertEq(gateway.signerEpoch(), 2);
        assertTrue(gateway.consumedClaimId(paid.claimId32));
        assertTrue(gateway.usedAuthorizationNonce(paid.nonce));
        assertTrue(gateway.canceledAuthorizationNonce(revokedNonce));
        assertEq(gateway.minimumClaimRevision(revisionClaim), 4);
        assertEq(gateway.DOMAIN_SEPARATOR(), separator);
        assertEq(gateway.distribution(DOMAIN).spent, 5 ether);
        assertEq(gateway.distribution(DOMAIN).cap, CAP);
        assertEq(gateway.funding(FUNDING).spent, 5 ether);
        assertEq(gateway.funding(FUNDING).domainKey32, DOMAIN);
        assertEq(token.gateway(), address(gateway));
        RewardClaimGateway.ClaimAuthorization memory fresh = _authorization(keccak256("after-gateway-upgrade"), 1 ether);
        _claim(fresh);
        assertEq(token.balanceOf(alice), 6 ether);
    }

    function testFuzz_ClaimAmountMatchesMintAndBothBudgets(uint96 rawAmount) public {
        uint256 value = bound(uint256(rawAmount), 1, CAP);
        RewardClaimGateway.ClaimAuthorization memory a = _authorization(keccak256("fuzz-claim"), value);
        _claim(a);
        assertEq(token.totalMinted(), value);
        assertEq(token.balanceOf(alice), value);
        assertEq(gateway.distribution(DOMAIN).spent, value);
        assertEq(gateway.funding(FUNDING).spent, value);
        bytes memory signature = _signature(gateway.hashClaim(a), SIGNER_KEY);
        vm.expectRevert();
        gateway.claim(a, signature);
    }
}
