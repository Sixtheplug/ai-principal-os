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
    mapping(address => address) public principalAffiliateOf;

    event AffiliateRegistered(address indexed principal, address indexed affiliate);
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
    error UnverifiedCostReceipt();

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

    error AffiliateAlreadyBound();
    error InvalidAffiliateConsent();

    function registerAffiliate(address affiliate, bytes calldata affiliateConsentSig) external {
        if (affiliate == address(0)) revert ZeroAddress();
        if (!_isRegisteredPrincipal(msg.sender)) revert UnauthorizedRecorder(msg.sender);
        if (principalAffiliateOf[affiliate] != address(0)) revert AffiliateAlreadyBound();
        if (affiliateConsentSig.length != 65) revert InvalidAffiliateConsent();
        bytes32 structHash = keccak256(abi.encode(block.chainid, address(this), msg.sender, affiliate));
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", structHash));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(affiliateConsentSig.offset)
            s := calldataload(add(affiliateConsentSig.offset, 32))
            v := byte(0, calldataload(add(affiliateConsentSig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidAffiliateConsent();
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != affiliate) revert InvalidAffiliateConsent();

        principalAffiliateOf[affiliate] = msg.sender;
        emit AffiliateRegistered(msg.sender, affiliate);
    }

    function _isRegisteredPrincipal(address account) internal view returns (bool) {
        uint256 id = identityRegistry.agentIdOf(account);
        if (id == 0) return false;
        return identityRegistry.isActive(id);
    }

    function _isInternalFlow(address payer, address provider) internal view returns (bool) {
        if (payer == provider) return true;
        address pRoot = principalAffiliateOf[payer] != address(0) ? principalAffiliateOf[payer] : payer;
        address vRoot = principalAffiliateOf[provider] != address(0) ? principalAffiliateOf[provider] : provider;
        if (pRoot == vRoot) return true;
        if (_isRegisteredPrincipal(pRoot) && _isRegisteredPrincipal(vRoot)) return true;
        return false;
    }

    function _verifyCostReceipt(
        bytes32 receiptKey,
        uint256 inferenceCostUsdg6,
        uint256 dataCostUsdg6,
        uint256 gasCostUsdg6,
        bytes32 costReceiptHash,
        bytes calldata costSig
    ) internal view {
        uint256 totalCost = inferenceCostUsdg6 + dataCostUsdg6 + gasCostUsdg6;
        if (totalCost == 0) return;
        if (costReceiptHash == bytes32(0) || costSig.length != 65) revert UnverifiedCostReceipt();
        bytes32 structHash = keccak256(
            abi.encode(block.chainid, address(this), receiptKey, costReceiptHash, inferenceCostUsdg6, dataCostUsdg6, gasCostUsdg6)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", structHash));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(costSig.offset)
            s := calldataload(add(costSig.offset, 32))
            v := byte(0, calldataload(add(costSig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert UnverifiedCostReceipt();
        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0) || signer == msg.sender) revert UnverifiedCostReceipt();
    }

    function _record(
        bytes32 receiptKey,
        address payer,
        address provider,
        uint256 revenueUsdg6,
        uint256 inferenceCostUsdg6,
        uint256 dataCostUsdg6,
        uint256 gasCostUsdg6,
        bytes32 costReceiptHash,
        bytes calldata costSig
    ) internal {
        if (msg.sender != payer && msg.sender != provider) {
            revert UnauthorizedRecorder(msg.sender);
        }
        _verifyCostReceipt(receiptKey, inferenceCostUsdg6, dataCostUsdg6, gasCostUsdg6, costReceiptHash, costSig);

        bool isInternal = _isInternalFlow(payer, provider);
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
        uint256 gasCostUsdg6,
        bytes32 costReceiptHash,
        bytes calldata costSig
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
        _record(
            receiptKey,
            payer,
            provider,
            grossAmountUsdg6,
            inferenceCostUsdg6,
            dataCostUsdg6,
            gasCostUsdg6,
            costReceiptHash,
            costSig
        );
    }

    function recordEscrowCycle(
        uint256 escrowId,
        uint256 inferenceCostUsdg6,
        uint256 dataCostUsdg6,
        uint256 gasCostUsdg6,
        bytes32 costReceiptHash,
        bytes calldata costSig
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
        _record(
            receiptKey,
            payer,
            subAgent,
            amountUsdg6,
            inferenceCostUsdg6,
            dataCostUsdg6,
            gasCostUsdg6,
            costReceiptHash,
            costSig
        );
    }

    function netMarginUsdg6(address provider) external view returns (int256) {
        PrincipalEconomics storage econ = principalEconomics[provider];
        uint256 gross = econ.externalRevenueUsdg6 + econ.internalRevenueUsdg6;
        return int256(gross) - int256(econ.totalCostsUsdg6);
    }
}
