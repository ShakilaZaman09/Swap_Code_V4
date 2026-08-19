/**
 * Measure the on-chain size of the INDEPENDENT ETH-redeem (E4) attestation tx:
 * a standalone Bitcoin tx that spends one of the committer's own P2WPKH UTXOs
 * and carries the ETH stateHash commitment in an OP_RETURN — no HTLC involved.
 * Real serialization via BtcSimNode (P2WPKH wallet). Reports actual vsize + fee.
 *
 * Run: npx hardhat run scripts/measureRedeemAnchor.ts
 */
import { BtcSimNode } from "../src/btc/simnode";
import { sendOpReturn } from "../src/btc/htlc";
import * as bitcoin from "bitcoinjs-lib";

const rnd = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff));

async function vsizeOf(btc: BtcSimNode, txid: string) {
  const hex = await btc.getRawTransaction(txid, false);
  const tx = bitcoin.Transaction.fromHex(hex);
  return { vsize: tx.virtualSize(), weight: tx.weight(), bytes: hex.length / 2, ins: tx.ins.length, outs: tx.outs.length };
}

async function main() {
  const btc = new BtcSimNode(80); // 80 matured P2WPKH coinbase UTXOs in the wallet

  // payload variants (hex, no 0x)
  const commitment = rnd(32).toString("hex");                       // stateHash(E4)
  const tag = Buffer.from("XSW4").toString("hex");                  // 4B marker
  const swapId = rnd(32).toString("hex");                          // 32B
  const full = tag + swapId + commitment;                          // 68B: tag|swapId|commitment

  const cases: [string, string][] = [
    ["commitment only (32B)", commitment],
    ["full  tag|swapId|commit (68B)", full],
  ];

  console.log("INDEPENDENT ETH-redeem attestation tx (1 P2WPKH in, OP_RETURN + change)\n");
  console.log("payload".padEnd(34) + "bytes".padStart(7) + "payloadB".padStart(10) + "vsize".padStart(8) + "weight".padStart(8) + "  in/out");
  console.log("-".repeat(78));

  const FEERATES = [5, 20]; // sat/vB
  for (const [name, data] of cases) {
    const txid = await sendOpReturn(btc, data);
    await btc.generateToAddress(1, await btc.getNewAddress());
    const m = await vsizeOf(btc, txid);
    const fees = FEERATES.map((r) => `${(m.vsize * r).toLocaleString()} sat @${r}`).join("  |  ");
    console.log(
      name.padEnd(34) + String(m.bytes).padStart(7) + String(data.length / 2).padStart(10) +
      String(m.vsize).padStart(8) + String(m.weight).padStart(8) + `   ${m.ins}/${m.outs}`
    );
    console.log("    fee:  " + fees);
  }
  console.log("\nnote: OP_RETURN standard relay limit = 80 payload bytes; 68B fits in one push.");
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
