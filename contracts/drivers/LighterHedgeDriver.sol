// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/ICapitalDriver.sol";

/// @notice Robinhood Chain Lighter RH Domain deposit interface (0x94bAB9693Ba2f6358507eFfcbd372b0660AFfF9d).
interface ILighterRHDomain {
    function deposit(address _to, uint16 _accountIndex, uint8 _assetIndex, uint256 _amount) external;
}

/// @title LighterHedgeDriver
/// @notice ERC-7579-style Capital Driver for Lighter RH (Chain ID 466324) perp/CLOB hedging.
///         Enforces USDG asset index (3) on deposits and applies a staleness haircut on
///         zk equity snapshots older than maxEquityAgeSec.
contract LighterHedgeDriver is ICapitalDriver {
    bytes32 public constant DRIVER_ID = keccak256("LIGHTER_HEDGE_V1");
    uint8 public constant USDG_ASSET_INDEX = 3;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    uint8 public constant ACTION_DEPOSIT = 1;
    uint8 public constant ACTION_SYNC_EQUITY = 2;

    address public immutable kernel;
    address public immutable lighterDomain;
    uint16 public override maxAllocationBps;
    uint16 public equityStalenessHaircutBps;
    uint32 public maxEquityAgeSec;

    uint256 public lastReportedEquityUsd18;
    uint64 public lastEquityTimestamp;
    bool public paused;

    event LighterDepositBuilt(address indexed to, uint16 accountIndex, uint8 assetIndex, uint256 amount);
    event LighterEquitySynced(uint256 rawEquityUsd18, uint64 observedAt);
    event EmergencyUnwound(uint256 clearedEquityUsd18);

    error NotKernel();
    error DriverPaused();
    error InvalidAssetIndex(uint8 assetIndex);
    error InvalidAction(uint8 action);
    error FutureTimestamp(uint64 observedAt, uint64 nowTs);

    modifier onlyKernel() {
        if (msg.sender != kernel) revert NotKernel();
        _;
    }

    constructor(
        address kernel_,
        address lighterDomain_,
        uint16 maxAllocationBps_,
        uint16 equityStalenessHaircutBps_,
        uint32 maxEquityAgeSec_
    ) {
        kernel = kernel_;
        lighterDomain = lighterDomain_;
        maxAllocationBps = maxAllocationBps_;
        equityStalenessHaircutBps = equityStalenessHaircutBps_;
        maxEquityAgeSec = maxEquityAgeSec_ == 0 ? 120 : maxEquityAgeSec_;
    }

    function driverId() external pure override returns (bytes32) {
        return DRIVER_ID;
    }

    /// @notice Returns reported Lighter zk equity adjusted by staleness haircut if stale.
    function trackedValueUsd() public view override returns (uint256) {
        if (lastReportedEquityUsd18 == 0) return 0;
        if (block.timestamp > uint256(lastEquityTimestamp) + maxEquityAgeSec) {
            return (lastReportedEquityUsd18 * (BPS_DENOMINATOR - equityStalenessHaircutBps)) / BPS_DENOMINATOR;
        }
        return lastReportedEquityUsd18;
    }

    /// @notice Builds exact ABI calldata for ILighterRHDomain.deposit enforcing _assetIndex == 3 (USDG).
    function encodeDepositCalldata(
        address to,
        uint16 accountIndex,
        uint8 assetIndex,
        uint256 amount
    ) public pure returns (bytes memory) {
        if (assetIndex != USDG_ASSET_INDEX) revert InvalidAssetIndex(assetIndex);
        return abi.encodeWithSelector(ILighterRHDomain.deposit.selector, to, accountIndex, assetIndex, amount);
    }

    function executeAction(bytes calldata payload) external override onlyKernel returns (bytes memory) {
        uint8 action = abi.decode(payload, (uint8));
        if (action == ACTION_DEPOSIT) {
            if (paused) revert DriverPaused();
            (, address to, uint16 accountIndex, uint8 assetIndex, uint256 amount) =
                abi.decode(payload, (uint8, address, uint16, uint8, uint256));
            bytes memory calldataBytes = encodeDepositCalldata(to, accountIndex, assetIndex, amount);
            emit LighterDepositBuilt(to, accountIndex, assetIndex, amount);
            return calldataBytes;
        } else if (action == ACTION_SYNC_EQUITY) {
            (, uint256 equityUsd18, uint64 observedAt) = abi.decode(payload, (uint8, uint256, uint64));
            if (observedAt > uint64(block.timestamp)) revert FutureTimestamp(observedAt, uint64(block.timestamp));
            lastReportedEquityUsd18 = equityUsd18;
            lastEquityTimestamp = observedAt;
            emit LighterEquitySynced(equityUsd18, observedAt);
            return abi.encode(trackedValueUsd());
        }
        revert InvalidAction(action);
    }

    function emergencyUnwind() external override onlyKernel {
        uint256 cleared = lastReportedEquityUsd18;
        lastReportedEquityUsd18 = 0;
        lastEquityTimestamp = uint64(block.timestamp);
        paused = true;
        emit EmergencyUnwound(cleared);
    }
}
