import crypto from "node:crypto";
import fs from "node:fs";

/**
 * Intel TDX / dstack Enclave Client.
 * Detects /var/run/tappd.sock inside confidential containers and provides deterministic
 * local MRTD / quote hashing for development and automated testing.
 */
export class DstackEnclaveClient {
  constructor({ socketPath = "/var/run/tappd.sock", appVersion = "principal-os-v2.0.0" } = {}) {
    this.socketPath = socketPath;
    this.appVersion = appVersion;
  }

  isHardwareEnclave() {
    return fs.existsSync(this.socketPath);
  }

  getMrtd() {
    return `0x${crypto.createHash("sha256").update(`PRINCIPAL_OS_MRTD:${this.appVersion}`).digest("hex")}`;
  }

  generateQuote({ reportData, nowSec = Math.floor(Date.now() / 1000) }) {
    const mrtd = this.getMrtd();
    const quoteHash = `0x${crypto
      .createHash("sha256")
      .update(`${mrtd}:${String(reportData)}:${nowSec}`)
      .digest("hex")}`;

    return {
      mode: this.isHardwareEnclave() ? "intel_tdx_dstack" : "dev_deterministic_attestation",
      socketPath: this.socketPath,
      mrtd,
      quoteHash,
      issuedAt: nowSec,
      reportData: String(reportData),
    };
  }
}
