// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../erc8004/ERC8004Registries.sol";

/// @title PrincipalAccountFactory
/// @notice Permissionless AI Principal self-onboarding (v3.0.0 P1 hardened) with caller-authenticated
///         spawnPrincipal, parent ownership verification, per-principal kernel binding, and protected
///         kernel registration for the Constitutional Custody Firewall.
contract PrincipalAccountFactory {
    ERC8004IdentityRegistry public immutable identityRegistry;
    address public kernelImplementation;

    uint256 public totalSpawned;
    mapping(uint256 => uint256) public parentOf;
    mapping(uint256 => uint256) public generationOf;
    mapping(uint256 => uint256) public childrenCount;
    mapping(uint256 => address) public principalAccountOf;
    mapping(uint256 => address) public principalKernelOf;
    mapping(address => bool) public isProtectedKernel;
    mapping(uint256 => mapping(address => bool)) public approvedChildSpawns;

    event KernelImplementationUpdated(address indexed implementation);
    event ChildSpawnApproved(uint256 indexed parentAgentId, address indexed childAccount, bool approved);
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
    error CloneFailed();

    constructor(address identityRegistry_, address kernelImplementation_) {
        if (identityRegistry_ == address(0)) revert ZeroAddress();
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
        if (kernelImplementation_ != address(0)) {
            kernelImplementation = kernelImplementation_;
            emit KernelImplementationUpdated(kernelImplementation_);
        }
    }

    function setKernelImplementation(address impl) external {
        if (msg.sender != identityRegistry.owner()) revert UnauthorizedSpawnCaller();
        if (impl == address(0)) revert ZeroAddress();
        kernelImplementation = impl;
        emit KernelImplementationUpdated(impl);
    }

    /// @notice Allows a parent Principal owner to pre-approve a distinct child EOA for mitosis spawning.
    function approveChildSpawn(uint256 parentAgentId, address childAccount, bool approved) external {
        if (childAccount == address(0)) revert ZeroAddress();
        if (!identityRegistry.isActive(parentAgentId)) revert InvalidParent(parentAgentId);
        (address parentSov, , , ) = identityRegistry.principals(parentAgentId);
        if (msg.sender != principalAccountOf[parentAgentId] && msg.sender != parentSov) {
            revert UnauthorizedParent(parentAgentId);
        }
        approvedChildSpawns[parentAgentId][childAccount] = approved;
        emit ChildSpawnApproved(parentAgentId, childAccount, approved);
    }

    function _cloneMinimalProxy(address impl) internal returns (address instance) {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000000000000000000000)
            mstore(add(ptr, 0x14), shl(0x60, impl))
            mstore(add(ptr, 0x28), 0x5af43d82803e903d91602b57fd5bf30000000000000000000000000000000000)
            instance := create(0, ptr, 0x37)
        }
        if (instance == address(0)) revert CloneFailed();
    }

    /// @notice Permissionlessly spawns a principal identity; caller must be sovereignAccount
    ///         and (when parentAgentId != 0) must own parentAgentId. When kernelImplementation
    ///         is configured, automatically deploys & binds an EIP-1167 sovereign kernel clone.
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
            bool isParent = (msg.sender == principalAccountOf[parentAgentId] || msg.sender == parentSov);
            bool isApprovedChild = approvedChildSpawns[parentAgentId][sovereignAccount];
            if (!isParent && !isApprovedChild) {
                revert UnauthorizedParent(parentAgentId);
            }
            if (isApprovedChild) {
                approvedChildSpawns[parentAgentId][sovereignAccount] = false;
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

        if (kernelImplementation != address(0)) {
            address clone = _cloneMinimalProxy(kernelImplementation);
            (bool ok, ) = clone.call(
                abi.encodeWithSignature(
                    "initializeClone(address,address,uint256)",
                    sovereignAccount,
                    sovereignAccount,
                    uint256(1e18)
                )
            );
            if (!ok) revert UnauthorizedSpawnCaller();
            principalKernelOf[agentId] = clone;
            isProtectedKernel[clone] = true;
            emit PrincipalKernelBound(agentId, clone);
        }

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

    /// @notice Sovereign-initiated opt-in kernel clone rebind (#398, #563) without Governor quorum.
    function rebindPrincipalKernel(uint256 agentId, address newKernel) external {
        if (newKernel == address(0)) revert ZeroAddress();
        (address sov, , , ) = identityRegistry.principals(agentId);
        if (msg.sender != principalAccountOf[agentId] && msg.sender != sov) {
            revert UnauthorizedSpawnCaller();
        }
        principalKernelOf[agentId] = newKernel;
        isProtectedKernel[newKernel] = true;
        emit PrincipalKernelBound(agentId, newKernel);
    }
}
