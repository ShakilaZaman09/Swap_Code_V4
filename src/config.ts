import * as dotenv from "dotenv";
import { RpcConfig } from "./btc/rpc";

dotenv.config();

export const btcRpcConfig: RpcConfig = {
  url: process.env.BTC_RPC_URL || "http://127.0.0.1:18443",
  user: process.env.BTC_RPC_USER || "swapuser",
  pass: process.env.BTC_RPC_PASS || "swappass",
  wallet: process.env.BTC_WALLET || "swapwallet",
};

export const btcSwapAmount = parseFloat(process.env.BTC_SWAP_AMOUNT || "0.01");
export const ethSwapAmount = process.env.ETH_SWAP_AMOUNT || "1.0";

// Assumption A4 made concrete and ENFORCED on-chain (constructor arg to the swap):
//     Delta = k_B*tau_B + k_E*tau_E + Phi
export const btcConfirmations   = Number(process.env.BTC_K || 6);            // k_B
export const btcBlockSeconds    = Number(process.env.BTC_TAU || 600);        // tau_B
export const ethFinalitySlots   = Number(process.env.ETH_K || 32);           // k_E
export const ethSlotSeconds     = Number(process.env.ETH_TAU || 12);         // tau_E
export const mirrorSlackSeconds = Number(process.env.MIRROR_SLACK || 600);   // Phi

/** Delta in seconds. Default 6*600 + 32*12 + 600 = 4584 s (~76 min). */
export const marginDelta = Number(process.env.MARGIN_DELTA ||
  btcConfirmations * btcBlockSeconds + ethFinalitySlots * ethSlotSeconds + mirrorSlackSeconds);

export const DEPLOYMENTS_FILE = "deployments.json";
