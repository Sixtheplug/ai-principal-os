// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice Arbitrum Nitro ArbGasInfo precompile at 0x000000000000000000000000000000000000006C.
interface IArbGasInfo {
    /// @notice Returns (perL2Tx, perL1CalldataByte, perStorageAllocation, perArbGasBase, perArbGasCongestion, perArbGasTotal).
    function getPricesInWei()
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256);

    function getL1BaseFeeEstimate() external view returns (uint256);
}
