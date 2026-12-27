// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IRevERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IRevOSTreasuryRouter {
    function depositUsdgRevenue(uint8 bucket, uint256 amount) external;
}

/// @title RevenueSplitter
/// @notice Deterministic basis-point USDG revenue splitter for multi-Principal swarms.
///         Always routes 300 bps (3%) OS maintenance fee directly to OSTreasuryRouter first,
///         then distributes the remaining 97% across recipients per immutable bps shares.
contract RevenueSplitter {
    uint256 public constant BPS_DENOM = 10_000;
    uint256 public constant OS_FEE_BPS = 300;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    IRevERC20 public immutable usdg;
    address public immutable osTreasury;
    address[] public recipients;
    uint16[] public sharesBps;
    uint256 public totalDistributed;
    uint256 public totalOsFeesRemitted;

    event RevenueDistributed(uint256 grossAmount, uint256 osFee, uint256 netPool);

    error ZeroAddress();
    error InvalidShares();
    error NothingToDistribute();
    error TransferFailed();

    constructor(address usdg_, address osTreasury_, address[] memory recipients_, uint16[] memory sharesBps_) {
        if (usdg_ == address(0) || osTreasury_ == address(0)) revert ZeroAddress();
        if (recipients_.length == 0 || recipients_.length != sharesBps_.length) revert InvalidShares();
        uint256 sum = 0;
        for (uint256 i = 0; i < recipients_.length; i++) {
            if (recipients_[i] == address(0)) revert ZeroAddress();
            sum += sharesBps_[i];
            recipients.push(recipients_[i]);
            sharesBps.push(sharesBps_[i]);
        }
        if (sum != BPS_DENOM) revert InvalidShares();
        usdg = IRevERC20(usdg_);
        osTreasury = osTreasury_;
    }

    function recipientsCount() external view returns (uint256) {
        return recipients.length;
    }

    function distribute() external returns (uint256 osFee, uint256 netPool) {
        uint256 bal = usdg.balanceOf(address(this));
        if (bal == 0) revert NothingToDistribute();

        osFee = (bal * OS_FEE_BPS) / BPS_DENOM;
        netPool = bal - osFee;

        if (osFee > 0) {
            if (!usdg.transfer(osTreasury, osFee)) revert TransferFailed();
            totalOsFeesRemitted += osFee;
        }

        uint256 remaining = netPool;
        uint256 len = recipients.length;
        for (uint256 i = 0; i < len; i++) {
            uint256 payout = (i + 1 == len) ? remaining : (netPool * sharesBps[i]) / BPS_DENOM;
            remaining -= payout;
            if (payout > 0) {
                if (!usdg.transfer(recipients[i], payout)) revert TransferFailed();
            }
        }

        totalDistributed += bal;
        emit RevenueDistributed(bal, osFee, netPool);
    }
}
