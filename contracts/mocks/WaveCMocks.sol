// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../token/PrincipalOSBondingCurve.sol";

contract MockDcapVerifier {
    bool public shouldPass = true;

    function setShouldPass(bool pass_) external {
        shouldPass = pass_;
    }

    function verifyQuote(bytes calldata, bytes32, address) external view returns (bool) {
        return shouldPass;
    }
}

contract MockEscrowProofVerifier {
    mapping(bytes32 => bool) public settled;

    function setSettled(bytes32 proof, bool ok) external {
        settled[proof] = ok;
    }

    function isSettledProof(bytes32 proof, address, address) external view returns (bool) {
        return settled[proof];
    }
}

interface IERC20MockPull {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

contract MockBridgeAdapter {
    address public lastToken;
    uint256 public lastAmount;
    uint256 public lastDstChainId;
    address public lastDstRecipient;
    uint256 public lastMinAmountOut;
    uint64 public lastDeadline;
    uint256 public callCount;

    function bridgeOut(
        address token,
        uint256 amount,
        uint256 dstChainId,
        address dstRecipient,
        uint256 minAmountOut,
        uint64 deadline
    ) external returns (bytes32 adapterRef) {
        require(IERC20MockPull(token).transferFrom(msg.sender, address(this), amount), "ADAPTER_PULL_FAIL");
        lastToken = token;
        lastAmount = amount;
        lastDstChainId = dstChainId;
        lastDstRecipient = dstRecipient;
        lastMinAmountOut = minAmountOut;
        lastDeadline = deadline;
        callCount += 1;
        return keccak256(abi.encode(token, amount, dstChainId, dstRecipient, callCount));
    }
}

contract MockPoolManagerV4 {
    mapping(bytes32 => uint160) public poolSqrtPriceX96;
    bool public initializedAlready;

    function presetPoolPrice(bytes32 poolId, uint160 sqrtPriceX96) external {
        poolSqrtPriceX96[poolId] = sqrtPriceX96;
    }

    function getSlot0(bytes32 poolId) external view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee) {
        return (poolSqrtPriceX96[poolId], 0, 0, 0);
    }

    function initialize(PoolKeyV4 calldata key, uint160 sqrtPriceX96) external returns (int24 tick) {
        bytes32 poolId = keccak256(abi.encode(key));
        if (poolSqrtPriceX96[poolId] != 0) revert("POOL_ALREADY_INITIALIZED");
        poolSqrtPriceX96[poolId] = sqrtPriceX96;
        initializedAlready = true;
        return 0;
    }

    function unlock(bytes calldata data) external returns (bytes memory) {
        (, , uint256 ethAmt, uint256 tokAmt) = abi.decode(
            data,
            (uint8, PoolKeyV4, uint256, uint256)
        );
        return abi.encode(ethAmt, tokAmt);
    }
}
