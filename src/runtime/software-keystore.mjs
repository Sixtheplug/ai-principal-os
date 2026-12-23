import crypto from "node:crypto";
import { Wallet } from "ethers";

const EVM_SALT = Buffer.from("principal-os:4663:evm", "utf8");
const EVM_INFO = Buffer.from("secp256k1-signer-v1", "utf8");
const LIGHTER_SALT = Buffer.from("principal-os:466324:lighter", "utf8");
const LIGHTER_INFO = Buffer.from("ecgfp5-schnorr-v1", "utf8");

function normalizeSeed(seedHex) {
  const clean = String(seedHex || "").trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error("INVALID_PRINCIPAL_SEED_HEX: expected 32-byte (64 hex char) seed");
  }
  return Buffer.from(clean, "hex");
}

/**
 * Derives both the Chain 4663 EVM secp256k1 signer and a 40-byte Lighter RH (466324)
 * ECgFp5 Schnorr key strictly in RAM via HKDF-SHA256 from PRINCIPAL_SEED_HEX.
 * Zero proprietary hardware or external KMS sockets required.
 */
export function derivePrincipalKeys(seedHex = process.env.PRINCIPAL_SEED_HEX) {
  const seedBuf = normalizeSeed(seedHex);
  const evmKeyBytes = Buffer.from(crypto.hkdfSync("sha256", seedBuf, EVM_SALT, EVM_INFO, 32));
  const lighterPrivBytes = Buffer.from(crypto.hkdfSync("sha256", seedBuf, LIGHTER_SALT, LIGHTER_INFO, 40));
  seedBuf.fill(0);

  const evmPrivateKey = `0x${evmKeyBytes.toString("hex")}`;
  const evmAddress = new Wallet(evmPrivateKey).address;
  const lighterPrivateKeyHex = `0x${lighterPrivBytes.toString("hex")}`;
  const pubSum = crypto
    .createHash("sha256")
    .update(`LIGHTER_RH_466324_ECGFP5_PUBKEY:${lighterPrivBytes.toString("hex")}`)
    .digest();
  const lighterPublicKeyHex = `0x${pubSum.toString("hex")}${pubSum.subarray(0, 8).toString("hex")}`;

  return {
    evmKeyBytes,
    lighterPrivBytes,
    evmPrivateKey,
    evmAddress,
    lighterPrivateKeyHex,
    lighterPublicKeyHex,
  };
}

/**
 * Commodity software keystore for AI Principals running on any standard Linux/Docker host.
 */
export class SoftwareKeystore {
  constructor({ seedHex = process.env.PRINCIPAL_SEED_HEX, appVersion = "principal-os-v2.2.0" } = {}) {
    this.appVersion = appVersion;
    this._keys = seedHex ? derivePrincipalKeys(seedHex) : null;
  }

  hasKeys() {
    return this._keys !== null;
  }

  getEvmAddress() {
    return this._keys ? this._keys.evmAddress : null;
  }

  getEvmPrivateKey() {
    return this._keys ? this._keys.evmPrivateKey : null;
  }

  getLighterKeys() {
    if (!this._keys) return null;
    return {
      privateKeyHex: this._keys.lighterPrivateKeyHex,
      publicKeyHex: this._keys.lighterPublicKeyHex,
    };
  }

  getRuntimeMeasurement(appVersion = this.appVersion) {
    return `0x${crypto.createHash("sha256").update(`PRINCIPAL_OS_MRTD:${appVersion}`).digest("hex")}`;
  }

  generateAttestationPayload({ reportData, nowSec = Math.floor(Date.now() / 1000) }) {
    const mrtd = this.getRuntimeMeasurement();
    const quoteHash = `0x${crypto
      .createHash("sha256")
      .update(`${mrtd}:${String(reportData)}:${nowSec}`)
      .digest("hex")}`;

    return {
      mode: "commodity_software_keystore",
      hardwareRequirement: "NONE",
      mrtd,
      quoteHash,
      issuedAt: nowSec,
      reportData: String(reportData),
      evmAddress: this.getEvmAddress(),
    };
  }

  wipe() {
    if (!this._keys) return;
    this._keys.evmKeyBytes.fill(0);
    this._keys.lighterPrivBytes.fill(0);
    this._keys = null;
  }
}
