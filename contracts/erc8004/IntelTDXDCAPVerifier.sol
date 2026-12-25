// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "./ERC8004Registries.sol";

/// @title IntelTDXDCAPVerifier
/// @notice On-chain Intel TDX v4 DCAP quote verifier implementing IDCAPVerifier for Robinhood Chain (4663).
///         Parses TDX v4 header (version == 4, teeType == 0x00000081), binds 48-byte MRTD and reportData[0:20]
///         to (expectedMrtd, sovereignAccount), and verifies the ECDSA P-256 signature over sha256(quote[0:632])
///         against governor-approved Intel TDX QE/PCK root keys using EIP-7212 (0x100).
contract IntelTDXDCAPVerifier is IDCAPVerifier {
    uint16 public constant TDX_QUOTE_VERSION_4 = 4;
    uint32 public constant TDX_TEE_TYPE = 0x00000081;
    uint256 public constant HEADER_SIZE = 48;
    uint256 public constant REPORT_BODY_SIZE = 584;
    uint256 public constant SIGNED_PAYLOAD_SIZE = HEADER_SIZE + REPORT_BODY_SIZE; // 632 bytes
    uint256 public constant MIN_QUOTE_SIZE = SIGNED_PAYLOAD_SIZE + 64; // 696 bytes (64B raw r||s)
    uint256 public constant MRTD_OFFSET = HEADER_SIZE + 136; // 184
    uint256 public constant MRTD_LEN = 48;
    uint256 public constant REPORT_DATA_OFFSET = HEADER_SIZE + 520; // 568

    struct P256Key {
        bytes32 qx;
        bytes32 qy;
        bool approved;
    }

    address public owner;
    address public pendingOwner;
    address public p256Verifier;

    bytes32[] public approvedKeyHashes;
    mapping(bytes32 => P256Key) public approvedKeys;
    mapping(bytes32 => bool) public revokedKeys;

    event OwnershipTransferStaged(address indexed currentOwner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event P256VerifierUpdated(address indexed newVerifier);
    event ApprovedKeyUpdated(bytes32 indexed keyHash, bytes32 qx, bytes32 qy, bool approved);
    event KeyRevoked(bytes32 indexed keyHash);

    error ZeroAddress();
    error NotOwner();
    error NotPendingOwner();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address initialOwner, address p256Verifier_) {
        if (initialOwner == address(0)) revert ZeroAddress();
        owner = initialOwner;
        p256Verifier = p256Verifier_ == address(0) ? address(0x100) : p256Verifier_;
        emit OwnershipTransferred(address(0), initialOwner);
        emit P256VerifierUpdated(p256Verifier);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStaged(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner || pendingOwner == address(0)) revert NotPendingOwner();
        address prev = owner;
        owner = pendingOwner;
        pendingOwner = address(0);
        emit OwnershipTransferred(prev, owner);
    }

    function setP256Verifier(address newVerifier) external onlyOwner {
        if (newVerifier == address(0)) revert ZeroAddress();
        p256Verifier = newVerifier;
        emit P256VerifierUpdated(newVerifier);
    }

    function setApprovedKey(bytes32 qx, bytes32 qy, bool approved) external onlyOwner {
        bytes32 keyHash = keccak256(abi.encode(qx, qy));
        if (approved && !approvedKeys[keyHash].approved) {
            approvedKeyHashes.push(keyHash);
        }
        approvedKeys[keyHash] = P256Key({qx: qx, qy: qy, approved: approved});
        if (approved) {
            revokedKeys[keyHash] = false;
        }
        emit ApprovedKeyUpdated(keyHash, qx, qy, approved);
    }

    function revokeKey(bytes32 keyHash) external onlyOwner {
        revokedKeys[keyHash] = true;
        approvedKeys[keyHash].approved = false;
        emit KeyRevoked(keyHash);
    }

    function approvedKeyCount() external view returns (uint256) {
        return approvedKeyHashes.length;
    }

    function _readUint16LE(bytes calldata data, uint256 offset) internal pure returns (uint16) {
        return uint16(uint8(data[offset])) | (uint16(uint8(data[offset + 1])) << 8);
    }

    function _readUint32LE(bytes calldata data, uint256 offset) internal pure returns (uint32) {
        return uint32(uint8(data[offset]))
            | (uint32(uint8(data[offset + 1])) << 8)
            | (uint32(uint8(data[offset + 2])) << 16)
            | (uint32(uint8(data[offset + 3])) << 24);
    }

    /// @notice Verifies an Intel TDX v4 DCAP quote header, MRTD binding, reportData[0:20] sovereign
    ///         binding, and ECDSA P-256 signature via EIP-7212 against approved Intel QE/PCK keys.
    function verifyQuote(
        bytes calldata quote,
        bytes32 expectedMrtd,
        address sovereignAccount
    ) external view override returns (bool) {
        if (quote.length < MIN_QUOTE_SIZE) return false;
        if (sovereignAccount == address(0)) return false;

        // 1. Intel TDX v4 Header checks (little-endian)
        if (_readUint16LE(quote, 0) != TDX_QUOTE_VERSION_4) return false;
        if (_readUint32LE(quote, 4) != TDX_TEE_TYPE) return false;

        // 2. MRTD (48 bytes at offset 184) binding
        if (keccak256(quote[MRTD_OFFSET:MRTD_OFFSET + MRTD_LEN]) != expectedMrtd) return false;

        // 3. reportData[0:20] (at offset 568) sovereignAccount binding
        if (bytes20(quote[REPORT_DATA_OFFSET:REPORT_DATA_OFFSET + 20]) != bytes20(sovereignAccount)) {
            return false;
        }

        // 4. ECDSA P-256 signature verification over sha256(quote[0:632]) via EIP-7212 (0x100)
        bytes32 digest = sha256(quote[0:SIGNED_PAYLOAD_SIZE]);
        bytes32 r = bytes32(quote[SIGNED_PAYLOAD_SIZE:SIGNED_PAYLOAD_SIZE + 32]);
        bytes32 s = bytes32(quote[SIGNED_PAYLOAD_SIZE + 32:SIGNED_PAYLOAD_SIZE + 64]);
        if (r == bytes32(0) || s == bytes32(0)) return false;

        uint256 count = approvedKeyHashes.length;
        for (uint256 i = 0; i < count; i++) {
            bytes32 kh = approvedKeyHashes[i];
            if (revokedKeys[kh]) continue;
            P256Key storage k = approvedKeys[kh];
            if (!k.approved) continue;

            bytes memory input = abi.encode(digest, r, s, k.qx, k.qy);
            (bool ok, bytes memory ret) = p256Verifier.staticcall(input);
            if (ok && ret.length == 32 && abi.decode(ret, (uint256)) == 1) {
                return true;
            }
        }
        return false;
    }
}

/// @dev Minimal mock EIP-7212 P256VERIFY verifier for local unit tests only.
contract MockP256Verifier {
    bytes32 public expectedDigest;
    bool public enforceDigest;
    bool public shouldPass = true;

    function setResult(bool pass_) external {
        shouldPass = pass_;
    }

    function setExpectedDigest(bytes32 d, bool enforce) external {
        expectedDigest = d;
        enforceDigest = enforce;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        if (input.length != 160) return abi.encode(uint256(0));
        (bytes32 digest, , , , ) = abi.decode(input, (bytes32, bytes32, bytes32, bytes32, bytes32));
        if (!shouldPass) return abi.encode(uint256(0));
        if (enforceDigest && digest != expectedDigest) return abi.encode(uint256(0));
        return abi.encode(uint256(1));
    }
}
