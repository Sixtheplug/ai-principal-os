// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice ERC-8004 Identity, Reputation, and Validation anchor interface.
interface IERC8004Registry {
    function agentIdOf(address sovereignAccount) external view returns (uint256);
    function isActive(uint256 agentId) external view returns (bool);
}
