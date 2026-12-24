// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../erc8004/ERC8004Registries.sol";

/// @title PrincipalAccountFactory
/// @notice Permissionless AI Principal self-onboarding (v3.0.0 P1 hardened) with caller-authenticated
///         spawnPrincipal, parent ownership verification, per-principal kernel binding, and protected
///         kernel registration for the Constitutional Custody Firewall.
contract PrincipalAccountFactory {
    ERC8004IdentityRegistry public immutable identityRegistry;

    uint256 public totalSpawned;
    mapping(uint256 => uint256) public parentOf;
    mapping(uint256 => uint256) public generationOf;
    mapping(uint256 => uint256) public childrenCount;
    mapping(uint256 => address) public principalAccountOf;
    mapping(uint256 => address) public principalKernelOf;
    mapping(address => bool) public isProtectedKernel;

    event PrincipalSpawned(
        uint256 indexed agentId,
        address indexed sovereignAccount,
        uint256 indexed parentAgentId,
        uint256 generation,
        string agentUri
    );
    event PrincipalKernelBound(uint256 indexed agentId, address indexed kernel);

    error ZeroAddress();
    error UnauthorizedSpawnCaller();
    error UnauthorizedParent(uint256 parentAgentId);
    error InvalidParent(uint256 parentAgentId);
    error AlreadySpawned(address sovereignAccount);

    constructor(address identityRegistry_) {
        if (identityRegistry_ == address(0)) revert ZeroAddress();
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
    }

    /// @notice Permissionlessly spawns a principal identity; caller must be sovereignAccount
    ///         and (when parentAgentId != 0) must own parentAgentId.
    function spawnPrincipal(
        address sovereignAccount,
        uint256 parentAgentId,
        string calldata agentUri
    ) external returns (uint256 agentId) {
        if (sovereignAccount == address(0)) revert ZeroAddress();
        if (msg.sender != sovereignAccount) revert UnauthorizedSpawnCaller();
        if (isProtectedKernel[sovereignAccount]) revert AlreadySpawned(sovereignAccount);

        uint256 generation = 0;
        if (parentAgentId != 0) {
            if (!identityRegistry.isActive(parentAgentId)) revert InvalidParent(parentAgentId);
            (address parentSov, , , ) = identityRegistry.principals(parentAgentId);
            if (msg.sender != principalAccountOf[parentAgentId] && msg.sender != parentSov) {
                revert UnauthorizedParent(parentAgentId);
            }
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
        principalKernelOf[agentId] = sovereignAccount;
        isProtectedKernel[sovereignAccount] = true;
        totalSpawned += 1;

        emit PrincipalSpawned(agentId, sovereignAccount, parentAgentId, generation, agentUri);
    }

    /// @notice Binds a deployed per-principal PrincipalRiskKernel contract to agentId.
    function bindKernel(uint256 agentId, address kernel) external {
        if (kernel == address(0)) revert ZeroAddress();
        if (msg.sender != principalAccountOf[agentId]) revert UnauthorizedSpawnCaller();
        principalKernelOf[agentId] = kernel;
        isProtectedKernel[kernel] = true;
        emit PrincipalKernelBound(agentId, kernel);
    }
}
