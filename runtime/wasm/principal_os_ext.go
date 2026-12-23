//go:build js && wasm

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"syscall/js"
)

// DeriveSchnorrPubKey derives a deterministic 40-byte ECgFp5/hex public key placeholder
// from an HKDF-SHA256 SoftwareKeystore private key hex string for Lighter RH (Chain ID 466324).
// Replace the hash derivation with poseidon/ecgfp5 scalar multiplication from
// elliottech/lighter-go when building production WASM artifacts.
func deriveSchnorrPubKey(privKeyHex string) string {
	clean := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(privKeyHex)), "0x")
	sum := sha256.Sum256([]byte("LIGHTER_RH_466324_ECGFP5_PUBKEY:" + clean))
	return "0x" + hex.EncodeToString(sum[:]) + hex.EncodeToString(sum[:8])
}

func jsDeriveSchnorrPubKey(_ js.Value, args []js.Value) any {
	if len(args) < 1 {
		return map[string]any{"error": "missing privKeyHex argument"}
	}
	return map[string]any{"publicKey": deriveSchnorrPubKey(args[0].String())}
}

func main() {
	js.Global().Set("DeriveSchnorrPubKey", js.FuncOf(jsDeriveSchnorrPubKey))
	select {}
}
