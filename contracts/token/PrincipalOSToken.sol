// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title PrincipalOSToken (POS)
/// @notice Fixed-supply utility token for PrincipalOS on Robinhood Chain (4663).
///         0% wallet-to-wallet transfer tax. Trade fees (3%) apply exclusively on the
///         PrincipalOSBondingCurve and graduated Uniswap v4 pool, routed to OSTreasuryRouter.
contract PrincipalOSToken {
    string public constant name = "PrincipalOS";
    string public constant symbol = "POS";
    uint8 public constant decimals = 18;

    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 * 1e18;
    uint256 public constant CURVE_SUPPLY = 714_285_714 * 1e18;
    uint256 public constant V4_LP_SUPPLY = 204_081_633 * 1e18;
    uint256 public constant LOCKED_SUPPLY = 81_632_653 * 1e18;

    uint256 public immutable totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    error ZeroAddress();
    error InsufficientBalance();
    error InsufficientAllowance();

    constructor(address bondingCurve_, address lockedHolder_) {
        if (bondingCurve_ == address(0) || lockedHolder_ == address(0)) revert ZeroAddress();
        totalSupply = TOTAL_SUPPLY;

        uint256 curveAllocation = CURVE_SUPPLY + V4_LP_SUPPLY;
        balanceOf[bondingCurve_] = curveAllocation;
        emit Transfer(address(0), bondingCurve_, curveAllocation);

        balanceOf[lockedHolder_] = LOCKED_SUPPLY;
        emit Transfer(address(0), lockedHolder_, LOCKED_SUPPLY);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return _transfer(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 current = allowance[from][msg.sender];
        if (current != type(uint256).max) {
            if (current < amount) revert InsufficientAllowance();
            allowance[from][msg.sender] = current - amount;
        }
        return _transfer(from, to, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal returns (bool) {
        if (to == address(0)) revert ZeroAddress();
        if (balanceOf[from] < amount) revert InsufficientBalance();
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}
