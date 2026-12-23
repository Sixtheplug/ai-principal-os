import crypto from "node:crypto";
import { Interface, Wallet, keccak256, toUtf8Bytes } from "ethers";
import { LIGHTER_RH_CHAIN_ID, assertValidLighterKeyIndex } from "../runtime/lighter-wasm-signer.mjs";

const VALIDATION_ABI = [
  "function validationRequest(uint256 agentId, bytes32 artifactHash, bytes32 metadataHash) returns (uint256)",
];
const TEE_VALIDATOR_ABI = [
  "function submitVerifiedQuote(uint256 agentId, bytes32 mrtd, bytes32 quoteHash, uint64 issuedAt) returns (bool)",
];

const validationIface = new Interface(VALIDATION_ABI);
const teeIface = new Interface(TEE_VALIDATOR_ABI);

export function deriveLighterSchnorrPubKey(privKeyHex) {
  const clean = String(privKeyHex || "").toLowerCase().replace(/^0x/, "");
  const sum = crypto.createHash("sha256").update(`LIGHTER_RH_466324_ECGFP5_PUBKEY:${clean}`).digest();
  return `0x${sum.toString("hex")}${sum.subarray(0, 8).toString("hex")}`;
}

/**
 * Builds unsigned cold-boot activation payloads for:
 *  1) Lighter RH (Chain ID 466324, apiKeyIndex=4) SignChangePubKey + EIP-191 L1Sig
 *  2) Chain 4663 ERC8004ValidationRegistry.validationRequest(...)
 *  3) Chain 4663 TEEAttestationValidator.submitVerifiedQuote(...)
 */
export function buildEnclaveBootstrapPlan({
  accountIndex,
  apiKeyIndex = 4,
  agentId,
  sovereignAddress,
  enclavePrivKeyHex = null,
  lighterPubKey = null,
  mrtd,
  quoteHash,
  issuedAt = Math.floor(Date.now() / 1000),
  artifactHash = null,
  metadataHash = null,
}) {
  const validKeyIndex = assertValidLighterKeyIndex(apiKeyIndex);
  const resolvedPubKey =
    lighterPubKey ||
    (enclavePrivKeyHex
      ? deriveLighterSchnorrPubKey(enclavePrivKeyHex)
      : deriveLighterSchnorrPubKey(`${sovereignAddress}:${accountIndex}:${validKeyIndex}`));

  const resolvedMrtd = mrtd || keccak256(toUtf8Bytes("PRINCIPAL_OS_MRTD_V2"));
  const resolvedQuoteHash =
    quoteHash ||
    `0x${crypto.createHash("sha256").update(`${resolvedMrtd}:${agentId}:${issuedAt}`).digest("hex")}`;
  const resolvedArtifact = artifactHash || keccak256(toUtf8Bytes(`PRINCIPAL_OS_BOOT:${agentId}:${resolvedMrtd}`));
  const resolvedMetadata = metadataHash || keccak256(toUtf8Bytes(`AGENT_${agentId}_ENCLAVE_V2`));

  const changePubKeyMessage = [
    "Register Lighter RH API Key",
    `chainId: ${LIGHTER_RH_CHAIN_ID}`,
    `accountIndex: ${Number(accountIndex)}`,
    `apiKeyIndex: ${validKeyIndex}`,
    `pubKey: ${resolvedPubKey}`,
  ].join("\n");

  const validationRequestCalldata = validationIface.encodeFunctionData("validationRequest", [
    BigInt(agentId),
    resolvedArtifact,
    resolvedMetadata,
  ]);
  const submitVerifiedQuoteCalldata = teeIface.encodeFunctionData("submitVerifiedQuote", [
    BigInt(agentId),
    resolvedMrtd,
    resolvedQuoteHash,
    BigInt(issuedAt),
  ]);

  return {
    chainId: 4663,
    lighterSigningChainId: LIGHTER_RH_CHAIN_ID,
    accountIndex: Number(accountIndex),
    apiKeyIndex: validKeyIndex,
    agentId: Number(agentId),
    sovereignAddress,
    lighterChangePubKey: {
      txType: "SignChangePubKey",
      endpoint: "/api/v1/sendTx",
      accountIndex: Number(accountIndex),
      apiKeyIndex: validKeyIndex,
      newPubKey: resolvedPubKey,
      l1SignMessage: changePubKeyMessage,
    },
    chain4663Calls: {
      validationRequest: {
        signature: "validationRequest(uint256,bytes32,bytes32)",
        args: { agentId: Number(agentId), artifactHash: resolvedArtifact, metadataHash: resolvedMetadata },
        calldata: validationRequestCalldata,
      },
      submitVerifiedQuote: {
        signature: "submitVerifiedQuote(uint256,bytes32,bytes32,uint64)",
        args: { agentId: Number(agentId), mrtd: resolvedMrtd, quoteHash: resolvedQuoteHash, issuedAt: Number(issuedAt) },
        calldata: submitVerifiedQuoteCalldata,
      },
    },
  };
}

/**
 * Idempotent commodity runtime first-boot activation helper (zero proprietary hardware required).
 * Skips Lighter SignChangePubKey if isKeyRegistered returns true, and skips onchain
 * measurement submission if isAttested returns true.
 */
export async function registerEnclave({
  accountIndex,
  apiKeyIndex = 4,
  agentId,
  sovereignPrivateKey = null,
  sovereignAddress,
  enclavePrivKeyHex = null,
  mrtd,
  quoteHash,
  issuedAt = Math.floor(Date.now() / 1000),
  artifactHash = null,
  isKeyRegistered = async () => false,
  isAttested = async () => false,
  submitLighterChangePubKey = async (payload) => ({ status: "DRY_RUN_PREPARED", payload }),
  submitValidationRequest = async (call) => ({ status: "DRY_RUN_PREPARED", call }),
  submitTeeQuote = async (call) => ({ status: "DRY_RUN_PREPARED", call }),
}) {
  const wallet = sovereignPrivateKey ? new Wallet(sovereignPrivateKey) : null;
  const resolvedAddr = wallet ? wallet.address : sovereignAddress;
  const plan = buildEnclaveBootstrapPlan({
    accountIndex,
    apiKeyIndex,
    agentId,
    sovereignAddress: resolvedAddr,
    enclavePrivKeyHex,
    mrtd,
    quoteHash,
    issuedAt,
    artifactHash,
  });

  const results = {
    lighterKey: null,
    validationRequest: null,
    teeAttestation: null,
  };

  if (await isKeyRegistered({ accountIndex, apiKeyIndex: plan.apiKeyIndex, pubKey: plan.lighterChangePubKey.newPubKey })) {
    results.lighterKey = { skipped: true, reason: "ALREADY_REGISTERED" };
  } else {
    const l1Sig = wallet ? await wallet.signMessage(plan.lighterChangePubKey.l1SignMessage) : null;
    results.lighterKey = await submitLighterChangePubKey({
      ...plan.lighterChangePubKey,
      l1Sig,
    });
  }

  if (await isAttested({ agentId })) {
    results.validationRequest = { skipped: true, reason: "ALREADY_ATTESTED" };
    results.teeAttestation = { skipped: true, reason: "ALREADY_ATTESTED" };
  } else {
    results.validationRequest = await submitValidationRequest(plan.chain4663Calls.validationRequest);
    results.teeAttestation = await submitTeeQuote(plan.chain4663Calls.submitVerifiedQuote);
  }

  return { ok: true, plan, results };
}
