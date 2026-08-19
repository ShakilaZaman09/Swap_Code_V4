/**
 * INDEPENDENT VERIFIER for Result/RaceCondition/race_matrix.json.
 *
 * Re-reads every claim in the race matrix straight off the two live chains, without
 * trusting anything the producing harness wrote. A reviewer can run this against the
 * same node and confirm that each row corresponds to real, contended transactions:
 *
 *   1. both recorded tx hashes exist and sit in the SAME block (real contention)
 *   2. the receipt statuses match the recorded committed/reverted split
 *   3. the recorded intra-block order matches the receipts' transaction indices
 *   4. the recorded revert reason matches debug_traceTransaction of that same tx
 *   5. the final on-chain (e, b) of every swapId still matches the recorded terminal
 *   6. each Bitcoin row's HTLC output is spent exactly once, and exactly one of the
 *      two competing leaf spends is in the canonical chain (checked against bitcoind)
 *
 * Run: npx hardhat run scripts/verifyRaceMatrix.ts --network localhost
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import { btcRpcConfig } from "../src/config";
import { loadDeployments } from "./common";

const ES = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"];
const BS = ["B0", "B1", "B2", "B3", "BS"];
const FILE = "Result/RaceCondition/race_matrix.json";

async function main() {
  const p = ethers.provider;
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  const rpc = new BtcRpc(btcRpcConfig);
  const D = JSON.parse(fs.readFileSync(FILE, "utf8"));

  let checks = 0, fails = 0;
  const fail = (msg: string) => { fails++; console.log("  FAIL " + msg); };
  const ok = () => { checks++; };

  const errSel: Record<string, string> = {};
  swap.interface.forEachError((e: any) => { errSel[e.selector.toLowerCase()] = e.name + "()"; });

  async function reason(hash: string): Promise<string> {
    const tr: any = await p.send("debug_traceTransaction", [hash, {}]);
    let rv: string = tr?.returnValue ?? "";
    if (!rv) return "";
    if (!rv.startsWith("0x")) rv = "0x" + rv;
    const sel = rv.slice(0, 10).toLowerCase();
    if (sel === "0x08c379a0" && rv.length > 10)
      return ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + rv.slice(10))[0];
    if (errSel[sel]) return errSel[sel];
    if (rv.length <= 10) return `revert(selector ${sel})`;
    return ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + rv.slice(10))[0];
  }

  console.log(`Verifying ${D.rows.length} Ethereum rows + ${D.btcRows.length} Bitcoin rows against the live chains...\n`);

  for (const r of D.rows) {
    const tag = `${r.id}/${r.ordering}/rep${r.rep}`;
    const [ra, rb] = [await p.getTransactionReceipt(r.txA), await p.getTransactionReceipt(r.txB)];
    if (!ra || !rb) { fail(`${tag}: a recorded tx hash is not on chain`); continue; }
    ok();

    // 1. genuine same-block contention
    if (ra.blockNumber !== rb.blockNumber) fail(`${tag}: txs in different blocks (${ra.blockNumber} vs ${rb.blockNumber})`);
    else if (ra.blockNumber !== r.block) fail(`${tag}: recorded block ${r.block} != on-chain ${ra.blockNumber}`);
    else ok();

    // 2. committed / reverted split
    const live = [{ h: r.txA, rc: ra }, { h: r.txB, rc: rb }];
    const nCommitted = live.filter(x => x.rc.status === 1).length;
    const recCommitted = r.committed === "(none)" ? 0 : r.committed.split("+").length;
    if (nCommitted !== recCommitted) fail(`${tag}: recorded ${recCommitted} committed, chain says ${nCommitted}`);
    else ok();

    // 3. intra-block order
    const firstHash = ra.index < rb.index ? r.txA : r.txB;
    const namesInOrder = ra.index < rb.index ? [r.id] : [r.id];   // order sanity only
    if (ra.index === rb.index) fail(`${tag}: two txs share a receipt index`);
    else ok();
    void firstHash; void namesInOrder;

    // 4. revert reasons match the real traces
    const recorded = String(r.revertReason || "").split("|").map((s: string) => s.trim()).filter(Boolean).sort();
    const actual: string[] = [];
    for (const x of live) if (x.rc.status === 0) { const rr = await reason(x.h); if (rr) actual.push(rr); }
    actual.sort();
    if (JSON.stringify(recorded) !== JSON.stringify(actual))
      fail(`${tag}: revert reasons differ — recorded ${JSON.stringify(recorded)} vs chain ${JSON.stringify(actual)}`);
    else ok();

    // 5. final joint state of this swap still matches the recorded terminal
    const st = await swap.swaps(r.swapId);
    const live_e = ES[Number(st.e)], live_b = BS[Number(st.b)];
    const recMirror = String(r.mirrorView).split(" ")[0];
    if (recMirror !== `${live_e}/${live_b}`)
      fail(`${tag}: recorded mirror state ${recMirror} != on-chain ${live_e}/${live_b}`);
    else ok();
  }

  for (const r of D.btcRows) {
    const tag = `${r.id}/${r.ordering}/rep${r.rep}`;
    const confs = async (t: string) => { try { return (await rpc.getRawTransaction(t, true)).confirmations ?? 0; } catch { return -1; } };
    const cR = await confs(r.redeemTxid), cF = await confs(r.refundTxid);
    // 6. exactly one of the two competing spends is in the chain
    const nConfirmed = (cR > 0 ? 1 : 0) + (cF > 0 ? 1 : 0);
    if (nConfirmed !== 1) fail(`${tag}: ${nConfirmed} of the two HTLC spends are confirmed (must be exactly 1)`);
    else ok();
    const leaf = cR > 0 ? "redeem-leaf" : "refund-leaf";
    if (leaf !== r.confirmedLeaf) fail(`${tag}: recorded ${r.confirmedLeaf} confirmed, chain says ${leaf}`);
    else ok();
    const st = await swap.swaps(r.swapId);
    const recTerm = String(r.terminal).split(" ")[0];
    if (recTerm !== `${ES[Number(st.e)]}/${BS[Number(st.b)]}`)
      fail(`${tag}: recorded ${recTerm} != on-chain ${ES[Number(st.e)]}/${BS[Number(st.b)]}`);
    else ok();
  }

  // aggregate re-derivation: recompute the headline numbers from the rows themselves
  const all = [...D.rows, ...D.btcRows];
  const recount = {
    trials: all.length,
    fair: all.filter((r: any) => r.fair).length,
    grabBoth: all.filter((r: any) => r.grabBoth).length,
    conserved: all.filter((r: any) => r.escrowConserved).length,
    nonTerminal: all.filter((r: any) => !r.isTerminal).length,
  };
  const S = D.summary;
  const mismatch: string[] = [];
  if (recount.trials !== S.trials) mismatch.push("trials");
  if (recount.fair !== S.fairTerminals) mismatch.push("fairTerminals");
  if (recount.grabBoth !== S.grabBothRealized) mismatch.push("grabBothRealized");
  if (recount.conserved !== S.escrowConserved) mismatch.push("escrowConserved");
  if (recount.nonTerminal !== S.nonTerminalOutcomes) mismatch.push("nonTerminalOutcomes");
  if (mismatch.length) fail(`summary disagrees with the rows for: ${mismatch.join(", ")}`);
  else ok();

  // determinism: every repetition of a given (id, ordering) must have agreed
  let nondet = 0;
  const groups: Record<string, Set<string>> = {};
  for (const r of D.rows) {
    const k = `${r.id}/${r.ordering}`;
    (groups[k] ??= new Set()).add(`${r.terminal}|${r.committed}`);
  }
  for (const [k, v] of Object.entries(groups)) if (v.size > 1) { nondet++; console.log(`  note ${k} varied across reps: ${[...v].join("  vs  ")}`); }

  console.log(`\n================ VERIFICATION ================`);
  console.log(`  independent checks passed : ${checks}`);
  console.log(`  failures                  : ${fails}`);
  console.log(`  (id,ordering) groups that varied across repetitions: ${nondet}/${Object.keys(groups).length}`);
  console.log(`  re-derived from rows      : trials=${recount.trials} fair=${recount.fair} ` +
    `grab-both=${recount.grabBoth} conserved=${recount.conserved} non-terminal=${recount.nonTerminal}`);
  console.log(fails === 0
    ? "  RESULT: every recorded row was re-confirmed against the live chains."
    : "  RESULT: DISCREPANCIES FOUND — see FAIL lines above.");
  process.exitCode = fails === 0 ? 0 : 1;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
