// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title ICapitalDriver
/// @notice ERC-7579-style permission-scoped Capital Driver sandbox interface for PrincipalOS.
interface ICapitalDriver {
    /// @notice Stable identifier for the driver module (e.g. keccak256("MORPHO_YIELD_V1")).
    function driverId() external pure returns (bytes32);

    /// @notice Maximum share of principal equity (in bps, out of 10,000) this driver may manage.
    function maxAllocationBps() external view returns (uint16);

    /// @notice Current USD value tracked by this driver (scaled 1e18).
    function trackedValueUsd() external view returns (uint256);

    /// @notice Execute a scoped driver action encoded by the kernel or authorized runtime.
    function executeAction(bytes calldata payload) external returns (bytes memory);

    /// @notice Unwind positions back to safe collateral / paused state during emergencies.
    function emergencyUnwind() external;
}
