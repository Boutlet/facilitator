// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IFiatTokenMinter {
    function mint(address _to, uint256 _amount) external returns (bool);
}

/// @title TestUSDCFaucet — GIWA Sepolia 테스트용 tUSDC 파우셋
/// @notice 메인넷 USDC(FiatTokenV2_2)와 바이트 수준으로 동일한 토큰을 유지하기 위해
///         토큰 컨트랙트를 수정하지 않고, masterMinter 가 이 컨트랙트를 minter 로
///         등록(configureMinter)하는 방식으로 테스트넷 발행 기능을 붙인다.
///         → masterMinter.configureMinter(faucet, type(uint256).max 또는 충분한 allowance)
contract TestUSDCFaucet {
    IFiatTokenMinter public immutable usdc; // FiatTokenProxy 주소
    address public owner; // 백엔드 지급 키

    uint256 public constant DRIP_AMOUNT = 1_000e6; // 1,000 tUSDC
    uint256 public constant COOLDOWN = 1 days;

    mapping(address => uint256) public lastDripAt;

    event Dripped(address indexed to, uint256 amount);

    constructor(IFiatTokenMinter _usdc) {
        usdc = _usdc;
        owner = msg.sender;
    }

    function setOwner(address _owner) external {
        require(msg.sender == owner, "faucet: not owner");
        owner = _owner;
    }

    function drip() external {
        require(
            block.timestamp - lastDripAt[msg.sender] >= COOLDOWN,
            "faucet: cooldown"
        );
        lastDripAt[msg.sender] = block.timestamp;
        require(usdc.mint(msg.sender, DRIP_AMOUNT), "faucet: mint failed");
        emit Dripped(msg.sender, DRIP_AMOUNT);
    }

    /// @notice 퀘스트 보상 등 백엔드 지급 경로 (지정 수취인) — owner 전용,
    ///         남용 방지는 minter allowance 총량으로 이중 제어
    function dripTo(address to, uint256 amount) external {
        require(msg.sender == owner, "faucet: not owner");
        require(usdc.mint(to, amount), "faucet: mint failed");
        emit Dripped(to, amount);
    }
}
