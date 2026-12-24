// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title NotarizedRegistry
/// @notice Gatekeeper anti-spoofing firewall for Robinhood Chain (4663).
///         Blocks spoofed stock token contracts, pins official factories, approves ERC-7579
///         capital drivers, and bounds ERC-8056 uiMultiplier sanity ranges.
contract NotarizedRegistry {
    uint256 public constant WAD = 1e18;

    struct NotarizedAsset {
        bool notarized;
        bytes32 symbolHash;
        address factory;
        address priceFeed;
        uint256 minMultiplierWad;
        uint256 maxMultiplierWad;
        uint64 notarizedAt;
    }

    address public owner;
    address public pendingGovernance;
    mapping(address => bool) public approvedFactories;
    mapping(address => bool) public approvedDrivers;
    mapping(address => NotarizedAsset) private _assets;
    address[] public notarizedAssetList;
    mapping(address => uint256) private _assetIndexPlusOne;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event GovernanceTransferStaged(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);
    event FactoryUpdated(address indexed factory, bool approved);
    event DriverUpdated(address indexed driver, bool approved);
    event AssetNotarized(
        address indexed token,
        bytes32 indexed symbolHash,
        address indexed factory,
        address priceFeed,
        uint256 minMultiplierWad,
        uint256 maxMultiplierWad
    );
    event AssetRevoked(address indexed token);

    error NotOwner();
    error NotPendingGovernance();
    error ZeroAddress();
    error FactoryNotApproved(address factory);
    error InvalidMultiplierBounds(uint256 minWad, uint256 maxWad);
    error AssetNotNotarized(address token);
    error MultiplierOutOfBounds(address token, uint256 multiplierWad);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address initialOwner) {
        if (initialOwner == address(0)) revert ZeroAddress();
        owner = initialOwner;
        emit OwnershipTransferred(address(0), initialOwner);
    }

    function governance() external view returns (address) {
        return owner;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function transferGovernance(address newGovernance) external onlyOwner {
        if (newGovernance == address(0)) revert ZeroAddress();
        pendingGovernance = newGovernance;
        emit GovernanceTransferStaged(owner, newGovernance);
    }

    function acceptGovernance() external {
        if (msg.sender != pendingGovernance || pendingGovernance == address(0)) {
            revert NotPendingGovernance();
        }
        address prev = owner;
        owner = pendingGovernance;
        pendingGovernance = address(0);
        emit OwnershipTransferred(prev, owner);
        emit GovernanceTransferred(prev, owner);
    }

    function setFactoryApproved(address factory, bool approved) external onlyOwner {
        if (factory == address(0)) revert ZeroAddress();
        approvedFactories[factory] = approved;
        emit FactoryUpdated(factory, approved);
    }

    function setDriverApproved(address driver, bool approved) external onlyOwner {
        if (driver == address(0)) revert ZeroAddress();
        approvedDrivers[driver] = approved;
        emit DriverUpdated(driver, approved);
    }

    function notarizeAsset(
        address token,
        bytes32 symbolHash,
        address factory,
        address priceFeed,
        uint256 minMultiplierWad,
        uint256 maxMultiplierWad
    ) external onlyOwner {
        if (token == address(0) || factory == address(0)) revert ZeroAddress();
        if (!approvedFactories[factory]) revert FactoryNotApproved(factory);
        if (minMultiplierWad == 0 || minMultiplierWad > maxMultiplierWad) {
            revert InvalidMultiplierBounds(minMultiplierWad, maxMultiplierWad);
        }

        _assets[token] = NotarizedAsset({
            notarized: true,
            symbolHash: symbolHash,
            factory: factory,
            priceFeed: priceFeed,
            minMultiplierWad: minMultiplierWad,
            maxMultiplierWad: maxMultiplierWad,
            notarizedAt: uint64(block.timestamp)
        });

        if (_assetIndexPlusOne[token] == 0) {
            notarizedAssetList.push(token);
            _assetIndexPlusOne[token] = notarizedAssetList.length;
        }

        emit AssetNotarized(token, symbolHash, factory, priceFeed, minMultiplierWad, maxMultiplierWad);
    }

    function revokeAsset(address token) external onlyOwner {
        if (!_assets[token].notarized) revert AssetNotNotarized(token);
        delete _assets[token];
        uint256 idxPlusOne = _assetIndexPlusOne[token];
        if (idxPlusOne != 0) {
            uint256 idx = idxPlusOne - 1;
            uint256 lastIdx = notarizedAssetList.length - 1;
            if (idx != lastIdx) {
                address lastToken = notarizedAssetList[lastIdx];
                notarizedAssetList[idx] = lastToken;
                _assetIndexPlusOne[lastToken] = idx + 1;
            }
            notarizedAssetList.pop();
            delete _assetIndexPlusOne[token];
        }
        emit AssetRevoked(token);
    }

    function isNotarizedAsset(address token) external view returns (bool) {
        return _assets[token].notarized && approvedFactories[_assets[token].factory];
    }

    function getAsset(address token) external view returns (NotarizedAsset memory) {
        return _assets[token];
    }

    function getNotarizedAssets() external view returns (address[] memory) {
        return notarizedAssetList;
    }

    function notarizedAssetCount() external view returns (uint256) {
        return notarizedAssetList.length;
    }

    /// @notice Reverts if the asset is missing, revoked, or its factory was revoked.
    function assertNotarizedAsset(address token) external view returns (NotarizedAsset memory info) {
        info = _assets[token];
        if (!info.notarized || !approvedFactories[info.factory]) {
            revert AssetNotNotarized(token);
        }
    }

    /// @notice Verifies both notarization and ERC-8056 uiMultiplier sanity bounds.
    function assertMultiplierInBounds(address token, uint256 multiplierWad) external view {
        NotarizedAsset memory info = _assets[token];
        if (!info.notarized || !approvedFactories[info.factory]) {
            revert AssetNotNotarized(token);
        }
        if (multiplierWad < info.minMultiplierWad || multiplierWad > info.maxMultiplierWad) {
            revert MultiplierOutOfBounds(token, multiplierWad);
        }
    }
}
