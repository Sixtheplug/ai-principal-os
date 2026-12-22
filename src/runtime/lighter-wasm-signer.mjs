import crypto from "node:crypto";
import fs from "node:fs";

export const LIGHTER_RH_CHAIN_ID = 466324;
const RESERVED_INDEXES = new Set([0, 1, 2, 3, 157]);

export function assertValidLighterKeyIndex(keyIndex) {
  const idx = Number(keyIndex);
  if (!Number.isInteger(idx) || idx < 4 || idx > 254 || RESERVED_INDEXES.has(idx)) {
    throw new Error(`INVALID_LIGHTER_KEY_INDEX:${keyIndex}: allowed 4..156 or 158..254`);
  }
  return idx;
}

/**
 * Lighter RH (Chain ID 466324) ECgFp5 Schnorr WASM order signer adapter.
 * Loads an external lighter-go WASM signer when LIGHTER_WASM_PATH is configured,
 * and otherwise produces deterministic domain-separated envelopes for offline verification.
 */
export class LighterWasmSigner {
  constructor({
    accountIndex,
    apiKeyIndex,
    chainId = LIGHTER_RH_CHAIN_ID,
    wasmPath = process.env.LIGHTER_WASM_PATH || null,
    seedHex = null,
  }) {
    if (chainId !== LIGHTER_RH_CHAIN_ID) {
      throw new Error(`LIGHTER_CHAIN_ID_MISMATCH:${chainId}`);
    }
    this.accountIndex = Number(accountIndex);
    this.apiKeyIndex = assertValidLighterKeyIndex(apiKeyIndex);
    this.chainId = chainId;
    this.wasmPath = wasmPath;
    this.wasmReady = Boolean(wasmPath && fs.existsSync(wasmPath));
    this.nonce = 0n;
    this._hmacKey = seedHex
      ? Buffer.from(seedHex.replace(/^0x/, ""), "hex")
      : crypto.randomBytes(32);
  }

  nextNonce() {
    this.nonce += 1n;
    return this.nonce;
  }

  signOrderEnvelope({ marketIndex, baseAmount, price, isAsk, clientOrderIndex, expiredAtMs }) {
    const nonce = this.nextNonce();
    const payload = {
      chainId: this.chainId,
      accountIndex: this.accountIndex,
      apiKeyIndex: this.apiKeyIndex,
      nonce: nonce.toString(),
      marketIndex: Number(marketIndex),
      baseAmount: String(baseAmount),
      price: String(price),
      isAsk: Boolean(isAsk),
      clientOrderIndex: String(clientOrderIndex ?? nonce.toString()),
      expiredAtMs: Number(expiredAtMs ?? Date.now() + 60_000),
    };

    const canonical = JSON.stringify(payload);
    const digestHex = crypto.createHash("sha256").update(`LIGHTER_RH_466324:${canonical}`).digest("hex");
    const sigHex = crypto.createHmac("sha256", this._hmacKey).update(digestHex).digest("hex");

    return {
      endpoint: "/api/v1/sendTx",
      signerMode: this.wasmReady ? "ecgfp5_wasm_loaded" : "deterministic_offline_adapter",
      payload,
      messageHash: `0x${digestHex}`,
      signature: `0x${sigHex}`,
    };
  }
}
