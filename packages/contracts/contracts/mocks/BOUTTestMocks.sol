// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {BOUTToken} from "../BOUTToken.sol";
import {RewardClaimGateway} from "../RewardClaimGateway.sol";

/// @dev Test-only wallet with revocable ERC-1271 signatures.
contract BOUTSignatureWallet is IERC1271 {
    address public immutable signer;
    bool public enabled = true;

    constructor(address signer_) {
        signer = signer_;
    }

    function setEnabled(bool value) external {
        enabled = value;
    }

    function isValidSignature(bytes32 digest, bytes memory signature) external view returns (bytes4) {
        (address recovered, ECDSA.RecoverError error,) = ECDSA.tryRecover(digest, signature);
        return enabled && error == ECDSA.RecoverError.NoError && recovered == signer
            ? IERC1271.isValidSignature.selector
            : bytes4(0xffffffff);
    }
}

/// @dev Test-only upgrade adds no storage and uses the inherited V1 initializer.
/// @custom:oz-upgrades-unsafe-allow missing-initializer
contract BOUTTokenV2Test is BOUTToken {
    function version() external pure returns (uint256) {
        return 2;
    }
}

/// @dev Test-only upgrade adds no storage and uses the inherited V1 initializer.
/// @custom:oz-upgrades-unsafe-allow missing-initializer
contract BOUTGatewayV2Test is RewardClaimGateway {
    function version() external pure returns (uint256) {
        return 2;
    }
}

/// @dev Simulates a hostile future token implementation trying to reenter the Gateway.
contract BOUTReentrantMintToken {
    address public gateway;
    bytes public callback;
    bool public reentrySucceeded;
    uint256 public totalMinted;

    function configure(address gateway_, bytes calldata callback_) external {
        gateway = gateway_;
        callback = callback_;
    }

    function mintReward(address, uint256 value) external {
        require(msg.sender == gateway, "test: only gateway");
        (reentrySucceeded,) = gateway.call(callback);
        totalMinted += value;
    }
}
