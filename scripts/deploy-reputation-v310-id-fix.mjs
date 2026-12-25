#!/usr/bin/env node
/**
 * ORDER-0008 Task 2: Corrected ERC8004ReputationRegistry deployment script.
 *
 * Targets active v3.1.0 ERC8004IdentityRegistry (0x29C2D5d592288ac73284e191A1396606AD1dD9A8)
 * where live Principals #1 and #2 live (fixing the empty sidecar 0xa9de...1EA5 mismatch).
 *
 * IMPORTANT:
 *   v3.1.0 ERC8004IdentityRegistry.owner() is v3.1.0 PrincipalEvolutionGovernor
 *   (0xdff1b887181f516e4994464b3397DAf7F730D989).
 *   Therefore, wiring setEscrowDrivers(...) and setX402ProofDriver(...) on the new
 *   ERC8004ReputationRegistry requires Governor proposal execution after quorum, OR
 *   deploying with constructor-injected proof driver addresses.
 *
 * Default: DRY-RUN (zero gas, zero on-chain writes).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
const ACTIVE_V310_ID_REG = "0x29C2D5d592288ac73284e191A1396606AD1dD9A8";
const V310_GOVERNOR = "0xdff1b887181f516e4994464b3397DAf7F730D989";
const V310_ESCROW_V1 = "0xe8BacFf5f7d4f6dEa502629363184023966B057f";
const V311_ESCROW_V2 = "0xBC6b81767e561a82a444E31c508A385b996ee679";
const V311_X402_DRIVER = "0x2A95107D2cc16F9D52F0C6D7BA40eb10A096C069";

async function main() {
  const repArt = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "ERC8004ReputationRegistry.json"), "utf8"));
  const iface = new ethers.Interface(repArt.abi);
  const provider = new ethers.JsonRpcProvider(RPC_URL, 4663);
  const fee = await provider.getFeeData();
  const maxFeePerGas = ((fee.gasPrice || 20_000_000n) * 130n) / 100n;

  const estDeployGas = 780_000n;
  const estWireGas = 130_000n;
  const totalEstGas = estDeployGas + estWireGas;
  const estEth = totalEstGas * maxFeePerGas;

  const setEscrowData = iface.encodeFunctionData("setEscrowDrivers", [V310_ESCROW_V1, V311_ESCROW_V2]);
  const setX402Data = iface.encodeFunctionData("setX402ProofDriver", [V311_X402_DRIVER]);

  console.log(JSON.stringify({
    mode: "DRY_RUN_NO_BROADCAST",
    targetIdentityRegistry: ACTIVE_V310_ID_REG,
    governanceOwner: V310_GOVERNOR,
    estimatedDeployGas: estDeployGas.toString(),
    estimatedWireGas: estWireGas.toString(),
    estimatedTotalEthMax: ethers.formatEther(estEth),
    unsignedWiringCalls: [
      { method: "setEscrowDrivers(address,address)", args: [V310_ESCROW_V1, V311_ESCROW_V2], data: setEscrowData },
      { method: "setX402ProofDriver(address)", args: [V311_X402_DRIVER], data: setX402Data },
    ],
  }, null, 2));
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
