// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20X402 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IOSTreasuryX402 {
    function depositUsdgRevenue(uint256 amountUsdg6, uint8 bucket) external;
}

/// @title X402SettlementProofDriver
/// @notice Atomic on-chain x402 v2 USDG settlement driver (97% provider / 3% OSTreasuryRouter)
///         that records verifiable settlement proofs compatible with ERC8004ReputationRegistry.
contract X402SettlementProofDriver {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;

    struct Settlement {
        address payer;
        address provider;
        uint256 grossAmountUsdg6;
        uint256 feeUsdg6;
        uint64 settledAt;
    }

    IERC20X402 public immutable usdg;
    IOSTreasuryX402 public immutable osTreasury;

    mapping(bytes32 => Settlement) public settlements;

    event X402PaymentSettled(
        bytes32 indexed proofId,
        address indexed payer,
        address indexed provider,
        uint256 grossAmountUsdg6,
        uint256 feeUsdg6,
        bytes32 resourceHash
    );

    error ZeroAddress();
    error ZeroAmount();
    error DuplicateProof(bytes32 proofId);
    error TransferFailed();

    constructor(address usdg_, address osTreasury_) {
        if (usdg_ == address(0) || osTreasury_ == address(0)) revert ZeroAddress();
        usdg = IERC20X402(usdg_);
        osTreasury = IOSTreasuryX402(osTreasury_);
    }

    function computeCeilFee(uint256 grossAmountUsdg6) public pure returns (uint256) {
        if (grossAmountUsdg6 == 0) return 0;
        return (grossAmountUsdg6 * MAINTENANCE_FEE_BPS + (BPS_DENOM - 1)) / BPS_DENOM;
    }

    function computeProofId(
        address payer,
        address provider,
        uint256 grossAmountUsdg6,
        bytes32 resourceHash
    ) public view returns (bytes32) {
        return keccak256(abi.encode(payer, provider, grossAmountUsdg6, resourceHash, block.chainid));
    }

    /// @notice Atomically settles a 97/3 x402 v2 USDG payment and records an on-chain proof
    ///         verifiable by ERC8004ReputationRegistry.postFeedback().
    function settleX402Payment(
        address provider,
        uint256 grossAmountUsdg6,
        bytes32 resourceHash
    ) external returns (bytes32 proofId) {
        if (provider == address(0)) revert ZeroAddress();
        if (grossAmountUsdg6 == 0) revert ZeroAmount();

        proofId = computeProofId(msg.sender, provider, grossAmountUsdg6, resourceHash);
        if (settlements[proofId].settledAt != 0) revert DuplicateProof(proofId);

        uint256 feeUsdg6 = computeCeilFee(grossAmountUsdg6);
        uint256 netUsdg6 = grossAmountUsdg6 - feeUsdg6;
        if (netUsdg6 == 0) revert ZeroAmount();

        if (!usdg.transferFrom(msg.sender, address(this), grossAmountUsdg6)) revert TransferFailed();
        if (!usdg.transfer(provider, netUsdg6)) revert TransferFailed();
        if (feeUsdg6 > 0) {
            usdg.approve(address(osTreasury), feeUsdg6);
            osTreasury.depositUsdgRevenue(feeUsdg6, 0);
        }

        settlements[proofId] = Settlement({
            payer: msg.sender,
            provider: provider,
            grossAmountUsdg6: grossAmountUsdg6,
            feeUsdg6: feeUsdg6,
            settledAt: uint64(block.timestamp)
        });

        emit X402PaymentSettled(proofId, msg.sender, provider, grossAmountUsdg6, feeUsdg6, resourceHash);
    }

    /// @notice IEscrowProofVerifier-compatible view for ERC8004ReputationRegistry.
    function isSettledProof(
        bytes32 proofId,
        address payer,
        address provider
    ) external view returns (bool) {
        Settlement memory s = settlements[proofId];
        return s.settledAt != 0 && s.payer == payer && s.provider == provider;
    }
}
