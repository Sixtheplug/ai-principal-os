// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IUsdgPnL {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IOSTreasuryPnL {
    function depositUsdgRevenue(uint256 amountUsdg6, uint8 bucket) external;
}

interface IIdentityRegistryPnL {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
}

interface IStateAnchorPnL {
    struct StateSnapshot {
        bytes32 stateRoot;
        bytes32 codeHash;
        string memoryCid;
        string traceCid;
        uint64 epoch;
        uint64 anchoredAt;
    }

    function isAlive(uint256 agentId) external view returns (bool);
    function latestState(uint256 agentId) external view returns (StateSnapshot memory);
}

interface IKernelFactoryPnL {
    function isProtectedKernel(address kernel) external view returns (bool);
}

interface IPrincipalRiskKernelPnL {
    function sovereignAccount() external view returns (address);
    function latestNavUsd18() external view returns (uint256);
    function kernelState() external view returns (uint8);
}

/// @title PnLRevenueSplitter
/// @notice ORDER-0071 (#279) Realized-PnL revenue splitter & swarm equity vault.
///         Verifies realized PnL against PrincipalRiskKernel NAV gains above the high-water mark
///         and a fresh alive StateAnchor epoch, enforces solvencyFloorUsdg6, routes 300 bps to
///         OSTreasuryRouter, and splits net realized profit pro-rata across stakeholders.
///         Day-1 quorum-safe: recognizes live kernels registered on primaryFactory or fallbackFactory
///         without requiring a Governor-only setKernelApproved tx first.
contract PnLRevenueSplitter {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;
    uint256 public constant NAV_USD18_TO_USDG6 = 1e12;
    uint8 public constant KERNEL_STATE_ACTIVE = 0;

    struct Stakeholder {
        address account;
        uint16 bps;
    }

    struct Vault {
        uint256 agentId;
        address operator;
        address kernel;
        uint256 equityUsdg6;
        uint256 solvencyFloorUsdg6;
        uint256 highWaterMarkNavUsd18;
        uint64 lastAnchorEpoch;
        uint256 totalRealizedUsdg6;
        uint256 totalFeesRemittedUsdg6;
        bool exists;
    }

    IUsdgPnL public immutable usdg;
    IOSTreasuryPnL public immutable osTreasury;
    IIdentityRegistryPnL public immutable identityRegistry;
    IStateAnchorPnL public immutable stateAnchor;
    address public immutable primaryFactory;
    address public immutable fallbackFactory;
    address public immutable owner;

    uint256 public nextVaultId = 1;
    uint256 public totalProtocolFeesUsdg6;
    bool private _locked;

    mapping(uint256 => Vault) public vaults;
    mapping(uint256 => Stakeholder[]) private _stakeholders;
    mapping(address => uint256) public claimableUsdg6;
    mapping(address => bool) public approvedKernels;

    event KernelApprovalUpdated(address indexed kernel, bool approved);
    event VaultCreated(
        uint256 indexed vaultId,
        uint256 indexed agentId,
        address indexed operator,
        address kernel,
        uint256 solvencyFloorUsdg6,
        uint256 initialHighWaterMarkNavUsd18
    );
    event EquityDeposited(uint256 indexed vaultId, address indexed depositor, uint256 amountUsdg6, uint256 newEquityUsdg6);
    event EquityWithdrawn(uint256 indexed vaultId, address indexed to, uint256 amountUsdg6, uint256 newEquityUsdg6);
    event PnLRealized(
        uint256 indexed vaultId,
        uint256 realizedUsdg6,
        uint256 osFeeUsdg6,
        uint256 distributedUsdg6,
        uint256 newHighWaterMarkNavUsd18,
        uint64 anchorEpoch
    );
    event Claimed(address indexed account, uint256 amountUsdg6);

    error ZeroAddress();
    error NotOwner();
    error Reentrancy();
    error UnknownPrincipal(uint256 agentId);
    error UnauthorizedOperator(address caller);
    error UnapprovedKernel(address kernel);
    error ForeignKernel(address kernel, address expectedSovereign);
    error KernelNotActive(uint8 state);
    error AnchorNotAlive(uint256 agentId);
    error StaleAnchorEpoch(uint64 currentEpoch, uint64 lastEpoch);
    error InvalidStakeholders();
    error DuplicateStakeholder(address account);
    error InvalidBpsSum(uint256 totalBps);
    error ZeroAmount();
    error VaultNotFound(uint256 vaultId);
    error SolvencyFloorBreached(uint256 resultingEquity, uint256 floor);
    error NoPositiveNavGain(uint256 currentNavUsd18, uint256 highWaterMarkNavUsd18);
    error NothingToClaim();
    error TransferFailed();

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address usdg_,
        address osTreasury_,
        address identityRegistry_,
        address stateAnchor_,
        address primaryFactory_,
        address fallbackFactory_,
        address owner_
    ) {
        if (
            usdg_ == address(0) ||
            osTreasury_ == address(0) ||
            identityRegistry_ == address(0) ||
            stateAnchor_ == address(0) ||
            owner_ == address(0)
        ) revert ZeroAddress();
        usdg = IUsdgPnL(usdg_);
        osTreasury = IOSTreasuryPnL(osTreasury_);
        identityRegistry = IIdentityRegistryPnL(identityRegistry_);
        stateAnchor = IStateAnchorPnL(stateAnchor_);
        primaryFactory = primaryFactory_;
        fallbackFactory = fallbackFactory_;
        owner = owner_;
    }

    /// @notice Governor-only override for custom kernels not spawned by primaryFactory/fallbackFactory.
    function setKernelApproved(address kernel, bool approved) external onlyOwner {
        if (kernel == address(0)) revert ZeroAddress();
        approvedKernels[kernel] = approved;
        emit KernelApprovalUpdated(kernel, approved);
    }

    function isKernelRecognized(address kernel) public view returns (bool) {
        if (kernel == address(0)) return false;
        if (approvedKernels[kernel]) return true;
        if (primaryFactory != address(0)) {
            try IKernelFactoryPnL(primaryFactory).isProtectedKernel(kernel) returns (bool ok) {
                if (ok) return true;
            } catch {}
        }
        if (fallbackFactory != address(0)) {
            try IKernelFactoryPnL(fallbackFactory).isProtectedKernel(kernel) returns (bool ok) {
                if (ok) return true;
            } catch {}
        }
        return false;
    }

    function createVault(
        uint256 agentId,
        address kernel,
        uint256 solvencyFloorUsdg6,
        address[] calldata accounts,
        uint16[] calldata bpsList
    ) external nonReentrant returns (uint256 vaultId) {
        (address sov, , , bool active) = identityRegistry.principals(agentId);
        if (!active || sov == address(0)) revert UnknownPrincipal(agentId);
        if (msg.sender != sov) revert UnauthorizedOperator(msg.sender);

        if (!isKernelRecognized(kernel)) revert UnapprovedKernel(kernel);
        if (IPrincipalRiskKernelPnL(kernel).sovereignAccount() != sov) {
            revert ForeignKernel(kernel, sov);
        }
        uint8 kState = IPrincipalRiskKernelPnL(kernel).kernelState();
        if (kState != KERNEL_STATE_ACTIVE) revert KernelNotActive(kState);

        uint256 len = accounts.length;
        if (len == 0 || len != bpsList.length) revert InvalidStakeholders();
        uint256 bpsSum = 0;
        for (uint256 i = 0; i < len; i++) {
            address acct = accounts[i];
            uint16 bps = bpsList[i];
            if (acct == address(0) || bps == 0) revert InvalidStakeholders();
            for (uint256 j = 0; j < i; j++) {
                if (accounts[j] == acct) revert DuplicateStakeholder(acct);
            }
            bpsSum += bps;
        }
        if (bpsSum != BPS_DENOM) revert InvalidBpsSum(bpsSum);

        uint256 initialNav = IPrincipalRiskKernelPnL(kernel).latestNavUsd18();
        vaultId = nextVaultId++;
        vaults[vaultId] = Vault({
            agentId: agentId,
            operator: sov,
            kernel: kernel,
            equityUsdg6: 0,
            solvencyFloorUsdg6: solvencyFloorUsdg6,
            highWaterMarkNavUsd18: initialNav,
            lastAnchorEpoch: 0,
            totalRealizedUsdg6: 0,
            totalFeesRemittedUsdg6: 0,
            exists: true
        });

        Stakeholder[] storage list = _stakeholders[vaultId];
        for (uint256 i = 0; i < len; i++) {
            list.push(Stakeholder({ account: accounts[i], bps: bpsList[i] }));
        }

        emit VaultCreated(vaultId, agentId, sov, kernel, solvencyFloorUsdg6, initialNav);
    }

    function depositEquity(uint256 vaultId, uint256 amountUsdg6) external nonReentrant {
        Vault storage v = vaults[vaultId];
        if (!v.exists) revert VaultNotFound(vaultId);
        if (amountUsdg6 == 0) revert ZeroAmount();
        if (!usdg.transferFrom(msg.sender, address(this), amountUsdg6)) revert TransferFailed();
        v.equityUsdg6 += amountUsdg6;
        emit EquityDeposited(vaultId, msg.sender, amountUsdg6, v.equityUsdg6);
    }

    function withdrawEquity(uint256 vaultId, uint256 amountUsdg6, address to) external nonReentrant {
        Vault storage v = vaults[vaultId];
        if (!v.exists) revert VaultNotFound(vaultId);
        if (msg.sender != v.operator) revert UnauthorizedOperator(msg.sender);
        if (to == address(0)) revert ZeroAddress();
        if (amountUsdg6 == 0) revert ZeroAmount();
        if (amountUsdg6 > v.equityUsdg6 || v.equityUsdg6 - amountUsdg6 < v.solvencyFloorUsdg6) {
            revert SolvencyFloorBreached(
                amountUsdg6 > v.equityUsdg6 ? 0 : v.equityUsdg6 - amountUsdg6,
                v.solvencyFloorUsdg6
            );
        }
        v.equityUsdg6 -= amountUsdg6;
        if (!usdg.transfer(to, amountUsdg6)) revert TransferFailed();
        emit EquityWithdrawn(vaultId, to, amountUsdg6, v.equityUsdg6);
    }

    /// @notice Realizes verified PnL bounded by both the PrincipalRiskKernel NAV gain above the
    ///         high-water mark and the vault's excess equity above solvencyFloorUsdg6.
    function realizePnL(uint256 vaultId, uint256 requestedUsdg6)
        external
        nonReentrant
        returns (uint256 realizedUsdg6, uint256 osFeeUsdg6, uint256 distributedUsdg6)
    {
        Vault storage v = vaults[vaultId];
        if (!v.exists) revert VaultNotFound(vaultId);
        if (msg.sender != v.operator) revert UnauthorizedOperator(msg.sender);
        if (requestedUsdg6 == 0) revert ZeroAmount();

        uint8 kState = IPrincipalRiskKernelPnL(v.kernel).kernelState();
        if (kState != KERNEL_STATE_ACTIVE) revert KernelNotActive(kState);

        if (!stateAnchor.isAlive(v.agentId)) revert AnchorNotAlive(v.agentId);
        IStateAnchorPnL.StateSnapshot memory snap = stateAnchor.latestState(v.agentId);
        if (snap.epoch <= v.lastAnchorEpoch) revert StaleAnchorEpoch(snap.epoch, v.lastAnchorEpoch);

        uint256 currentNav = IPrincipalRiskKernelPnL(v.kernel).latestNavUsd18();
        if (currentNav <= v.highWaterMarkNavUsd18) {
            revert NoPositiveNavGain(currentNav, v.highWaterMarkNavUsd18);
        }
        uint256 navGainUsdg6 = (currentNav - v.highWaterMarkNavUsd18) / NAV_USD18_TO_USDG6;
        if (navGainUsdg6 == 0) revert NoPositiveNavGain(currentNav, v.highWaterMarkNavUsd18);

        if (v.equityUsdg6 <= v.solvencyFloorUsdg6) {
            revert SolvencyFloorBreached(v.equityUsdg6, v.solvencyFloorUsdg6);
        }
        uint256 distributableEquity = v.equityUsdg6 - v.solvencyFloorUsdg6;

        realizedUsdg6 = requestedUsdg6;
        if (realizedUsdg6 > navGainUsdg6) realizedUsdg6 = navGainUsdg6;
        if (realizedUsdg6 > distributableEquity) realizedUsdg6 = distributableEquity;
        if (realizedUsdg6 == 0) revert ZeroAmount();

        osFeeUsdg6 = (realizedUsdg6 * MAINTENANCE_FEE_BPS + BPS_DENOM - 1) / BPS_DENOM;
        if (osFeeUsdg6 > realizedUsdg6) osFeeUsdg6 = realizedUsdg6;
        distributedUsdg6 = realizedUsdg6 - osFeeUsdg6;

        v.equityUsdg6 -= realizedUsdg6;
        v.highWaterMarkNavUsd18 += realizedUsdg6 * NAV_USD18_TO_USDG6;
        v.lastAnchorEpoch = snap.epoch;
        v.totalRealizedUsdg6 += realizedUsdg6;
        v.totalFeesRemittedUsdg6 += osFeeUsdg6;
        totalProtocolFeesUsdg6 += osFeeUsdg6;

        Stakeholder[] storage list = _stakeholders[vaultId];
        uint256 len = list.length;
        uint256 allocated = 0;
        for (uint256 i = 0; i < len; i++) {
            uint256 share = (i == len - 1)
                ? (distributedUsdg6 - allocated)
                : (distributedUsdg6 * list[i].bps) / BPS_DENOM;
            allocated += share;
            if (share > 0) {
                claimableUsdg6[list[i].account] += share;
            }
        }

        if (osFeeUsdg6 > 0) {
            if (!usdg.approve(address(osTreasury), osFeeUsdg6)) revert TransferFailed();
            osTreasury.depositUsdgRevenue(osFeeUsdg6, BUCKET_MAINTENANCE_3PCT);
        }

        emit PnLRealized(vaultId, realizedUsdg6, osFeeUsdg6, distributedUsdg6, v.highWaterMarkNavUsd18, snap.epoch);
    }

    function claim() external nonReentrant returns (uint256 amountUsdg6) {
        amountUsdg6 = claimableUsdg6[msg.sender];
        if (amountUsdg6 == 0) revert NothingToClaim();
        claimableUsdg6[msg.sender] = 0;
        if (!usdg.transfer(msg.sender, amountUsdg6)) revert TransferFailed();
        emit Claimed(msg.sender, amountUsdg6);
    }

    function getStakeholders(uint256 vaultId) external view returns (Stakeholder[] memory) {
        return _stakeholders[vaultId];
    }
}
