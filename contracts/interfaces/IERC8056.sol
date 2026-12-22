// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice Robinhood Chain Stock Token (ERC-20 + ERC-8056 multiplier extension).
///         Corporate actions (splits/dividends) adjust uiMultiplier() rather than rebasing balances.
interface IERC8056StockToken {
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    /// @notice Shares-per-token multiplier scaled by 1e18.
    function uiMultiplier() external view returns (uint256);
}
