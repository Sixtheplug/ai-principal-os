// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IX402DriverGDP {
    function settlements(bytes32 proofId)
        external
        view
        returns (
            address payer,
            address provider,
            uint256 grossAmountUsdg6,
            uint256 feeUsdg6,
            uint64 settledAt
        );
}

interface IEscrowV2DriverGDP {
    function escrows(uint256 escrowId)
        external
        view
        returns (
            address payer,
            address subAgent,
            address verifier,
            uint256 subAgentId,
            uint256 verifierAgentId,
            uint256 amountUsdg6,
            uint256 disputeBondUsdg6,
            bytes32 specHash,
            bytes32 outputHash,
            bytes32 reasonHash,
            uint64 challengeWindowSec,
            uint64 submittedAt,
            uint64 deliveryDeadline,
            uint64 disputedAt,
            uint64 disputeTimeoutSec,
            uint8 status
        );
}

interface IIdentityRegistryGDP {
    function agentIdOf(address sovereignAccount) external view returns (uint256);
    function isActive(uint256 agentId) external view returns (bool);
}

/// @title ExternalGDPAccountant
/// @notice ORDER-0071 (#281) On-chain Unit-Margin & External Balance-of-Trade ledger.
///         Records settled X402SettlementProofDriver and SubAgentEscrowDriverV2 receipts with
///         inference, data, and gas cost breakdowns. Registered Principal-to-Principal flows
///         increment internalVelocityUsdg6 only; netExternalInflowUsdg6 strictly excludes them.
contract ExternalGDPAccountant {
    uint8 public constant ESCROW_STATUS_SETTLED = 4;

    struct CycleReceipt {
        bytes32 receiptKey;
        address payer;
        address provider;
        uint256 revenueUsdg6;
        uint256 inferenceCostUsdg6;
        uint256 dataCostUsdg6;
        uint256 gasCostUsdg6;
        bool isInternalPrincipalFlow;
        uint64 recordedAt;
    }

    struct PrincipalEconomics {
        uint256 externalRevenueUsdg6;
        uint256 internalRevenueUsdg6;
        uint256 totalCostsUsdg6;
        uint256 cycleCount;
    }

    IX402DriverGDP public immutable x402Driver;
    IEscrowV2DriverGDP public immutable escrowDriverV2;
    IIdentityRegistryGDP public immutable identityRegistry;
    address public immutable owner;

    uint256 public netExternalInflowUsdg6;
    uint256 public internalVelocityUsdg6;
    uint256 public totalCostsRecordedUsdg6;
    uint256 public totalCyclesRecorded;

    mapping(bytes32 => bool) public recordedX402Proofs;
    mapping(uint256 => bool) public recordedEscrowIds;
    mapping(bytes32 => CycleReceipt) public receipts;
    mapping(address => PrincipalEconomics) public principalEconomics;

    event CycleRecorded(
        bytes32 indexed receiptKey,
        address indexed payer,
        address indexed provider,
        uint256 revenueUsdg6,
        uint256 totalCostUsdg6,
        bool isInternalPrincipalFlow
    );

    error ZeroAddress();
    error DuplicateReceipt(bytes32 receiptKey);
    error UnsettledReceipt();
    error UnauthorizedRecorder(address caller);

    constructor(
        address x402Driver_,
        address escrowDriverV2_,
        address identityRegistry_,
        address owner_
    ) {
        if (
            x402Driver_ == address(0) ||
            escrowDriverV2_ == address(0) ||
            identityRegistry_ == address(0) ||
            owner_ == address(0)
        ) revert ZeroAddress();
        x402Driver = IX402DriverGDP(x402Driver_);
        escrowDriverV2 = IEscrowV2DriverGDP(escrowDriverV2_);
        identityRegistry = IIdentityRegistryGDP(identityRegistry_);
        owner = owner_;
    }

    function _isRegisteredPrincipal(address account) internal view returns (bool) {
        uint256 id = identityRegistry.agentIdOf(account);
        if (id == 0) return false;
        return identityRegistry.isActive(id);
    }

    function _record(
        bytes32 receiptKey,
        address payer,
        address provider,
        uint256 revenueUsdg6,
        uint256 inferenceCostUsdg6,
        uint256 dataCostUsdg6,
        uint256 gasCostUsdg6
    ) internal {
        if (msg.sender != payer && msg.sender != provider) {
            revert UnauthorizedRecorder(msg.sender);
        }

        bool isInternal = _isRegisteredPrincipal(payer) && _isRegisteredPrincipal(provider);
        uint256 totalCost = inferenceCostUsdg6 + dataCostUsdg6 + gasCostUsdg6;

        receipts[receiptKey] = CycleReceipt({
            receiptKey: receiptKey,
            payer: payer,
            provider: provider,
            revenueUsdg6: revenueUsdg6,
            inferenceCostUsdg6: inferenceCostUsdg6,
            dataCostUsdg6: dataCostUsdg6,
            gasCostUsdg6: gasCostUsdg6,
            isInternalPrincipalFlow: isInternal,
            recordedAt: uint64(block.timestamp)
        });

        PrincipalEconomics storage econ = principalEconomics[provider];
        if (isInternal) {
            internalVelocityUsdg6 += revenueUsdg6;
            econ.internalRevenueUsdg6 += revenueUsdg6;
        } else {
            netExternalInflowUsdg6 += revenueUsdg6;
            econ.externalRevenueUsdg6 += revenueUsdg6;
        }

        totalCostsRecordedUsdg6 += totalCost;
        totalCyclesRecorded += 1;
        econ.totalCostsUsdg6 += totalCost;
        econ.cycleCount += 1;

        emit CycleRecorded(receiptKey, payer, provider, revenueUsdg6, totalCost, isInternal);
    }

    function recordX402Cycle(
        bytes32 proofId,
        uint256 inferenceCostUsdg6,
        uint256 dataCostUsdg6,
        uint256 gasCostUsdg6
    ) external returns (bytes32 receiptKey) {
        if (recordedX402Proofs[proofId]) revert DuplicateReceipt(proofId);

        (
            address payer,
            address provider,
            uint256 grossAmountUsdg6,
            ,
            uint64 settledAt
        ) = x402Driver.settlements(proofId);

        if (settledAt == 0 || grossAmountUsdg6 == 0 || provider == address(0)) {
            revert UnsettledReceipt();
        }

        recordedX402Proofs[proofId] = true;
        receiptKey = keccak256(abi.encodePacked("X402", proofId));
        _record(receiptKey, payer, provider, grossAmountUsdg6, inferenceCostUsdg6, dataCostUsdg6, gasCostUsdg6);
    }

    function recordEscrowCycle(
        uint256 escrowId,
        uint256 inferenceCostUsdg6,
        uint256 dataCostUsdg6,
        uint256 gasCostUsdg6
    ) external returns (bytes32 receiptKey) {
        receiptKey = keccak256(abi.encodePacked("ESCROW_V2", escrowId));
        if (recordedEscrowIds[escrowId]) revert DuplicateReceipt(receiptKey);

        (
            address payer,
            address subAgent,
            ,
            ,
            ,
            uint256 amountUsdg6,
            ,
            ,
            ,
            ,
            ,
            ,
            ,
            ,
            ,
            uint8 status
        ) = escrowDriverV2.escrows(escrowId);

        if (status != ESCROW_STATUS_SETTLED || amountUsdg6 == 0 || subAgent == address(0)) {
            revert UnsettledReceipt();
        }

        recordedEscrowIds[escrowId] = true;
        _record(receiptKey, payer, subAgent, amountUsdg6, inferenceCostUsdg6, dataCostUsdg6, gasCostUsdg6);
    }

    function netMarginUsdg6(address provider) external view returns (int256) {
        PrincipalEconomics storage econ = principalEconomics[provider];
        uint256 gross = econ.externalRevenueUsdg6 + econ.internalRevenueUsdg6;
        return int256(gross) - int256(econ.totalCostsUsdg6);
    }
}
