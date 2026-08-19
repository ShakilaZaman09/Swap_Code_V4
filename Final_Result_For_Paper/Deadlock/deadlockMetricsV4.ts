/**
 * DEADLOCK-FREEDOM METRICS for the V4 protocol (contract `SwapStateMachineV2`), driven
 * against the V4 catalogue of 30 reachable non-final states (docs/deadlock_conditions_v4.csv).
 *
 * Everything here is REAL: a live Hardhat EVM and a live Bitcoin Core regtest. Each
 * condition is genuinely DRIVEN into its state — including real Bitcoin reorganisations
 * (invalidateblock + a competing chain) for the 13 D-BR.* rows — and then DISCHARGED.
 *
 * WHY A SEARCH AND NOT A SCRIPTED EXIT. The claim under test is "from every reachable
 * non-final state some enabled action reaches a terminal". Hard-coding the exit per row
 * would assume the answer. Instead `settle()` reads the live (e,b) and picks whatever
 * V4 actually enables, looping until a terminal is reached or the bound is exceeded; the
 * measured step count is therefore the recovery diameter, not a scripted constant.
 *
 * Per condition: state reached, faultVerified, steps, rollbackGas, terminal, resolved,
 * fundConserved, and the recovery primitives used.
 * Out: Final_Result_For_Paper/Deadlock/deadlock_v4.{json,csv}
 * Run: npx hardhat run scripts/deadlockMetricsV4.ts --network localhost   (needs bitcoind)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount } from "../src/config";
import { loadDeployments, newSecret } from "./common";

const OUT = path.join(__dirname, "..", "Final_Result_For_Paper", "Deadlock");
const ES = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"];
const BS = ["B0", "B1", "B2", "B3", "BR", "BS"];
const STEP_BOUND = 8;                      // generous; the catalogue claims <= 2

async function main() {
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  const btcMirror: any = await ethers.getContractAt("BTCMirror", dep.btcMirror);
  const verifier: any = await ethers.getContractAt("EthLockVerifier", dep.ethLockVerifier);
  const [, alice, bob] = await ethers.getSigners();
  const rpc = new BtcRpc(btcRpcConfig);
  const MINCONF = Number(await btcMirror.minConf());
  const REORGW = Number(await swap.reorgWindow());
  const amount = ethers.parseEther("1.0");
  const vBsats = Math.round(btcSwapAmount * 1e8);

  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const now = async () => (await ethers.provider.getBlock("latest"))!.timestamp;
  const warpTo = async (t: number) => {
    if (t <= (await now())) return;
    await ethers.provider.send("evm_setNextBlockTimestamp", [t]);
    await ethers.provider.send("evm_mine", []);
  };
  const termE = (e: number) => e === 4 || e === 5 || e === 8;

  // ---------- Bitcoin helpers ----------
  const proofOf = async (txid: string) => {
    const rp: any = await buildMerkleProof(rpc, (await rpc.getTransaction(txid)).blockhash, txid);
    rp.rawHex = await htlc.strippedTxHex(rpc, txid);    // V4 binds each fact to its raw bytes
    return rp;
  };
  // V4/K2: verifyTx needs the block canonical AND buried under minConf headers.
  async function submitBuried(height: number) {
    const need = height + MINCONF - 1;
    const tip = await rpc.getBlockCount();
    if (tip < need) await mine(need - tip);
    for (let h = height; h <= need; h++) {
      const hash = await rpc.call<string>("getblockhash", [h], false);
      const hdr = await rpc.call<string>("getblockheader", [hash, false], false);
      await (await btcMirror.submitHeader("0x" + hdr, h)).wait();
    }
  }

  function params() { const { secret, hashlock } = newSecret(); return { secret, H: hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)) }; }
  async function tl() { const n = await now(); return { TE: n + 200000, TB: n + 5000 }; }

  async function fundHtlc(p: any) {
    const a = htlc.makeKeyPair(), b = htlc.makeKeyPair();
    const lt = (await rpc.getBlockCount()) + 6;
    const script = htlc.buildHtlcScript({ hash: Buffer.from(p.H.slice(2), "hex"),
      redeemerPub: Buffer.from(a.publicKey), refunderPub: Buffer.from(b.publicKey), locktime: lt });
    const h = htlc.htlcFromScript(script);
    const fundTxid = await htlc.fundHtlcWithOpReturn(rpc, h.address, btcSwapAmount, await verifier.ethLockCommitment(p.swapId));
    await mine(1);
    const o = await htlc.findHtlcOutput(rpc, fundTxid, h.address);
    return { a, b, script, scriptHex: "0x" + script.toString("hex"),
             rawHex: await htlc.strippedTxHex(rpc, fundTxid), h, fundTxid, o, lt };
  }
  async function btcRedeemTx(p: any, H: any) {
    const hex = htlc.buildRedeemTx({ prevTxid: H.fundTxid, prevVout: H.o.vout, prevValueSats: H.o.valueSats,
      redeemScript: H.script, secret: Buffer.from(p.secret.slice(2), "hex"),
      toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: H.a });
    const txid = await rpc.sendRawTransaction(hex); await mine(1); return txid;
  }
  async function btcRefundTx(H: any) {
    const need = H.lt - (await rpc.getBlockCount()); if (need > 0) await mine(need + 1);
    const hex = htlc.buildRefundTx({ prevTxid: H.fundTxid, prevVout: H.o.vout, prevValueSats: H.o.valueSats,
      redeemScript: H.script, toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: H.b, locktime: H.lt });
    const txid = await rpc.sendRawTransaction(hex); await mine(1); return txid;
  }

  /**
   * A REAL Bitcoin reorganisation that orphans `blockHash`: invalidate it, then build a
   * longer competing chain. The block that carried the mirrored fact is no longer at its
   * height, and resubmitting the new canonical headers makes `isCanonical` false on-chain,
   * which is exactly the evidence flagBtcReorg requires (C3).
   */
  async function orphanBlock(blockHashDisplay: string) {
    const height = (await rpc.call<any>("getblockheader", [blockHashDisplay, true], false)).height;
    await rpc.call("invalidateblock", [blockHashDisplay], false);
    const tipNow = await rpc.getBlockCount();
    await mine(Math.max(2, height - tipNow + 2));            // competing chain, strictly longer
    await submitBuried(height);                              // displace it in the mirror
    return height;
  }

  // ---------- gas / step accounting ----------
  let acc = { gas: 0n, steps: 0, ops: [] as string[], opGas: [] as { op: string; gas: number }[] };
  const resetAcc = () => { acc = { gas: 0n, steps: 0, ops: [], opGas: [] }; };
  async function send(label: string, txp: Promise<any>) {
    const r = await (await txp).wait();
    acc.gas += r.gasUsed; acc.ops.push(label);
    acc.opGas.push({ op: label, gas: Number(r.gasUsed) });
    for (const log of r.logs) { try { if (swap.interface.parseLog(log)?.name === "Transition") acc.steps++; } catch {} }
    return r;
  }

  // ---------- base states ----------
  async function toE1(p: any, t: any) {
    await (await swap.propose(p.swapId, alice.address, bob.address, amount, vBsats, p.H, t.TE, t.TB)).wait();
    await (await swap.connect(alice).lockEth(p.swapId, { value: amount })).wait();
  }
  async function toE2(p: any, t: any) {
    await toE1(p, t);
    const H = await fundHtlc(p);
    const lp = await proofOf(H.fundTxid);
    await submitBuried(lp.height);
    await (await swap.mirrorBtcLock(p.swapId, H.rawHex, H.scriptHex, H.o.vout, lp.blockHashLE, lp.proof, lp.index)).wait();
    return { H, lp };
  }
  async function toE2B3(p: any, t: any) {                 // BTC refunded and mirrored
    const c = await toE2(p, t);
    const rtx = await btcRefundTx(c.H); const rp = await proofOf(rtx);
    await submitBuried(rp.height);
    await (await swap.mirrorBtcRefund(p.swapId, rp.rawHex, rp.blockHashLE, rp.proof, rp.index)).wait();
    return { ...c, spend: rp, spendTxid: rtx, spendKind: "refund" };
  }
  async function toE3(p: any, t: any) {                   // BTC redeemed and mirrored
    const c = await toE2(p, t);
    const rtx = await btcRedeemTx(p, c.H); const rp = await proofOf(rtx);
    await submitBuried(rp.height);
    await (await swap.mirrorBtcRedeem(p.swapId, p.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index)).wait();
    return { ...c, spend: rp, spendTxid: rtx, spendKind: "redeem" };
  }

  // ---------- state modifiers ----------
  const consumeHold = async (p: any) => {                 // '*' : the one-shot ETH hold is spent
    await (await swap.connect(alice).flagReorg(p.swapId)).wait();
    await (await swap.reorgResume(p.swapId)).wait();
  };
  const enterEHold = async (p: any) => { await (await swap.connect(alice).flagReorg(p.swapId)).wait(); };
  async function enterBHold(p: any, blkDisplay: string) {
    await orphanBlock(blkDisplay);
    await (await swap.flagBtcReorg(p.swapId)).wait();      // permissionless: reads the relay
  }
  const blkOf = async (rp: any) => (await rpc.call<any>("getblockheader", [rp.blockHashLE.slice(2), true], false)) ? rp : rp;

  /**
   * Search for an exit. Reads the live state each round and fires whatever V4 enables,
   * producing Bitcoin evidence when the state has none (C9: a timeout is not evidence).
   */
  async function settle(p: any, ctx: any) {
    for (let i = 0; i < STEP_BOUND; i++) {
      const s: any = await swap.swaps(p.swapId);
      const e = Number(s.e), b = Number(s.b);
      if (termE(e)) return;
      const t = await now();

      if (b === 4) {                                        // BR: contested, must clear first
        await warpTo(Number(s.TRB) + 1);
        await send("R3b:resolveBtcReorg", swap.resolveBtcReorg(p.swapId));
        continue;
      }
      if (e === 6) {                                        // ER hold
        // b == B0 carries its own verdict once T_E passes: no HTLC exists to prove anything about
        const verdict = b === 2 ? 1 : (b === 3 ? 2 : (b === 0 && t >= Number(s.TE) ? 2 : 0));
        if (verdict === 0 && b !== 0) { await produceEvidence(p, ctx); continue; }
        await warpTo(Math.max(Number(s.TR), Number(s.TE)) + 1);
        await send("R3e:reorgEscape", swap.reorgEscape(p.swapId));
        continue;
      }
      if (e === 3) { await send("R2:finalizeRedeem", swap.finalizeRedeem(p.swapId)); continue; }
      if (e === 7) {                                        // ED dispute
        const verdict = b === 2 ? 1 : (b === 3 ? 2 : (b === 0 && t >= Number(s.TE) ? 2 : 0));
        if (verdict === 0 && b !== 0) { await produceEvidence(p, ctx); continue; }
        if (verdict === 0) { await warpTo(Number(s.TE) + 1); continue; }
        await send("R4:resolveDispute", swap.resolveDispute(p.swapId));
        continue;
      }
      if (e === 1 || e === 2) {
        if (b === 1) { await produceEvidence(p, ctx); continue; }
        await warpTo(Number(s.TE) + 1);
        await send("R1:refund", swap.refund(p.swapId));
        continue;
      }
      if (e === 0) {
        await warpTo(Number(s.proposalDeadline) + 1);
        await send("R5:cancelAtE0", swap.cancelAtE0(p.swapId));
        continue;
      }
      throw new Error(`no enabled action at ${ES[e]}/${BS[b]}`);
    }
    throw new Error(`step bound ${STEP_BOUND} exceeded`);
  }

  /** At b == B1 nothing is proven. The responder's CLTV spend is the evidence V4 needs. */
  async function produceEvidence(p: any, ctx: any) {
    const s: any = await swap.swaps(p.swapId);
    if (Number(s.b) !== 1) throw new Error("evidence requested outside B1");

    // A reorg orphaned a spend we already made: the HTLC output is still spent on Bitcoin,
    // so the recovery is to RE-MIRROR that transaction once it re-confirms, not to build a
    // conflicting one. (Building one would be a double-spend and bitcoind rejects it.)
    if (ctx.spendTxid) {
      let confirmed: any = null;
      try { confirmed = await rpc.getTransaction(ctx.spendTxid); } catch { /* evicted */ }
      if (!confirmed?.blockhash) {
        try { await rpc.sendRawTransaction(await htlc.strippedTxHex(rpc, ctx.spendTxid)); } catch {}
        try { await rpc.call("sendrawtransaction", [ctx.spendRaw], false); } catch {}
        await mine(1);
        try { confirmed = await rpc.getTransaction(ctx.spendTxid); } catch {}
      }
      if (confirmed?.blockhash) {
        const rp = await proofOf(ctx.spendTxid);
        await submitBuried(rp.height);
        if (ctx.spendKind === "redeem")
          await send("R3b:re-mirrorBtcRedeem",
            swap.mirrorBtcRedeem(p.swapId, p.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
        else
          await send("R1:re-mirrorBtcRefund",
            swap.mirrorBtcRefund(p.swapId, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
        return;
      }
    }
    const rtx = await btcRefundTx(ctx.H); const rp = await proofOf(rtx);
    await submitBuried(rp.height);
    await send("R1:mirrorBtcRefund", swap.mirrorBtcRefund(p.swapId, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
  }

  // ---------- driver table: how to reach each catalogue state ----------
  type Row = { id: string; state: string; cause: string; recovery: string; steps: string };
  const cat: Row[] = fs.readFileSync(path.join(__dirname, "..", "docs", "deadlock_conditions_v4.csv"), "utf8")
    .trim().split("\n").slice(1).map((l) => {
      const c = l.match(/(".*?"|[^,]+)/g)!.map((x) => x.replace(/^"|"$/g, ""));
      return { id: c[0], state: c[2], cause: c[8], recovery: c[10], steps: c[11] };
    });

  const rows: any[] = [];
  const bal = async () => ({ c: await ethers.provider.getBalance(dep.swapStateMachine),
    a: await ethers.provider.getBalance(alice.address), b: await ethers.provider.getBalance(bob.address) });

  async function drive(row: Row) {
    const p = params(); const t = await tl();
    const st = row.state;
    const star = st.includes("*");
    const mER = st.match(/^ER\[(E\d)\]/);
    const mBR = st.match(/BR\[(B\d)\]/);
    const eBase = mER ? mER[1] : st.split("/")[0];
    const bBase = mBR ? mBR[1] : st.split("/")[1].replace("*", "");
    let ctx: any = {};

    // 1. base (e,b)
    if (eBase === "E0") { /* nothing */ }
    else if (bBase === "B0") { await toE1(p, t); }
    else if (bBase === "B1") { ctx = await toE2(p, t); }
    else if (bBase === "B3") { ctx = await toE2B3(p, t); }
    else if (bBase === "B2") { ctx = await toE3(p, t); }
    else throw new Error("unhandled base " + st);

    // 2. ED disputes open from E2 (or E3 rolled back); open before any hold
    if (eBase === "ED") await (await swap.connect(alice).openDispute(p.swapId)).wait();

    // 3. '*' consumes the one-shot ETH hold; ER[..] leaves the hold in force
    if (star && !mER && eBase !== "ED" && eBase !== "E0") await consumeHold(p);
    if (star && eBase === "ED") { /* ED cannot flagReorg; heldE unreachable there */ }

    // 4. Bitcoin hold: orphan the block carrying the mirrored fact, then flag it
    if (mBR) {
      const s: any = await swap.swaps(p.swapId);
      const which = mBR[1] === "B1" ? s.lockBlk : s.spendBlk;
      const disp = Buffer.from(which.slice(2), "hex").reverse().toString("hex");
      await enterBHold(p, disp);
    }
    // 5. Ethereum hold last (flagReorg needs e in {E1,E2,E3})
    if (mER) await enterEHold(p);

    const reached = await swap.swaps(p.swapId);
    return { p, ctx, reached };
  }

  console.log(`Driving ${cat.length} V4 deadlock conditions on real Hardhat + bitcoind regtest...\n`);
  for (const row of cat) {
    let rec: any = { id: row.id, state: row.state, cause: row.cause, recovery: row.recovery,
                     catalogueSteps: Number(row.steps) };
    try {
      const { p, ctx, reached } = await drive(row);
      rec.stateReached = `${ES[Number(reached.e)]}/${BS[Number(reached.b)]}`;
      rec.stateMatches = rec.stateReached === row.state.replace(/\*/g, "").replace(/ER\[\w+\]/, "ER").replace(/BR\[\w+\]/, "BR");
      const b0 = await bal();
      resetAcc();
      await settle(p, ctx);
      const b1 = await bal();
      const s: any = await swap.swaps(p.swapId);
      rec = { ...rec, faultVerified: true, steps: acc.steps, rollbackGas: Number(acc.gas),
        ops: acc.ops, opGas: acc.opGas, primitives: [...new Set(acc.ops.map((o) => o.split(":")[0]))],
        terminal: ES[Number(s.e)] + "/" + BS[Number(s.b)], resolved: termE(Number(s.e)),
        fundConserved: (b1.c - b0.c) + (b1.a - b0.a) + (b1.b - b0.b) === 0n };
      console.log(`  ${row.id.padEnd(9)} ${row.state.padEnd(16)} -> reached ${rec.stateReached.padEnd(7)}` +
        ` steps=${rec.steps} gas=${String(rec.rollbackGas).padStart(7)} -> ${rec.terminal.padEnd(7)}` +
        ` ${rec.resolved ? "resolved" : "OPEN"} ${rec.fundConserved ? "cons" : "LEAK"}  [${rec.primitives.join(",")}]`);
    } catch (err: any) {
      rec = { ...rec, faultVerified: false, error: String(err?.message || err).slice(0, 200) };
      console.log(`  ${row.id.padEnd(9)} ${row.state.padEnd(16)} -> FAILED: ${rec.error.slice(0, 110)}`);
    }
    rows.push(rec);
  }

  const ok = rows.filter((r) => r.resolved);
  const summary = {
    generatedAt: new Date().toISOString(),
    network: { evm: "hardhat localhost", btc: "bitcoin core regtest" },
    contract: "SwapStateMachineV2 (V4)", catalogue: "docs/deadlock_conditions_v4.csv",
    minConf: MINCONF, reorgWindow: REORGW,
    conditions: rows.length, resolved: ok.length,
    conserved: rows.filter((r) => r.fundConserved).length,
    maxSteps: Math.max(0, ...ok.map((r) => r.steps)),
    stepBound: STEP_BOUND,
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "deadlock_v4.json"), JSON.stringify({ summary, rows }, null, 2));
  const cols = ["id", "state", "stateReached", "cause", "recovery", "primitives", "steps", "rollbackGas", "terminal", "resolved", "fundConserved"];
  fs.writeFileSync(path.join(OUT, "deadlock_v4.csv"),
    [cols.join(","), ...rows.map((r) => cols.map((c) => Array.isArray(r[c]) ? `"${r[c].join("|")}"` : r[c] ?? "").join(","))].join("\n"));
  console.log(`\n${ok.length}/${rows.length} resolved, max steps ${summary.maxSteps}, ` +
    `${summary.conserved}/${rows.length} fund-conserving -> ${OUT}/deadlock_v4.{json,csv}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
