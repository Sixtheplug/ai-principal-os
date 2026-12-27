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
/// @notice Pre-open commit / post-close reveal strategy-seal & proof-of-alpha registry (#232, hardened #307).
///         - Checks roundId > 0, answer > 0, updatedAt > 0, maxOracleAgeSec staleness, answeredInRound >= roundId.
///         - Enforces minHoldSeconds (blocks same-block reveal) and revealDeadline (expires unrevealed seals).
///         - Blocks concurrent opposing-direction seals per (author, asset) to stop dual long+short gaming.
contract StrategySealRegistry {
    NotarizedRegistry public immutable notarizedRegistry;
    uint64 public immutable minHoldSeconds;
    uint64 public immutable revealWindowSeconds;
    uint32 public immutable maxOracleAgeSec;
    uint256 public sealCount;

    struct Seal {
        address author;
        address asset;
        bytes32 commitment;
        int256 openPrice;
        int256 closePrice;
        uint64 committedAt;
        uint64 revealDeadline;
        uint64 revealedAt;
        bool revealed;
        bool directionLong;
        int256 scoreBps;
    }

    mapping(uint256 => Seal) public seals;
    mapping(address => mapping(address => uint256)) public activeSealOf;

    event StrategyCommitted(uint256 indexed sealId, address indexed author, address indexed asset, bytes32 commitment, int256 openPrice, uint64 revealDeadline);
    event StrategyRevealed(uint256 indexed sealId, bool directionLong, int256 closePrice, int256 scoreBps);

    error ZeroAddress();
    error UnknownAsset(address asset);
    error InvalidPrice();
    error AlreadyRevealed();
    error Unauthorized();
    error BadCommitment();
    error MinHoldNotElapsed();
    error SealExpired();
    error ActiveSealExists();

    constructor(
        address notarizedRegistry_,
        uint64 minHoldSeconds_,
        uint64 revealWindowSeconds_,
        uint32 maxOracleAgeSec_
    ) {
        if (notarizedRegistry_ == address(0)) revert ZeroAddress();
        require(minHoldSeconds_ > 0, "MIN_HOLD_REQUIRED");
        require(revealWindowSeconds_ > minHoldSeconds_, "BAD_REVEAL_WINDOW");
        notarizedRegistry = NotarizedRegistry(notarizedRegistry_);
        minHoldSeconds = minHoldSeconds_;
        revealWindowSeconds = revealWindowSeconds_;
        maxOracleAgeSec = maxOracleAgeSec_ == 0 ? 3600 : maxOracleAgeSec_;
    }

    function _readPrice(address asset) internal view returns (int256 price) {
        NotarizedRegistry.NotarizedAsset memory info = notarizedRegistry.getAsset(asset);
        address feed = info.priceFeed;
        if (!info.notarized || feed == address(0)) revert UnknownAsset(asset);
        (uint80 roundId, int256 answer, , uint256 updatedAt, uint80 answeredInRound) = ISealPriceFeed(feed).latestRoundData();
        if (roundId == 0 || answer <= 0 || updatedAt == 0 || updatedAt > block.timestamp || answeredInRound < roundId) {
            revert InvalidPrice();
        }
        if (block.timestamp - updatedAt > maxOracleAgeSec) revert InvalidPrice();
        price = answer;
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
        uint256 prevId = activeSealOf[msg.sender][asset];
        if (prevId != 0) {
            Seal storage prev = seals[prevId];
            if (!prev.revealed && block.timestamp <= prev.revealDeadline) revert ActiveSealExists();
        }
        int256 openPrice = _readPrice(asset);
        uint64 deadline = uint64(block.timestamp) + revealWindowSeconds;
        sealId = ++sealCount;
        seals[sealId] = Seal({
            author: msg.sender,
            asset: asset,
            commitment: commitment,
            openPrice: openPrice,
            closePrice: 0,
            committedAt: uint64(block.timestamp),
            revealDeadline: deadline,
            revealedAt: 0,
            revealed: false,
            directionLong: false,
            scoreBps: 0
        });
        activeSealOf[msg.sender][asset] = sealId;
        emit StrategyCommitted(sealId, msg.sender, asset, commitment, openPrice, deadline);
    }

    function revealStrategy(uint256 sealId, bool directionLong, bytes32 thesisHash, bytes32 salt)
        external
        returns (int256 scoreBps)
    {
        Seal storage s = seals[sealId];
        if (s.author == address(0) || s.author != msg.sender) revert Unauthorized();
        if (s.revealed) revert AlreadyRevealed();
        if (block.timestamp < uint256(s.committedAt) + uint256(minHoldSeconds)) revert MinHoldNotElapsed();
        if (block.timestamp > s.revealDeadline) revert SealExpired();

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
        if (activeSealOf[msg.sender][s.asset] == sealId) activeSealOf[msg.sender][s.asset] = 0;

        emit StrategyRevealed(sealId, directionLong, closePrice, scoreBps);
    }
}
