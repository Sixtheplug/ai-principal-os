// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/ICapitalDriver.sol";

/// @title MorphoYieldDriver
/// @notice ERC-7579-style Capital Driver for idle USDG yield in ERC-4626 Morpho-style vaults.
contract MorphoYieldDriver is ICapitalDriver {
    bytes32 public constant DRIVER_ID = keccak256("MORPHO_YIELD_V1");
    uint8 public constant ACTION_DEPOSIT = 1;
    uint8 public constant ACTION_WITHDRAW = 2;

    address public immutable kernel;
    address public immutable vault;
    uint16 public override maxAllocationBps;
    uint256 public maxSingleDepositUsd18;
    uint256 public depositedUsd18;
    bool public paused;

    event YieldDeposited(uint256 amountUsd18, uint256 totalDepositedUsd18);
    event YieldWithdrawn(uint256 amountUsd18, uint256 totalDepositedUsd18);
    event EmergencyUnwound(uint256 unwoundUsd18);

    error NotKernel();
    error DriverPaused();
    error DepositCapExceeded(uint256 amount, uint256 cap);
    error InsufficientBalance(uint256 requested, uint256 available);
    error InvalidAction(uint8 action);

    modifier onlyKernel() {
        if (msg.sender != kernel) revert NotKernel();
        _;
    }

    constructor(
        address kernel_,
        address vault_,
        uint16 maxAllocationBps_,
        uint256 maxSingleDepositUsd18_
    ) {
        kernel = kernel_;
        vault = vault_;
        maxAllocationBps = maxAllocationBps_;
        maxSingleDepositUsd18 = maxSingleDepositUsd18_;
    }

    function driverId() external pure override returns (bytes32) {
        return DRIVER_ID;
    }

    function trackedValueUsd() external view override returns (uint256) {
        return depositedUsd18;
    }

    /// @notice Decodes (uint8 action, uint256 amountUsd18) and updates tracked vault exposure.
    function executeAction(bytes calldata payload) external override onlyKernel returns (bytes memory) {
        (uint8 action, uint256 amountUsd18) = abi.decode(payload, (uint8, uint256));
        if (action == ACTION_DEPOSIT) {
            if (paused) revert DriverPaused();
            if (amountUsd18 > maxSingleDepositUsd18) {
                revert DepositCapExceeded(amountUsd18, maxSingleDepositUsd18);
            }
            depositedUsd18 += amountUsd18;
            emit YieldDeposited(amountUsd18, depositedUsd18);
            return abi.encode(depositedUsd18);
        } else if (action == ACTION_WITHDRAW) {
            if (amountUsd18 > depositedUsd18) {
                revert InsufficientBalance(amountUsd18, depositedUsd18);
            }
            depositedUsd18 -= amountUsd18;
            emit YieldWithdrawn(amountUsd18, depositedUsd18);
            return abi.encode(depositedUsd18);
        }
        revert InvalidAction(action);
    }

    function emergencyUnwind() external override onlyKernel {
        uint256 unwound = depositedUsd18;
        depositedUsd18 = 0;
        paused = true;
        emit EmergencyUnwound(unwound);
    }
}
