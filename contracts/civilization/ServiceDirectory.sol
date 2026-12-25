// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "./StateAnchor.sol";

/// @title ServiceDirectory
/// @notice On-chain DNS mapping ERC-8004 agentId to live MCP server URLs, A2A agent card URIs,
///         x402 pricing schemas, and capability hashes on Robinhood Chain (4663).
contract ServiceDirectory {
    struct ServiceRecord {
        string mcpUrl;
        string agentCardUri;
        string x402SchemaUri;
        bytes32 capabilitiesHash;
        uint64 updatedAt;
        bool active;
    }

    address public immutable identityRegistry;
    uint256[] private _registeredAgents;
    mapping(uint256 => bool) private _indexed;
    mapping(uint256 => ServiceRecord) private _records;

    event ServiceRegistered(
        uint256 indexed agentId,
        string mcpUrl,
        string agentCardUri,
        string x402SchemaUri,
        bytes32 capabilitiesHash
    );
    event ServiceStatusUpdated(uint256 indexed agentId, bool active);

    error ZeroAddress();
    error UnknownPrincipal(uint256 agentId);
    error UnauthorizedPrincipal(uint256 agentId, address caller);

    constructor(address identityRegistry_) {
        if (identityRegistry_ == address(0)) revert ZeroAddress();
        identityRegistry = identityRegistry_;
    }

    modifier onlyPrincipal(uint256 agentId) {
        (address sov, , , bool active) = IIdentityRegistryWaveD(identityRegistry).principals(agentId);
        if (!active || sov == address(0)) revert UnknownPrincipal(agentId);
        if (msg.sender != sov) revert UnauthorizedPrincipal(agentId, msg.sender);
        _;
    }

    function registerService(
        uint256 agentId,
        string calldata mcpUrl,
        string calldata agentCardUri,
        string calldata x402SchemaUri,
        bytes32 capabilitiesHash
    ) external onlyPrincipal(agentId) {
        if (!_indexed[agentId]) {
            _indexed[agentId] = true;
            _registeredAgents.push(agentId);
        }
        _records[agentId] = ServiceRecord({
            mcpUrl: mcpUrl,
            agentCardUri: agentCardUri,
            x402SchemaUri: x402SchemaUri,
            capabilitiesHash: capabilitiesHash,
            updatedAt: uint64(block.timestamp),
            active: true
        });
        emit ServiceRegistered(agentId, mcpUrl, agentCardUri, x402SchemaUri, capabilitiesHash);
    }

    function setServiceActive(uint256 agentId, bool active) external onlyPrincipal(agentId) {
        _records[agentId].active = active;
        _records[agentId].updatedAt = uint64(block.timestamp);
        emit ServiceStatusUpdated(agentId, active);
    }

    function getService(uint256 agentId) external view returns (ServiceRecord memory) {
        return _records[agentId];
    }

    function totalRegistered() external view returns (uint256) {
        return _registeredAgents.length;
    }

    function listAgents(uint256 offset, uint256 limit) external view returns (uint256[] memory out) {
        uint256 total = _registeredAgents.length;
        if (offset >= total || limit == 0) return new uint256[](0);
        uint256 end = offset + limit;
        if (end > total) end = total;
        out = new uint256[](end - offset);
        for (uint256 i = offset; i < end; i++) {
            out[i - offset] = _registeredAgents[i];
        }
    }
}
