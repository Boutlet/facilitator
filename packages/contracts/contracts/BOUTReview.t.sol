// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {BOUTFixture} from "./BOUTSystem.t.sol";
import {BOUTToken} from "./BOUTToken.sol";
import {BOUTTokenProxy} from "./BOUTTokenProxy.sol";
import {RewardClaimGateway} from "./RewardClaimGateway.sol";
import {RewardClaimGatewayProxy} from "./RewardClaimGatewayProxy.sol";

contract BOUTDeploymentReviewTest is BOUTFixture {
    function test_TokenProxyRejectsEmptyInitializationBeforeDelegatecall() public {
        vm.expectRevert(BOUTTokenProxy.MissingInitializationData.selector);
        new BOUTTokenProxy(address(tokenImplementation), bytes(""));
    }

    function test_GatewayProxyRejectsEmptyInitializationBeforeDelegatecall() public {
        vm.expectRevert(RewardClaimGatewayProxy.MissingInitializationData.selector);
        new RewardClaimGatewayProxy(address(gatewayImplementation), bytes(""));
    }

    function test_TokenProxyRejectsSuccessfulViewCallAsInitialization() public {
        // Calling name() through an unguarded ERC1967 constructor succeeds but
        // does not initialize the token, leaving a takeover opportunity.
        vm.expectRevert(BOUTTokenProxy.InvalidInitializationData.selector);
        new BOUTTokenProxy(address(tokenImplementation), abi.encodeWithSignature("name()"));
        vm.expectRevert(BOUTTokenProxy.InvalidInitializationData.selector);
        new BOUTTokenProxy(
            address(tokenImplementation),
            abi.encodeWithSignature("name(address,address,uint256)", owner, guardian, CAP)
        );
    }

    function test_GatewayProxyRejectsSuccessfulViewCallAsInitialization() public {
        vm.expectRevert(RewardClaimGatewayProxy.InvalidInitializationData.selector);
        new RewardClaimGatewayProxy(address(gatewayImplementation), abi.encodeWithSignature("owner()"));
        vm.expectRevert(RewardClaimGatewayProxy.InvalidInitializationData.selector);
        new RewardClaimGatewayProxy(
            address(gatewayImplementation),
            abi.encodeWithSignature("owner(address,address,address,address)", address(token), owner, signer, guardian)
        );
    }

    function test_ProxiesRejectTruncatedOrExtendedInitializerArguments() public {
        bytes memory tokenInitialization = abi.encodeCall(BOUTToken.initialize, (owner, guardian, CAP));
        bytes memory gatewayInitialization = abi.encodeCall(
            RewardClaimGateway.initialize, (address(token), owner, signer, guardian)
        );
        vm.expectRevert(BOUTTokenProxy.InvalidInitializationData.selector);
        new BOUTTokenProxy(address(tokenImplementation), abi.encodePacked(tokenInitialization, bytes1(0)));
        vm.expectRevert(RewardClaimGatewayProxy.InvalidInitializationData.selector);
        new RewardClaimGatewayProxy(address(gatewayImplementation), abi.encodePacked(gatewayInitialization, bytes1(0)));
        vm.expectRevert(BOUTTokenProxy.InvalidInitializationData.selector);
        new BOUTTokenProxy(address(tokenImplementation), abi.encodeWithSelector(BOUTToken.initialize.selector));
        vm.expectRevert(RewardClaimGatewayProxy.InvalidInitializationData.selector);
        new RewardClaimGatewayProxy(address(gatewayImplementation), abi.encodeWithSelector(RewardClaimGateway.initialize.selector));
    }

    function test_ProxiesAcceptTheirExactInitializersAndInitializeAtomically() public {
        BOUTToken freshToken = BOUTToken(address(new BOUTTokenProxy(
            address(tokenImplementation),
            abi.encodeCall(BOUTToken.initialize, (owner, guardian, CAP))
        )));
        RewardClaimGateway freshGateway = RewardClaimGateway(address(new RewardClaimGatewayProxy(
            address(gatewayImplementation),
            abi.encodeCall(RewardClaimGateway.initialize, (address(freshToken), owner, signer, guardian))
        )));
        assertEq(freshToken.owner(), owner);
        assertEq(freshToken.guardian(), guardian);
        assertEq(freshGateway.owner(), owner);
        assertEq(freshGateway.signer(), signer);
        assertTrue(freshGateway.paused());
        vm.expectRevert();
        freshToken.initialize(owner, guardian, CAP);
        vm.expectRevert();
        freshGateway.initialize(address(freshToken), owner, signer, guardian);
    }

    function test_GiwaSepoliaRejectsMainnetDistributionRegistration() public {
        vm.chainId(91342);
        bytes32 mainnetDomain = keccak256("review-mainnet-domain");
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(RewardClaimGateway.UnsupportedEnvironmentForChain.selector, 91342, uint8(1)));
        gateway.configureDistribution(mainnetDomain, 1, CAP, true);
        assertFalse(gateway.distribution(mainnetDomain).exists);
    }

    function test_GiwaSepoliaPaysTestnetRights() public {
        vm.chainId(91342);
        RewardClaimGateway.ClaimAuthorization memory authorization = _authorization(keccak256("review-testnet"), 3 ether);
        _claim(authorization);
        assertTrue(gateway.consumedClaimId(authorization.claimId32));
        assertEq(token.balanceOf(alice), 3 ether);
    }

    function test_LocalSimulationCanModelMainnetRights() public {
        vm.chainId(31337);
        (bytes32 mainnetDomain, bytes32 mainnetFunding) = _configureMainnetSimulation();
        RewardClaimGateway.ClaimAuthorization memory authorization = _authorization(keccak256("review-local-mainnet"), 4 ether);
        authorization.domainKey32 = mainnetDomain;
        authorization.fundingKey32 = mainnetFunding;
        authorization.environment = 1;
        _claim(authorization);
        assertTrue(gateway.consumedClaimId(authorization.claimId32));
        assertEq(token.balanceOf(alice), 4 ether);
    }

    function test_GiwaSepoliaRejectsLegacyMainnetEntryEvenWithValidCurrentChainSignature() public {
        vm.chainId(31337);
        (bytes32 mainnetDomain, bytes32 mainnetFunding) = _configureMainnetSimulation();
        // Emulate an entry stored by a predecessor that allowed the wrong
        // economic environment. Re-sign on 91342 so EIP-712 replay checks alone
        // cannot explain the rejection.
        vm.chainId(91342);
        RewardClaimGateway.ClaimAuthorization memory authorization = _authorization(keccak256("review-legacy-mainnet"), 5 ether);
        authorization.domainKey32 = mainnetDomain;
        authorization.fundingKey32 = mainnetFunding;
        authorization.environment = 1;
        bytes memory signature = _signature(gateway.hashClaim(authorization), SIGNER_KEY);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(RewardClaimGateway.UnsupportedEnvironmentForChain.selector, 91342, uint8(1)));
        gateway.claim(authorization, signature);
        assertFalse(gateway.consumedClaimId(authorization.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(authorization.nonce));
        assertEq(gateway.distribution(mainnetDomain).spent, 0);
        assertEq(gateway.funding(mainnetFunding).spent, 0);
        assertEq(token.balanceOf(alice), 0);
    }

    function test_OverallocatedConfigurationStillEnforcesEveryCumulativePaymentCap() public {
        bytes32 otherFunding = keccak256("review-overallocated-second-lot");
        bytes32 otherDomain = keccak256("review-overallocated-second-distribution");
        bytes32 thirdFunding = keccak256("review-overallocated-third-lot");
        vm.startPrank(owner);
        token.setIssuanceLimit(12 ether);
        gateway.configureDistribution(DOMAIN, 0, 10 ether, true);
        gateway.configureMintFunding(FUNDING, DOMAIN, 10 ether, true);
        gateway.configureMintFunding(otherFunding, DOMAIN, 10 ether, true);
        gateway.configureDistribution(otherDomain, 0, 10 ether, true);
        gateway.configureMintFunding(thirdFunding, otherDomain, 10 ether, true);
        vm.stopPrank();

        // Caps are independent execution ceilings, not reservations whose sums
        // are guaranteed to fit another cap when governance configures them.
        assertGt(gateway.funding(FUNDING).cap + gateway.funding(otherFunding).cap, gateway.distribution(DOMAIN).cap);
        assertGt(gateway.distribution(DOMAIN).cap + gateway.distribution(otherDomain).cap, token.issuanceLimit());

        _claim(_authorization(keccak256("review-first-lot-six"), 6 ether));
        RewardClaimGateway.ClaimAuthorization memory distributionFailure = _authorization(
            keccak256("review-second-lot-five-fails"), 5 ether
        );
        distributionFailure.fundingKey32 = otherFunding;
        bytes memory signature = _signature(gateway.hashClaim(distributionFailure), SIGNER_KEY);
        vm.expectRevert(abi.encodeWithSelector(RewardClaimGateway.BudgetExceeded.selector, DOMAIN, 5 ether, 4 ether));
        gateway.claim(distributionFailure, signature);
        assertFalse(gateway.consumedClaimId(distributionFailure.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(distributionFailure.nonce));
        assertEq(gateway.distribution(DOMAIN).spent, 6 ether);
        assertEq(gateway.funding(FUNDING).spent, 6 ether);
        assertEq(gateway.funding(otherFunding).spent, 0);
        assertEq(token.totalMinted(), 6 ether);

        RewardClaimGateway.ClaimAuthorization memory fillDistribution = _authorization(
            keccak256("review-second-lot-four-pays"), 4 ether
        );
        fillDistribution.fundingKey32 = otherFunding;
        _claim(fillDistribution);
        assertEq(gateway.distribution(DOMAIN).spent, 10 ether);
        assertEq(gateway.funding(otherFunding).spent, 4 ether);

        RewardClaimGateway.ClaimAuthorization memory tokenFailure = _authorization(
            keccak256("review-second-distribution-three-fails"), 3 ether
        );
        tokenFailure.domainKey32 = otherDomain;
        tokenFailure.fundingKey32 = thirdFunding;
        signature = _signature(gateway.hashClaim(tokenFailure), SIGNER_KEY);
        vm.expectRevert(BOUTToken.IssuanceLimitExceeded.selector);
        gateway.claim(tokenFailure, signature);
        assertFalse(gateway.consumedClaimId(tokenFailure.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(tokenFailure.nonce));
        assertEq(gateway.distribution(otherDomain).spent, 0);
        assertEq(gateway.funding(thirdFunding).spent, 0);
        assertEq(token.totalMinted(), 10 ether);

        RewardClaimGateway.ClaimAuthorization memory fillTokenLimit = _authorization(
            keccak256("review-second-distribution-two-pays"), 2 ether
        );
        fillTokenLimit.domainKey32 = otherDomain;
        fillTokenLimit.fundingKey32 = thirdFunding;
        _claim(fillTokenLimit);
        assertEq(token.totalMinted(), 12 ether);
        assertEq(token.totalSupply(), 12 ether);
        assertEq(gateway.distribution(otherDomain).spent, 2 ether);
        assertEq(gateway.funding(thirdFunding).spent, 2 ether);

        // Governance may raise issuance after minting; this never resets the
        // cumulative counter. The original failed right and nonce can retry.
        vm.prank(owner);
        token.setIssuanceLimit(15 ether);
        assertEq(token.totalMinted(), 12 ether);
        assertEq(token.totalSupply(), 12 ether);
        gateway.claim(tokenFailure, signature);
        assertTrue(gateway.consumedClaimId(tokenFailure.claimId32));
        assertTrue(gateway.usedAuthorizationNonce(tokenFailure.nonce));
        assertFalse(gateway.consumedClaimId(distributionFailure.claimId32));
        assertFalse(gateway.usedAuthorizationNonce(distributionFailure.nonce));
        assertEq(gateway.distribution(DOMAIN).spent, 10 ether);
        assertEq(gateway.distribution(otherDomain).spent, 5 ether);
        assertEq(gateway.funding(thirdFunding).spent, 5 ether);
        assertEq(token.totalMinted(), 15 ether);
        assertEq(token.totalSupply(), 15 ether);
        assertEq(token.balanceOf(alice), 15 ether);
    }

    function _configureMainnetSimulation() private returns (bytes32 domain, bytes32 fundingKey) {
        domain = keccak256("review-simulation-mainnet-domain");
        fundingKey = keccak256("review-simulation-mainnet-funding");
        vm.startPrank(owner);
        gateway.configureDistribution(domain, 1, CAP, true);
        gateway.configureMintFunding(fundingKey, domain, CAP, true);
        vm.stopPrank();
    }
}
