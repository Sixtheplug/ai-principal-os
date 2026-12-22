// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice Robinhood Chain Lighter Domain (0x94bAB9693Ba2f6358507eFfcbd372b0660AFfF9d)
///         for directional perp/CLOB hedging and margin management.
interface ILighterDomain {
    function deposit(address token, uint256 amount, address recipient) external;
}
