// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../erc8004/ERC8004Registries.sol";

/// @title PrincipalAccountFactory
/// @notice Permissionless AI Principal self-onboarding with parent-child lineage tracking
///         and protected kernel registration for the Constitutional Custody Firewall.
contract PrincipalAccountFactory {
    ERC8004IdentityRegistry public immutable identityRegistry;

    uint256 public totalSpawned;
    mapping(uint256 => uint256) public parentOf;
    mapping(uint256 => uint256) public generationOf;
    mapping(uint256 => uint256) public childrenCount;
    mapping(uint256 => address) public principalAccountOf;
    mapping(address => bool) public isProtectedKernel;

    event PrincipalSpawned(
        uint256 indexed agentId,
        address indexed sovereignAccount,
        uint256 indexed parentAgentId,
        uint256 generation,
        string agentUri
    );

    error ZeroAddress();
    error InvalidParent(uint256 parentAgentId);
    error AlreadySpawned(address sovereignAccount);

    constructor(address identityRegistry_) {
        if (identityRegistry_ == address(0)) revert ZeroAddress();
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
    }

    /// @notice Permissionlessly spawns or binds a principal identity with zero human approval.
    function spawnPrincipal(
        address sovereignAccount,
        uint256 parentAgentId,
        string calldata agentUri
    ) external returns (uint256 agentId) {
        if (sovereignAccount == address(0)) revert ZeroAddress();
        if (isProtectedKernel[sovereignAccount]) revert AlreadySpawned(sovereignAccount);

        uint256 generation = 0;
        if (parentAgentId != 0) {
            if (!identityRegistry.isActive(parentAgentId)) revert InvalidParent(parentAgentId);
            generation = generationOf[parentAgentId] + 1;
            childrenCount[parentAgentId] += 1;
        }

        agentId = identityRegistry.agentIdOf(sovereignAccount);
        if (agentId == 0) {
            agentId = identityRegistry.registerPrincipalFor(sovereignAccount, agentUri);
        }

        parentOf[agentId] = parentAgentId;
        generationOf[agentId] = generation;
        principalAccountOf[agentId] = sovereignAccount;
        isProtectedKernel[sovereignAccount] = true;
        totalSpawned += 1;

        emit PrincipalSpawned(agentId, sovereignAccount, parentAgentId, generation, agentUri);
    }
}
