// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../NotarizedRegistry.sol";

interface ISealPriceFeed {
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title StrategySealRegistry
/// @notice Pre-open commit / post-close reveal strategy-seal & proof-of-alpha registry (#232)
///         scored deterministically against NotarizedAssetRegistry Chainlink price feeds.
contract StrategySealRegistry {
    NotarizedRegistry public immutable notarizedRegistry;
    uint256 public sealCount;

    struct Seal {
        address author;
        address asset;
        bytes32 commitment;
        int256 openPrice;
        int256 closePrice;
        uint64 committedAt;
        uint64 revealedAt;
        bool revealed;
        bool directionLong;
        int256 scoreBps;
    }

    mapping(uint256 => Seal) public seals;

    event StrategyCommitted(uint256 indexed sealId, address indexed author, address indexed asset, bytes32 commitment, int256 openPrice);
    event StrategyRevealed(uint256 indexed sealId, bool directionLong, int256 closePrice, int256 scoreBps);

    error ZeroAddress();
    error UnknownAsset(address asset);
    error InvalidPrice();
    error AlreadyRevealed();
    error Unauthorized();
    error BadCommitment();

    constructor(address notarizedRegistry_) {
        if (notarizedRegistry_ == address(0)) revert ZeroAddress();
        notarizedRegistry = NotarizedRegistry(notarizedRegistry_);
    }

    function _readPrice(address asset) internal view returns (int256 price) {
        NotarizedRegistry.NotarizedAsset memory info = notarizedRegistry.getAsset(asset);
        address feed = info.priceFeed;
        if (!info.notarized || feed == address(0)) revert UnknownAsset(asset);
        (, price, , , ) = ISealPriceFeed(feed).latestRoundData();
        if (price <= 0) revert InvalidPrice();
    }

    function computeCommitment(address author, address asset, bool directionLong, bytes32 thesisHash, bytes32 salt)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(author, asset, directionLong, thesisHash, salt));
    }

    function commitStrategy(address asset, bytes32 commitment) external returns (uint256 sealId) {
        require(commitment != bytes32(0), "EMPTY_COMMIT");
        int256 openPrice = _readPrice(asset);
        sealId = ++sealCount;
        seals[sealId] = Seal({
            author: msg.sender,
            asset: asset,
            commitment: commitment,
            openPrice: openPrice,
            closePrice: 0,
            committedAt: uint64(block.timestamp),
            revealedAt: 0,
            revealed: false,
            directionLong: false,
            scoreBps: 0
        });
        emit StrategyCommitted(sealId, msg.sender, asset, commitment, openPrice);
    }

    function revealStrategy(uint256 sealId, bool directionLong, bytes32 thesisHash, bytes32 salt) external returns (int256 scoreBps) {
        Seal storage s = seals[sealId];
        if (s.author == address(0) || s.author != msg.sender) revert Unauthorized();
        if (s.revealed) revert AlreadyRevealed();
        bytes32 expected = computeCommitment(msg.sender, s.asset, directionLong, thesisHash, salt);
        if (expected != s.commitment) revert BadCommitment();

        int256 closePrice = _readPrice(s.asset);
        int256 rawMoveBps = ((closePrice - s.openPrice) * 10_000) / s.openPrice;
        scoreBps = directionLong ? rawMoveBps : -rawMoveBps;

        s.closePrice = closePrice;
        s.revealedAt = uint64(block.timestamp);
        s.revealed = true;
        s.directionLong = directionLong;
        s.scoreBps = scoreBps;

        emit StrategyRevealed(sealId, directionLong, closePrice, scoreBps);
    }
}
