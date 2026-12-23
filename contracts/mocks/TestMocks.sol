// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

contract MockArbSys {
    uint256 public currentL2Block = 136_000_000;

    function setL2Block(uint256 b) external {
        currentL2Block = b;
    }

    function arbBlockNumber() external view returns (uint256) {
        return currentL2Block;
    }

    function arbChainID() external pure returns (uint256) {
        return 4663;
    }
}

contract MockArbGasInfo {
    uint256 public l2GasWei = 100_000_000;      // 0.1 gwei
    uint256 public l1CalldataWei = 500_000_000; // 0.5 gwei

    function getPricesInWei()
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256)
    {
        return (l2GasWei, l1CalldataWei, 0, l2GasWei, 0, l2GasWei);
    }

    function getL1BaseFeeEstimate() external view returns (uint256) {
        return l1CalldataWei;
    }
}

contract MockERC8056StockToken {
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public uiMultiplier = 1e18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory _symbol) {
        symbol = _symbol;
    }

    function setUiMultiplier(uint256 m) external {
        uiMultiplier = m;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "INSUFFICIENT");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "INSUFFICIENT");
        require(allowance[from][msg.sender] >= amount, "ALLOWANCE");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockSequencerUptimeFeed {
    int256 public answer = 0; // 0 = UP, 1 = DOWN
    uint256 public startedAt = 1;

    function setState(int256 _answer, uint256 _startedAt) external {
        answer = _answer;
        startedAt = _startedAt;
    }

    function latestRoundData()
        external
        view
        returns (uint80, int256, uint256, uint256, uint80)
    {
        return (1, answer, startedAt, block.timestamp, 1);
    }
}

contract MockStockTokenPriceFeed {
    uint8 public constant decimals = 8;
    bool public oraclePaused = false;
    int256 public price = 500_00000000; // $500.00 (8 dec)
    uint256 public updatedAt;

    constructor() {
        updatedAt = block.timestamp;
    }

    function setFeed(int256 _price, bool _paused, uint256 _updatedAt) external {
        price = _price;
        oraclePaused = _paused;
        updatedAt = _updatedAt;
    }

    function latestRoundData()
        external
        view
        returns (uint80, int256, uint256, uint256, uint80)
    {
        return (1, price, updatedAt, updatedAt, 1);
    }
}

contract MockLighterDomain {
    mapping(address => mapping(address => uint256)) public deposited;

    function deposit(address token, uint256 amount, address recipient) external {
        require(MockERC8056StockToken(token).transferFrom(msg.sender, address(this), amount), "PULL_FAIL");
        deposited[token][recipient] += amount;
    }
}

contract MockDataStreamsVerifier {
    uint256 public verifyCount;

    function verify(bytes calldata payload, bytes calldata) external payable returns (bytes memory) {
        verifyCount += 1;
        return payload;
    }
}

contract MockUsdgToken {
    string public constant name = "Global Dollar";
    string public constant symbol = "USDG";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "INSUFFICIENT");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "INSUFFICIENT");
        require(allowance[from][msg.sender] >= amount, "ALLOWANCE");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockEthUsdFeed {
    uint8 public constant decimals = 8;
    int256 public price = 2_000_00000000; // $2,000.00 (8 dec)
    uint256 public updatedAt;

    constructor() {
        updatedAt = block.timestamp;
    }

    function setFeed(int256 _price, uint256 _updatedAt) external {
        price = _price;
        updatedAt = _updatedAt;
    }

    function latestRoundData()
        external
        view
        returns (uint80, int256, uint256, uint256, uint80)
    {
        return (1, price, updatedAt, updatedAt, 1);
    }
}

