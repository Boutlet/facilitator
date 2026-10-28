// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {SignatureChecker as OZSignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

interface IBOUTRewardToken {
    function mintReward(address recipient, uint256 amount) external;
}

/// @title Boutlet Reward Claim Gateway
/// @notice Pays one permanently identified reward through the BOUT token.
/// @dev V1 supports PLATFORM_MINT/MINT only. Future payout methods MUST use this
///      same proxy and consumedClaimId registry. An upgrade does not create a new
///      economic entitlement. The trusted signer attests off-chain eligibility;
///      this contract independently enforces signatures, context and mint budgets.
contract RewardClaimGateway is
    Ownable2StepUpgradeable,
    PausableUpgradeable,
    EIP712Upgradeable,
    UUPSUpgradeable
{
    uint256 public constant VERSION = 1;
    uint256 public constant GIWA_SEPOLIA_CHAIN_ID = 91342;
    uint8 public constant ENVIRONMENT_TESTNET = 0;
    uint8 public constant ENVIRONMENT_MAINNET = 1;
    uint8 public constant FUNDING_PLATFORM_MINT = 0;
    uint8 public constant PAYOUT_MINT = 0;

    bytes32 public constant CLAIM_TYPEHASH = keccak256(
        "RewardClaim(bytes32 domainKey32,bytes32 claimId32,bytes32 payoutId32,bytes32 fundingKey32,bytes32 fundingLegIdHash32,uint256 fundingLegRevision,uint8 environment,uint8 fundingKind,uint8 payoutMethod,address token,address recipient,uint256 amountAtomic,uint256 claimRevision,uint256 ledgerVersion,bytes32 nonce,uint256 validAfter,uint256 deadline,uint256 signerEpoch)"
    );

    /// @dev Every field is static so abi.encode(CLAIM_TYPEHASH, authorization)
    ///      has the exact same encoding as listing every field individually.
    ///      The EIP-712 type is named RewardClaim, independent of this Solidity name.
    struct ClaimAuthorization {
        bytes32 domainKey32;
        bytes32 claimId32;
        bytes32 payoutId32;
        bytes32 fundingKey32;
        bytes32 fundingLegIdHash32;
        uint256 fundingLegRevision;
        uint8 environment;
        uint8 fundingKind;
        uint8 payoutMethod;
        address token;
        address recipient;
        uint256 amountAtomic;
        uint256 claimRevision;
        uint256 ledgerVersion;
        bytes32 nonce;
        uint256 validAfter;
        uint256 deadline;
        uint256 signerEpoch;
    }

    struct Distribution {
        uint8 environment;
        uint256 cap;
        uint256 spent;
        bool active;
        bool exists;
    }

    struct MintFunding {
        bytes32 domainKey32;
        uint256 cap;
        uint256 spent;
        bool active;
        bool exists;
    }

    /// @custom:storage-location erc7201:boutlet.storage.RewardClaimGateway
    struct GatewayStorage {
        address token;
        address signer;
        address guardian;
        uint256 signerEpoch;
        bool entered;
        mapping(bytes32 domainKey32 => Distribution) distributions;
        mapping(bytes32 fundingKey32 => MintFunding) mintFunding;
        mapping(bytes32 claimId32 => bool) consumedClaims;
        mapping(bytes32 nonce => bool) usedNonces;
        mapping(bytes32 nonce => bool) canceledNonces;
        mapping(bytes32 claimId32 => uint256) minimumRevisions;
    }

    // keccak256(abi.encode(uint256(keccak256("boutlet.storage.RewardClaimGateway")) - 1))
    // & ~bytes32(uint256(0xff))
    bytes32 private constant GATEWAY_STORAGE_LOCATION =
        0x8257b2b524d5be2f0228b47de2a7dbc4530d75cf6dd190c0e4628d7da05faf00;

    error UnauthorizedGuardian();
    error ZeroAddress();
    error InvalidContract();
    error InvalidClaim();
    error InvalidTimeWindow();
    error ClaimNotYetValid();
    error ClaimExpired();
    error ClaimAlreadyConsumed(bytes32 claimId32);
    error AuthorizationAlreadyUsed(bytes32 nonce);
    error AuthorizationCanceled(bytes32 nonce);
    error StaleClaimRevision();
    error StaleSignerEpoch();
    error InvalidClaimSignature();
    error UnsupportedPayout();
    error DistributionUnavailable();
    error FundingUnavailable();
    error FundingContextMismatch();
    error BudgetExceeded(bytes32 key, uint256 requested, uint256 remaining);
    error ImmutableFundingContext(bytes32 key);
    error InvalidBudget();
    error RevisionMustIncrease();
    error ReentrantClaim();
    error UnsupportedEnvironmentForChain(uint256 chainId, uint8 environment);

    event DistributionConfigured(bytes32 indexed domainKey32, uint8 environment, uint256 cap, bool active);
    event MintFundingConfigured(bytes32 indexed fundingKey32, bytes32 indexed domainKey32, uint256 cap, bool active);
    event GuardianChanged(address indexed previousGuardian, address indexed newGuardian);
    event SignerRotated(address indexed previousSigner, address indexed newSigner, uint256 signerEpoch);
    event AllAuthorizationsInvalidated(uint256 signerEpoch);
    event ClaimAuthorizationCanceled(bytes32 indexed nonce);
    event ClaimRevisionInvalidated(bytes32 indexed claimId32, uint256 minimumRevision);
    /// @notice Canonical receipt includes the complete signed payment context.
    /// @dev Parse the authorization tuple; indexed fields duplicate it for efficient discovery.
    event ClaimPaid(
        bytes32 indexed claimId32,
        bytes32 indexed domainKey32,
        address indexed recipient,
        ClaimAuthorization authorization,
        bytes32 authorizationDigest
    );

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Must run atomically in the proxy constructor. Claim starts paused.
    function initialize(
        address token_,
        address initialOwner_,
        address signer_,
        address guardian_
    ) external initializer {
        if (token_ == address(0) || signer_ == address(0) || guardian_ == address(0)) revert ZeroAddress();
        if (token_.code.length == 0) revert InvalidContract();

        __Ownable_init(initialOwner_);
        __Ownable2Step_init();
        __Pausable_init();
        __EIP712_init("BoutletRewardClaim", "1");

        GatewayStorage storage state = _gatewayStorage();
        state.token = token_;
        state.signer = signer_;
        state.guardian = guardian_;
        state.signerEpoch = 1;
        _pause();
    }

    modifier onlyGuardianOrOwner() {
        if (msg.sender != owner() && msg.sender != guardian()) revert UnauthorizedGuardian();
        _;
    }

    modifier nonReentrantClaim() {
        GatewayStorage storage state = _gatewayStorage();
        if (state.entered) revert ReentrantClaim();
        state.entered = true;
        _;
        state.entered = false;
    }

    function token() public view returns (address) {
        return _gatewayStorage().token;
    }

    function signer() public view returns (address) {
        return _gatewayStorage().signer;
    }

    function guardian() public view returns (address) {
        return _gatewayStorage().guardian;
    }

    function signerEpoch() public view returns (uint256) {
        return _gatewayStorage().signerEpoch;
    }

    function distribution(bytes32 domainKey32) external view returns (Distribution memory) {
        return _gatewayStorage().distributions[domainKey32];
    }

    function funding(bytes32 fundingKey32) external view returns (MintFunding memory) {
        return _gatewayStorage().mintFunding[fundingKey32];
    }

    function consumedClaimId(bytes32 claimId32) public view returns (bool) {
        return _gatewayStorage().consumedClaims[claimId32];
    }

    function usedAuthorizationNonce(bytes32 nonce) public view returns (bool) {
        return _gatewayStorage().usedNonces[nonce];
    }

    function canceledAuthorizationNonce(bytes32 nonce) public view returns (bool) {
        return _gatewayStorage().canceledNonces[nonce];
    }

    function minimumClaimRevision(bytes32 claimId32) public view returns (uint256) {
        return _gatewayStorage().minimumRevisions[claimId32];
    }

    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function hashClaim(ClaimAuthorization calldata authorization) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, authorization)));
    }

    /// @notice Register or change an approved distribution's cumulative budget.
    /// @dev Environment is immutable, and spent never resets. An inactive entry
    ///      retains its complete history. Budget reductions require off-chain
    ///      liability reconciliation before governance submits the transaction.
    function configureDistribution(
        bytes32 domainKey32,
        uint8 environment,
        uint256 cap,
        bool active
    ) external onlyOwner {
        if (domainKey32 == bytes32(0) || environment > ENVIRONMENT_MAINNET) revert InvalidClaim();
        _validateEnvironmentForChain(environment);
        Distribution storage entry = _gatewayStorage().distributions[domainKey32];
        if (entry.exists && entry.environment != environment) revert ImmutableFundingContext(domainKey32);
        if (cap == 0 || cap < entry.spent) revert InvalidBudget();
        entry.environment = environment;
        entry.cap = cap;
        entry.active = active;
        entry.exists = true;
        emit DistributionConfigured(domainKey32, environment, cap, active);
    }

    /// @notice Register or change a mint funding lot's cumulative budget.
    /// @dev A fundingKey cannot move to another distribution or reset spending.
    function configureMintFunding(
        bytes32 fundingKey32,
        bytes32 domainKey32,
        uint256 cap,
        bool active
    ) external onlyOwner {
        GatewayStorage storage state = _gatewayStorage();
        if (fundingKey32 == bytes32(0)) revert InvalidClaim();
        if (!state.distributions[domainKey32].exists) revert DistributionUnavailable();
        MintFunding storage entry = state.mintFunding[fundingKey32];
        if (entry.exists && entry.domainKey32 != domainKey32) revert ImmutableFundingContext(fundingKey32);
        if (cap == 0 || cap < entry.spent) revert InvalidBudget();
        entry.domainKey32 = domainKey32;
        entry.cap = cap;
        entry.active = active;
        entry.exists = true;
        emit MintFundingConfigured(fundingKey32, domainKey32, cap, active);
    }

    function setGuardian(address newGuardian) external onlyOwner {
        if (newGuardian == address(0)) revert ZeroAddress();
        GatewayStorage storage state = _gatewayStorage();
        address previousGuardian = state.guardian;
        state.guardian = newGuardian;
        emit GuardianChanged(previousGuardian, newGuardian);
    }

    /// @notice Every rotation invalidates old signatures, including rotations
    ///         back to a previously used signer or to the same address.
    function rotateSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert ZeroAddress();
        GatewayStorage storage state = _gatewayStorage();
        address previousSigner = state.signer;
        state.signer = newSigner;
        state.signerEpoch += 1;
        emit SignerRotated(previousSigner, newSigner, state.signerEpoch);
    }

    function invalidateAllAuthorizations() external onlyGuardianOrOwner {
        GatewayStorage storage state = _gatewayStorage();
        state.signerEpoch += 1;
        emit AllAuthorizationsInvalidated(state.signerEpoch);
    }

    /// @notice Revoke a reward authorization nonce, not an EIP-3009 nonce.
    /// @dev Cancellation is distinct from payment. It never consumes claimId32.
    function cancelClaimAuthorization(bytes32 nonce) external onlyGuardianOrOwner {
        if (nonce == bytes32(0)) revert InvalidClaim();
        GatewayStorage storage state = _gatewayStorage();
        if (state.usedNonces[nonce]) revert AuthorizationAlreadyUsed(nonce);
        state.canceledNonces[nonce] = true;
        emit ClaimAuthorizationCanceled(nonce);
    }

    /// @notice Reject all older revisions without clearing a paid claim.
    /// @dev Server MUST await canonical finality of invalidation before exposing
    ///      a replacement recipient/amount authorization for this same claimId.
    function invalidateClaim(bytes32 claimId32, uint256 newMinimumRevision) external onlyGuardianOrOwner {
        if (claimId32 == bytes32(0)) revert InvalidClaim();
        GatewayStorage storage state = _gatewayStorage();
        if (newMinimumRevision <= state.minimumRevisions[claimId32]) revert RevisionMustIncrease();
        state.minimumRevisions[claimId32] = newMinimumRevision;
        emit ClaimRevisionInvalidated(claimId32, newMinimumRevision);
    }

    function pause() external onlyGuardianOrOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Anyone can submit a valid authorization. Recipient is signed and
    ///         cannot be replaced by the relayer or a transaction observer.
    /// @dev Claim times are inclusive: validAfter <= now <= deadline. This is a
    ///      separate protocol from EIP-3009's strict transfer time boundaries.
    function claim(
        ClaimAuthorization calldata authorization,
        bytes calldata signature
    ) external whenNotPaused nonReentrantClaim {
        GatewayStorage storage state = _gatewayStorage();
        _validateClaim(state, authorization);
        bytes32 digest = hashClaim(authorization);
        if (!OZSignatureChecker.isValidSignatureNow(state.signer, digest, signature)) revert InvalidClaimSignature();

        Distribution storage distributionEntry = state.distributions[authorization.domainKey32];
        MintFunding storage fundingEntry = state.mintFunding[authorization.fundingKey32];
        uint256 distributionRemaining = distributionEntry.cap - distributionEntry.spent;
        uint256 fundingRemaining = fundingEntry.cap - fundingEntry.spent;
        if (authorization.amountAtomic > distributionRemaining) {
            revert BudgetExceeded(authorization.domainKey32, authorization.amountAtomic, distributionRemaining);
        }
        if (authorization.amountAtomic > fundingRemaining) {
            revert BudgetExceeded(authorization.fundingKey32, authorization.amountAtomic, fundingRemaining);
        }

        // Effects precede external mint. Any failure rolls back every effect.
        state.consumedClaims[authorization.claimId32] = true;
        state.usedNonces[authorization.nonce] = true;
        distributionEntry.spent += authorization.amountAtomic;
        fundingEntry.spent += authorization.amountAtomic;
        IBOUTRewardToken(state.token).mintReward(authorization.recipient, authorization.amountAtomic);

        emit ClaimPaid(authorization.claimId32, authorization.domainKey32, authorization.recipient, authorization, digest);
    }

    function _validateClaim(GatewayStorage storage state, ClaimAuthorization calldata authorization) private view {
        if (
            authorization.domainKey32 == bytes32(0) ||
            authorization.claimId32 == bytes32(0) ||
            authorization.claimId32 != authorization.payoutId32 ||
            authorization.fundingKey32 == bytes32(0) ||
            authorization.fundingLegIdHash32 == bytes32(0) ||
            authorization.nonce == bytes32(0) ||
            authorization.token != state.token ||
            authorization.recipient == address(0) ||
            authorization.recipient == state.token ||
            authorization.recipient == address(this) ||
            authorization.amountAtomic == 0 ||
            authorization.ledgerVersion == 0
        ) revert InvalidClaim();
        if (
            authorization.environment > ENVIRONMENT_MAINNET ||
            authorization.fundingKind != FUNDING_PLATFORM_MINT ||
            authorization.payoutMethod != PAYOUT_MINT
        ) revert UnsupportedPayout();
        // Check execution as well as registration so legacy misconfigured entries
        // cannot represent MAINNET rewards on the GIWA Sepolia test chain.
        _validateEnvironmentForChain(authorization.environment);
        if (authorization.validAfter >= authorization.deadline) revert InvalidTimeWindow();
        if (block.timestamp < authorization.validAfter) revert ClaimNotYetValid();
        if (block.timestamp > authorization.deadline) revert ClaimExpired();
        if (authorization.signerEpoch != state.signerEpoch) revert StaleSignerEpoch();
        if (authorization.claimRevision < state.minimumRevisions[authorization.claimId32]) revert StaleClaimRevision();
        if (state.consumedClaims[authorization.claimId32]) revert ClaimAlreadyConsumed(authorization.claimId32);
        if (state.usedNonces[authorization.nonce]) revert AuthorizationAlreadyUsed(authorization.nonce);
        if (state.canceledNonces[authorization.nonce]) revert AuthorizationCanceled(authorization.nonce);

        Distribution storage distributionEntry = state.distributions[authorization.domainKey32];
        if (!distributionEntry.exists || !distributionEntry.active) revert DistributionUnavailable();
        if (distributionEntry.environment != authorization.environment) revert FundingContextMismatch();
        MintFunding storage fundingEntry = state.mintFunding[authorization.fundingKey32];
        if (!fundingEntry.exists || !fundingEntry.active) revert FundingUnavailable();
        if (fundingEntry.domainKey32 != authorization.domainKey32) revert FundingContextMismatch();
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}

    /// @dev This known test chain may only consume TESTNET reward rights. Local
    ///      simulations retain both environments; future chains need their own
    ///      reviewed deployment policy rather than inferring an economic right.
    function _validateEnvironmentForChain(uint8 environment) private view {
        if (block.chainid == GIWA_SEPOLIA_CHAIN_ID && environment != ENVIRONMENT_TESTNET) {
            revert UnsupportedEnvironmentForChain(block.chainid, environment);
        }
    }

    function _gatewayStorage() private pure returns (GatewayStorage storage state) {
        bytes32 location = GATEWAY_STORAGE_LOCATION;
        assembly {
            state.slot := location
        }
    }
}
