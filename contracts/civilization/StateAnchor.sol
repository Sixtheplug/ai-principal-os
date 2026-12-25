// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IIdentityRegistryWaveD {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
}

/// @title StateAnchor
/// @notice On-chain continuity anchor storing Merkle state roots, model/harness code hashes,
///         encrypted memory snapshot CIDs, and reasoning trace CIDs for permissionless
///         AI Principal resurrection on Robinhood Chain (4663).
contract StateAnchor {
    uint64 public constant DEFAULT_HEARTBEAT_TTL = 7 days;
    uint64 public constant MIN_HEARTBEAT_TTL = 1 hours;

    struct StateSnapshot {
        bytes32 stateRoot;      // Merkle root of encrypted memory & working state
        bytes32 codeHash;       // Active model / harness / MRTD code hash
        string memoryCid;       // IPFS / Arweave CID of encrypted memory snapshot
        string traceCid;        // IPFS / Arweave CID of reasoning trace
        uint64 epoch;           // Monotonically increasing anchor counter
        uint64 anchoredAt;      // block.timestamp
    }

    address public immutable identityRegistry;
    address public immutable teeValidator;
    uint256 public totalAnchors;

    mapping(uint256 => StateSnapshot) private _latest;
    mapping(uint256 => uint64) public heartbeatTtlOf;
    mapping(uint256 => mapping(address => bool)) public authorizedSuccessors;

    event StateAnchored(
        uint256 indexed agentId,
        uint64 indexed epoch,
        bytes32 indexed stateRoot,
        bytes32 codeHash,
        string memoryCid,
        string traceCid
    );
    event HeartbeatTtlUpdated(uint256 indexed agentId, uint64 ttlSec);
    event SuccessorUpdated(uint256 indexed agentId, address indexed successor, bool authorized);

    error ZeroAddress();
    error UnknownPrincipal(uint256 agentId);
    error UnauthorizedPrincipal(uint256 agentId, address caller);
    error EmptyStateRoot();
    error InvalidTtl(uint64 ttlSec);

    constructor(address identityRegistry_, address teeValidator_) {
        if (identityRegistry_ == address(0) || teeValidator_ == address(0)) revert ZeroAddress();
        identityRegistry = identityRegistry_;
        teeValidator = teeValidator_;
    }

    modifier onlyPrincipal(uint256 agentId) {
        (address sov, , , bool active) = IIdentityRegistryWaveD(identityRegistry).principals(agentId);
        if (!active || sov == address(0)) revert UnknownPrincipal(agentId);
        if (msg.sender != sov) revert UnauthorizedPrincipal(agentId, msg.sender);
        _;
    }

    function anchorState(
        uint256 agentId,
        bytes32 stateRoot,
        bytes32 codeHash,
        string calldata memoryCid,
        string calldata traceCid
    ) external onlyPrincipal(agentId) returns (uint64 epoch) {
        if (stateRoot == bytes32(0)) revert EmptyStateRoot();
        StateSnapshot storage cur = _latest[agentId];
        epoch = cur.epoch + 1;

        _latest[agentId] = StateSnapshot({
            stateRoot: stateRoot,
            codeHash: codeHash,
            memoryCid: memoryCid,
            traceCid: traceCid,
            epoch: epoch,
            anchoredAt: uint64(block.timestamp)
        });
        totalAnchors += 1;

        emit StateAnchored(agentId, epoch, stateRoot, codeHash, memoryCid, traceCid);
    }

    function setHeartbeatTtl(uint256 agentId, uint64 ttlSec) external onlyPrincipal(agentId) {
        if (ttlSec < MIN_HEARTBEAT_TTL) revert InvalidTtl(ttlSec);
        heartbeatTtlOf[agentId] = ttlSec;
        emit HeartbeatTtlUpdated(agentId, ttlSec);
    }

    function setAuthorizedSuccessor(uint256 agentId, address successor, bool authorized) external onlyPrincipal(agentId) {
        if (successor == address(0)) revert ZeroAddress();
        authorizedSuccessors[agentId][successor] = authorized;
        emit SuccessorUpdated(agentId, successor, authorized);
    }

    function latestState(uint256 agentId) external view returns (StateSnapshot memory) {
        return _latest[agentId];
    }

    function effectiveHeartbeatTtl(uint256 agentId) public view returns (uint64) {
        uint64 custom = heartbeatTtlOf[agentId];
        return custom == 0 ? DEFAULT_HEARTBEAT_TTL : custom;
    }

    function isAlive(uint256 agentId) public view returns (bool) {
        StateSnapshot storage s = _latest[agentId];
        if (s.epoch == 0) return false;
        return block.timestamp <= uint256(s.anchoredAt) + effectiveHeartbeatTtl(agentId);
    }

    /// @notice Returns true when the principal has anchored state, exceeded its heartbeat TTL,
    ///         and the caller is an authorized successor (or any caller if no successor was pinned).
    function canResurrect(uint256 agentId, address caller) external view returns (bool) {
        StateSnapshot storage s = _latest[agentId];
        if (s.epoch == 0) return false;
        if (isAlive(agentId)) return false;
        return authorizedSuccessors[agentId][caller];
    }
}
