import * as fs from "fs";
import { ethers } from "hardhat";
import { DEPLOYMENTS_FILE } from "../src/config";

export interface Deployments {
  network: string;
  btcMirror: string;
  swapStateMachine: string;
  ethLockVerifier: string;
}

export function loadDeployments(): Deployments {
  if (!fs.existsSync(DEPLOYMENTS_FILE)) {
    throw new Error(`${DEPLOYMENTS_FILE} not found — run 'npm run deploy' first.`);
  }
  return JSON.parse(fs.readFileSync(DEPLOYMENTS_FILE, "utf8"));
}

/** Ethereum automaton M_E, indexed by the on-chain enum value (0..8). */
export const ESTATE = [
  "E0_PROPOSED",
  "E1_ETH_LOCKED",
  "E2_BTC_LOCK_MIRRORED",
  "E3_BTC_REDEEM_MIRRORED",
  "E4_REDEEMED",
  "E5_REFUNDED",
  "ER_REORG_HOLD",
  "ED_DISPUTED",
  "ES_REJECTED",
];

/**
 * Bitcoin automaton M_B. Bitcoin is scriptless: it holds no persistent state, so
 * these are *emulated* states, evidenced on-chain by transactions / spending paths:
 *   B0 PROPOSED       HTLC terms agreed, P2WSH address derived, not funded
 *   B1 LOCKED         ETH-lock verified (EthLockVerifier) + committed in OP_RETURN,
 *                     and the P2WSH HTLC funded (one folded tx)
 *   B2 REDEEMED       redeem-leaf (IF branch) spent -> reveals the secret
 *   B3 REFUNDED       refund-leaf (ELSE branch, CLTV) spent -> rollback
 */
export const BSTATE = [
  "B0_PROPOSED",
  "B1_BTC_LOCKED",
  "B2_BTC_REDEEMED",
  "B3_BTC_REFUNDED",
  "BS_REJECTED",
];

/** Generate a 32-byte secret and its SHA-256 hashlock (matches BTC OP_SHA256). */
export function newSecret(): { secret: string; hashlock: string } {
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const hashlock = ethers.sha256(secret);
  return { secret, hashlock };
}

export function section(title: string) {
  console.log("\n" + "=".repeat(72));
  console.log("  " + title);
  console.log("=".repeat(72));
}

export function step(n: number | string, title: string) {
  console.log(`\n[${n}] ${title}`);
}

export async function printSwap(swap: any, swapId: string) {
  const s = await swap.getSwap(swapId);
  // getSwap -> (alice,bob,vE,vB,H,TE,TB,e,b,secret)
  console.log("    M_E state    :", ESTATE[Number(s[7])], " | M_B state:", BSTATE[Number(s[8])]);
}
