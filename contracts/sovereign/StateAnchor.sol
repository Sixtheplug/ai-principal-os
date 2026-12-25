// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IIdentityRegistryAnchor {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
}

/// @title StateAnchor
/// @notice Wave C1 memory continuity & permissionless resurrection anchor.
///         Stores monotonically increasing encrypted state snapshots bound to
///         an active ERC-8004 principal identity on Robinhood Chain (4663).
contract StateAnchor {
    struct StateSnapshot {
        uint64 epoch;
        uint64 anchoredAt;
        bytes32 stateRoot;
        bytes32 harnessHash;
        string encryptedCid;
    }

    address public immutable identityRegistry;

    mapping(uint256 => StateSnapshot) private _latest;

    event StateAnchored(
        uint256 indexed agentId,
        uint64 indexed epoch,
        bytes32 stateRoot,
        bytes32 harnessHash,
        string encryptedCid
    );

    error ZeroAddress();
    error UNAUTHORIZED_PRINCIPAL();
    error InvalidStateRoot();
    error InvalidEncryptedCid();

    constructor(address identityRegistry_) {
        if (identityRegistry_ == address(0)) revert ZeroAddress();
        identityRegistry = identityRegistry_;
    }

    function anchorState(
        uint256 agentId,
        bytes32 stateRoot,
        bytes32 harnessHash,
        string calldata encryptedCid
    ) external returns (uint64 epoch) {
        (address sovereignAccount, , , bool active) =
            IIdentityRegistryAnchor(identityRegistry).principals(agentId);
        if (!active || sovereignAccount == address(0) || msg.sender != sovereignAccount) {
            revert UNAUTHORIZED_PRINCIPAL();
        }
        if (stateRoot == bytes32(0)) revert InvalidStateRoot();
        uint256 cidLen = bytes(encryptedCid).length;
        if (cidLen == 0 || cidLen > 256) revert InvalidEncryptedCid();

        epoch = _latest[agentId].epoch + 1;
        _latest[agentId] = StateSnapshot({
            epoch: epoch,
            anchoredAt: uint64(block.timestamp),
            stateRoot: stateRoot,
            harnessHash: harnessHash,
            encryptedCid: encryptedCid
        });

        emit StateAnchored(agentId, epoch, stateRoot, harnessHash, encryptedCid);
    }

    function getLatestState(uint256 agentId) external view returns (StateSnapshot memory) {
        return _latest[agentId];
    }
}
