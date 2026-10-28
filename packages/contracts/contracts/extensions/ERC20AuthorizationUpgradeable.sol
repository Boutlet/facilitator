// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20PermitUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20PermitUpgradeable.sol";
import {SignatureChecker as OZSignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @notice ERC-3009 transfers and ERC-1271 signature overloads for an upgradeable ERC-20.
/// @dev Uses the token's ERC-2612 EIP-712 domain. Permit nonces and ERC-3009
///      authorization nonces are deliberately independent. Canceled and used
///      ERC-3009 authorizations both return true from authorizationState.
abstract contract ERC20AuthorizationUpgradeable is ERC20PermitUpgradeable {
    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 public constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 public constant CANCEL_AUTHORIZATION_TYPEHASH = keccak256(
        "CancelAuthorization(address authorizer,bytes32 nonce)"
    );
    bytes32 private constant PERMIT_BYTES_TYPEHASH = keccak256(
        "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"
    );

    /// @custom:storage-location erc7201:boutlet.storage.ERC20Authorization
    struct ERC20AuthorizationStorage {
        mapping(address authorizer => mapping(bytes32 nonce => bool consumed)) authorizationStates;
    }

    // ERC-7201: keccak256(abi.encode(uint256(keccak256(namespace)) - 1)) & ~bytes32(uint256(0xff)).
    bytes32 private constant ERC20_AUTHORIZATION_STORAGE_LOCATION =
        0x538b62f6b0ab0ca14e6d140170376af4236727f1dbec8163f3fb3278009b6c00;

    error AuthorizationAlreadyUsed(address authorizer, bytes32 nonce);
    error AuthorizationNotYetValid(uint256 validAfter);
    error AuthorizationExpired(uint256 validBefore);
    error InvalidAuthorizationSignature();
    error InvalidAuthorizationReceiver();
    error InvalidAuthorizationWindow();
    error InvalidAuthorizer();
    error InvalidPermitSignature();

    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);
    event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce);

    function authorizationState(address authorizer, bytes32 nonce) public view returns (bool) {
        return _getERC20AuthorizationStorage().authorizationStates[authorizer][nonce];
    }

    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        _transferWithAuthorization(
            TRANSFER_WITH_AUTHORIZATION_TYPEHASH,
            from,
            to,
            value,
            validAfter,
            validBefore,
            nonce,
            abi.encodePacked(r, s, v)
        );
    }

    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external {
        _transferWithAuthorization(
            TRANSFER_WITH_AUTHORIZATION_TYPEHASH,
            from,
            to,
            value,
            validAfter,
            validBefore,
            nonce,
            signature
        );
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        if (to != _msgSender()) revert InvalidAuthorizationReceiver();
        _transferWithAuthorization(
            RECEIVE_WITH_AUTHORIZATION_TYPEHASH,
            from,
            to,
            value,
            validAfter,
            validBefore,
            nonce,
            abi.encodePacked(r, s, v)
        );
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external {
        if (to != _msgSender()) revert InvalidAuthorizationReceiver();
        _transferWithAuthorization(
            RECEIVE_WITH_AUTHORIZATION_TYPEHASH,
            from,
            to,
            value,
            validAfter,
            validBefore,
            nonce,
            signature
        );
    }

    function cancelAuthorization(
        address authorizer,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        _cancelAuthorization(authorizer, nonce, abi.encodePacked(r, s, v));
    }

    function cancelAuthorization(address authorizer, bytes32 nonce, bytes memory signature) external {
        _cancelAuthorization(authorizer, nonce, signature);
    }

    /// @notice Permit extension accepting EOA or ERC-1271 signatures.
    /// @dev Shares the canonical Permit type hash, domain, and sequential nonce
    ///      with the inherited ERC-2612 v/r/s entry point.
    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        bytes memory signature
    ) public virtual {
        if (owner == address(0)) revert ERC20InvalidApprover(owner);
        if (block.timestamp > deadline) revert ERC2612ExpiredSignature(deadline);

        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(PERMIT_BYTES_TYPEHASH, owner, spender, value, _useNonce(owner), deadline))
        );
        if (!OZSignatureChecker.isValidSignatureNow(owner, digest, signature)) {
            revert InvalidPermitSignature();
        }
        _approve(owner, spender, value);
    }

    function _transferWithAuthorization(
        bytes32 typeHash,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) private {
        if (from == address(0)) revert InvalidAuthorizer();
        if (validAfter >= validBefore) revert InvalidAuthorizationWindow();
        // ERC-3009 intentionally uses strict bounds, unlike ERC-2612's deadline.
        if (block.timestamp <= validAfter) revert AuthorizationNotYetValid(validAfter);
        if (block.timestamp >= validBefore) revert AuthorizationExpired(validBefore);
        _requireUnusedAuthorization(from, nonce);

        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(typeHash, from, to, value, validAfter, validBefore, nonce))
        );
        if (!OZSignatureChecker.isValidSignatureNow(from, digest, signature)) {
            revert InvalidAuthorizationSignature();
        }

        _getERC20AuthorizationStorage().authorizationStates[from][nonce] = true;
        emit AuthorizationUsed(from, nonce);
        // Any transfer failure (including pause) rolls back nonce consumption.
        _transfer(from, to, value);
    }

    function _cancelAuthorization(address authorizer, bytes32 nonce, bytes memory signature) private {
        if (authorizer == address(0)) revert InvalidAuthorizer();
        _requireUnusedAuthorization(authorizer, nonce);
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(CANCEL_AUTHORIZATION_TYPEHASH, authorizer, nonce))
        );
        if (!OZSignatureChecker.isValidSignatureNow(authorizer, digest, signature)) {
            revert InvalidAuthorizationSignature();
        }

        _getERC20AuthorizationStorage().authorizationStates[authorizer][nonce] = true;
        emit AuthorizationCanceled(authorizer, nonce);
    }

    function _requireUnusedAuthorization(address authorizer, bytes32 nonce) private view {
        if (authorizationState(authorizer, nonce)) revert AuthorizationAlreadyUsed(authorizer, nonce);
    }

    function _getERC20AuthorizationStorage() private pure returns (ERC20AuthorizationStorage storage $) {
        assembly ("memory-safe") {
            $.slot := ERC20_AUTHORIZATION_STORAGE_LOCATION
        }
    }
}
