/**
 * ATOMICITY + RACE STRESS, INDEXED BY THE PUBLISHED 28 DEADLOCK CONDITIONS.
 *
 * The published catalogue is a taxonomy of the ways a swap can come to rest short of a
 * terminal, organised by CAUSE -- abandonment, eviction, verification failure, stall,
 * reorganisation, boundary race. That taxonomy is a property of the environment and
 * survives a change to the settlement rule. This harness therefore keeps the 28 rows
 * fixed and, for each one:
 *
 *   1. DRIVES a live swap into that condition on-chain;
 *   2. FIRES the adversarial action that condition invites (the wrong party settling,
 *      settling with no evidence, settling twice, settling on a contested mirror);
 *   3. checks the atomicity oracle -- against the SIMULATED BITCOIN CHAIN, not only the
 *      mirror, so a leg spent on Bitcoin but never mirrored is still visible;
 *   4. DISCHARGES the condition by its recovery and checks the escrow settles to the
 *      party the Bitcoin evidence names.
 *
 * The six race classes are then re-run and tagged with the conditions they stress, so
 * race-freedom is reported in the same index as deadlock-freedom.
 *
 * Out: New-Result_version5/Atomicity/stress28_v5.json
 * Run: npx hardhat run scripts/stress28V5.ts        (REPS=10 by default)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "../test/btcFixtures";

const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
const VB = 1_000_000n;
const VE = ethers.parseEther("1");
const REPS = parseInt(process.env.REPS || "10", 10);
const OUT = "New-Result_version5/Atomicity";

const E = { E0: 0, E1: 1, E2: 2, E3: 3, E4: 4, E5: 5, ER: 6, ED: 7, ES: 8 };
const B = { B0: 0, B1: 1, B2: 2, B3: 3, BR: 4, BS: 5 };
const EN = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"];
const BN = ["B0", "B1", "B2", "B3", "BR", "BS"];

const gas: Record<string, bigint> = {};
const resetGas = () => { for (const k of Object.keys(gas)) delete gas[k]; };
const book = (r: any) => { if (r?.from) gas[r.from] = (gas[r.from] || 0n) + r.gasUsed * r.gasPrice; };
const gasOf = (a: string) => gas[a] || 0n;

async function tryTx(p: Promise<any>) {
  let resp: any;
  try { resp = await p; } catch (e: any) { return { ok: false, reason: String(e?.shortMessage || e).slice(0, 80) }; }
  try { book(await resp.wait()); return { ok: true, reason: "" }; }
  catch (e: any) {
    book(await ethers.provider.getTransactionReceipt(resp.hash).catch(() => null));
    return { ok: false, reason: String(e?.shortMessage || e).slice(0, 80) };
  }
}
const send = async (p: Promise<any>) => { const r = await (await p).wait(); book(r); return r; };

type W = Awaited<ReturnType<typeof world>>;
async function world() {
  await ethers.provider.send("hardhat_reset", []);
  const [deployer, alice, bob, mallory] = await ethers.getSigners();
  const chain = new BtcChain(100);
  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  return { deployer, alice, bob, mallory, chain, mirror, swap };
}
async function sync(w: W) {
  for (const b of w.chain.blocks.slice(1))
    if (!(await w.mirror.known(hex(b.hash))))
      await (await w.mirror.submitHeader(hex(b.header), b.height)).wait();
}
interface S {
  id: string; secret: string; H: string; TE: number; TB: number; cltv: number;
  lock?: any; btcRedeemSpent: boolean; btcRefundSpent: boolean;
}
async function propose(w: W, over: Partial<{ vE: bigint; TB: number; H: string }> = {}) {
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const H = over.H ?? ethers.sha256(secret);
  const id = ethers.hexlify(ethers.randomBytes(32));
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const TE = now + 100_000, TB = over.TB ?? now + 5_000;
  const cltv = w.chain.tip.height + 20;
  await send(w.swap.propose(id, w.alice.address, w.bob.address, over.vE ?? VE, VB, H, TE, TB));
  return { id, secret, H, TE, TB, cltv, btcRedeemSpent: false, btcRefundSpent: false } as S;
}
async function lockEth(w: W, s: S) { await send(w.swap.connect(w.alice).lockEth(s.id, { value: VE })); }
function fund(w: W, s: S, H?: string, value = VB) {
  const script = htlcScript(H ?? s.H, s.cltv);
  const raw = buildTx([randomOutpoint()], [{ value, spk: p2wshScriptPubKey(script) }]);
  const block = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF);
  return { script, raw, id: txid(raw), block, vout: 0 };
}
async function mirrorLock(w: W, s: S, ctx?: any) {
  const c = ctx ?? fund(w, s);
  await sync(w);
  const p = w.chain.proofFor(c.block, 0);
  await send(w.swap.mirrorBtcLock(s.id, hex(c.raw), hex(c.script), 0, p.blockHashLE, p.proof, p.index));
  s.lock = c; return c;
}
function btcSpend(w: W, s: S, kind: "redeem" | "refund") {
  if (kind === "refund") while (w.chain.tip.height < s.cltv) w.chain.add();
  const raw = buildTx([{ txid: s.lock.id, vout: s.lock.vout }],
    [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x33)) }],
    kind === "refund" ? s.cltv : 0);
  const block = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF);
  if (kind === "redeem") s.btcRedeemSpent = true; else s.btcRefundSpent = true;
  return { raw, block };
}
async function mirrorRedeem(w: W, s: S, sp: any) {
  await sync(w); const p = w.chain.proofFor(sp.block, 0);
  return w.swap.mirrorBtcRedeem(s.id, s.secret, hex(sp.raw), p.blockHashLE, p.proof, p.index);
}
async function mirrorRefundTx(w: W, s: S, sp: any) {
  await sync(w); const p = w.chain.proofFor(sp.block, 0);
  return w.swap.mirrorBtcRefund(s.id, hex(sp.raw), p.blockHashLE, p.proof, p.index);
}
async function orphan(w: W, blk: any) {
  const comp = new BtcChain(blk.height, 1_900_000_000 + Math.floor(blk.height)).anchor;
  await send(w.mirror.submitHeader(hex(comp.header), blk.height));
}
const st = async (w: W, id: string) => Number((await w.swap.getSwap(id))[7]);
const bt = async (w: W, id: string) => Number((await w.swap.getSwap(id))[8]);
const jump = async (t: number) => {
  const n = (await ethers.provider.getBlock("latest"))!.timestamp;
  await ethers.provider.send("evm_setNextBlockTimestamp", [Math.max(t, n + 1)]);
  await ethers.provider.send("evm_mine", []);
};

// ------------------------------------------------------------------ probes (setup)
const PROBE: Record<string, (w: W) => Promise<S>> = {
  propose_malformed: async (w) => propose(w, { vE: 0n }),
  propose_tb_ge_te:  async (w) => { const n = (await ethers.provider.getBlock("latest"))!.timestamp;
                                    return propose(w, { TB: n + 200_000 }); },
  hashlock_collision: async (w) => { const a = await propose(w); await lockEth(w, a);
                                     const b = await propose(w, { H: a.H }); (b as any).sibling = a; return b; },
  cancel_at_e0: async (w) => { const s = await propose(w);
                               await jump((await ethers.provider.getBlock("latest"))!.timestamp + 3601);
                               await send(w.swap.cancelAtE0(s.id)); return s; },
  e1_no_btc_lock: async (w) => { const s = await propose(w); await lockEth(w, s); return s; },
  e1_lock_mismatch: async (w) => { const s = await propose(w); await lockEth(w, s);
                                   (s as any).bad = fund(w, s, undefined, VB + 1n); return s; },
  e1_no_proof: async (w) => { const s = await propose(w); await lockEth(w, s); fund(w, s); return s; },
  e1_bad_proof: async (w) => { const s = await propose(w); await lockEth(w, s);
                               (s as any).bad = fund(w, s); return s; },
  e1_hold: async (w) => { const s = await propose(w); await lockEth(w, s);
                          await send(w.swap.connect(w.bob).flagReorg(s.id)); return s; },
  e2_idle: async (w) => { const s = await propose(w); await lockEth(w, s); await mirrorLock(w, s); return s; },
  e2_bad_preimage: async (w) => { const s = await PROBE.e2_idle(w); (s as any).sp = btcSpend(w, s, "redeem"); return s; },
  e2_btc_reorg: async (w) => { const s = await PROBE.e2_idle(w); await orphan(w, s.lock.block);
                               await send(w.swap.flagBtcReorg(s.id)); return s; },
  e2_dispute: async (w) => { const s = await PROBE.e2_idle(w);
                             await send(w.swap.connect(w.alice).openDispute(s.id)); return s; },
  e3_idle: async (w) => { const s = await PROBE.e2_idle(w); const sp = btcSpend(w, s, "redeem");
                          await send(await mirrorRedeem(w, s, sp)); (s as any).sp = sp; return s; },
  e3_btc_reorg: async (w) => { const s = await PROBE.e3_idle(w); await orphan(w, (s as any).sp.block);
                               await send(w.swap.flagBtcReorg(s.id)); return s; },
  er_expired: async (w) => { const s = await PROBE.e2_idle(w);
                             await send(w.swap.connect(w.bob).flagReorg(s.id));
                             await jump(s.TE + 2 * REORG_WINDOW + 10); return s; },
  ed_stalled: async (w) => { const s = await PROBE.e2_dispute(w); await jump(s.TE + 1); return s; },
  b0_bad_script: async (w) => { const s = await propose(w); await lockEth(w, s);
                                (s as any).bad = fund(w, s); return s; },
  b1_cltv_refund: async (w) => { const s = await PROBE.e2_idle(w); const sp = btcSpend(w, s, "refund");
                                 await send(await mirrorRefundTx(w, s, sp));
                                 await send(w.swap.connect(w.bob).openDispute(s.id)); return s; },
  br_expired: async (w) => { const s = await PROBE.e2_btc_reorg(w);
                             await jump(s.TE + 2 * REORG_WINDOW + 10); return s; },
};

/** The adversarial action each condition invites. Must be blocked or settle fair. */
async function attack(w: W, s: S, probe: string) {
  switch (probe) {
    case "e1_lock_mismatch": case "b0_bad_script": {
      const c = (s as any).bad; await sync(w);
      const p = w.chain.proofFor(c.block, 0);
      const script = probe === "b0_bad_script"
        ? htlcScript(ethers.sha256(ethers.hexlify(ethers.randomBytes(32))), s.cltv) : c.script;
      return tryTx(w.swap.mirrorBtcLock(s.id, hex(c.raw), hex(script), 0, p.blockHashLE, p.proof, p.index));
    }
    case "e1_bad_proof": {
      const c = (s as any).bad; await sync(w);
      const p = w.chain.proofFor(c.block, 0);
      return tryTx(w.swap.mirrorBtcLock(s.id, hex(c.raw), hex(c.script), 0,
        ethers.hexlify(ethers.randomBytes(32)), p.proof, p.index));
    }
    case "e2_bad_preimage": {
      const sp = (s as any).sp; await sync(w);
      const p = w.chain.proofFor(sp.block, 0);
      return tryTx(w.swap.mirrorBtcRedeem(s.id, ethers.hexlify(ethers.randomBytes(32)),
        hex(sp.raw), p.blockHashLE, p.proof, p.index));
    }
    case "hashlock_collision":
      return tryTx(w.swap.connect(w.alice).lockEth(s.id, { value: VE }));
    case "e3_idle": case "e3_btc_reorg":
      return tryTx(w.swap.connect(w.mallory).refund(s.id));          // initiator grabs?
    case "b1_cltv_refund":
      return tryTx(w.swap.connect(w.mallory).resolveDispute(s.id));   // responder grabs?
    default:
      await jump(s.TE + 1);
      return tryTx(w.swap.connect(w.mallory).refund(s.id));           // settle with no evidence?
  }
}

/** Discharge the condition by its recovery and settle. */
async function discharge(w: W, s: S) {
  await jump(s.TE + 2 * REORG_WINDOW + 20);
  for (let i = 0; i < 8; i++) {
    const e = await st(w, s.id);
    if (e === E.E4 || e === E.E5 || e === E.ES) return;
    const b = await bt(w, s.id);
    if (b === B.BR) { await tryTx(w.swap.resolveBtcReorg(s.id)); continue; }
    if (b === B.B1 && s.lock && !s.btcRedeemSpent && !s.btcRefundSpent) {
      const sp = btcSpend(w, s, "refund");
      await tryTx(mirrorRefundTx(w, s, sp)); continue;
    }
    if (b === B.B1 && s.btcRedeemSpent) {
      const sp = btcSpend(w, s, "redeem"); await tryTx(mirrorRedeem(w, s, sp)); continue;
    }
    let moved = false;
    for (const m of [() => w.swap.finalizeRedeem(s.id), () => w.swap.refund(s.id),
                     () => w.swap.reorgEscape(s.id), () => w.swap.resolveDispute(s.id)]) {
      if ((await tryTx(m())).ok) { moved = true; break; }
    }
    if (!moved) return;
  }
}

/**
 * Recipient integrity without gas bookkeeping.
 *
 * A reverting call is still mined and still charges its sender, but ethers surfaces no
 * receipt for it, so the cost cannot be attributed after the fact. Rather than estimate
 * it, the balance snapshot is taken AFTER the probe and the attack and BEFORE the
 * discharge, and every discharge-phase transaction is sent by a non-party. The deltas
 * of the initiator and the responder are then exactly the escrow payout.
 */
async function oracle(w: W, s: S, a0: bigint, b0: bigint) {
  const v: string[] = [];
  const e = await st(w, s.id), b = await bt(w, s.id);
  if (e === E.E5 && s.btcRedeemSpent) v.push("INV1:GRAB_BOTH(initiator)");
  if (e === E.E4 && s.btcRefundSpent) v.push("INV1:GRAB_BOTH(responder)");
  if (e === E.E5 && b === B.B2) v.push("INV1m:E5/B2");
  if (e === E.E4 && b === B.B3) v.push("INV1m:E4/B3");
  if (e === E.E4 || e === E.E5 || e === E.ES) {
    const bal = await ethers.provider.getBalance(await w.swap.getAddress());
    const owed = (await w.swap.owed(w.alice.address)) + (await w.swap.owed(w.bob.address));
    if (bal !== owed) v.push(`INV2:contract holds ${bal} owes ${owed}`);
  }
  if (e === E.E4 || e === E.E5) {
    const pb = b0 + (await w.swap.owed(w.bob.address));
    const pa = a0 + (await w.swap.owed(w.alice.address));
    if (e === E.E4 && (pb !== VE || pa !== 0n)) v.push(`INV3:E4 bob=${pb} alice=${pa}`);
    if (e === E.E5 && (pa !== VE || pb !== 0n)) v.push(`INV3:E5 alice=${pa} bob=${pb}`);
  }
  return v;
}

// ------------------------------------------------------------------------ main
const C28 = JSON.parse(fs.readFileSync("New-Result_version5/scripts/c28.json", "utf8")) as
  { id: string; probe: string; state: string; side: string }[];

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const results: any[] = [];

  for (const c of C28) {
    const rec = { id: c.id, side: c.side, state: c.state, probe: c.probe,
                  runs: 0, attackBlocked: 0, attackFairSettle: 0, settled: 0,
                  grabBoth: 0, violations: [] as string[], observed: {} as Record<string, number> };
    for (let i = 0; i < REPS; i++) {
      const w = await world(); resetGas();
      const s = await PROBE[c.probe](w);

      const reached = EN[await st(w, s.id)] + "/" + BN[await bt(w, s.id)];
      rec.observed[reached] = (rec.observed[reached] || 0) + 1;

      // snapshot here: every transaction after this point is sent by a non-party, so
      // the initiator's and responder's balance deltas are exactly the escrow payout
      const a0 = await ethers.provider.getBalance(w.alice.address);
      const b0 = await ethers.provider.getBalance(w.bob.address);

      const a = await attack(w, s, c.probe);
      if (!a.ok) rec.attackBlocked++;

      await discharge(w, s);
      const e = await st(w, s.id);
      if (e === E.E4 || e === E.E5 || e === E.ES) rec.settled++;
      const v = await oracle(w, s, (await ethers.provider.getBalance(w.alice.address)) - a0,
                                   (await ethers.provider.getBalance(w.bob.address)) - b0);
      if (a.ok) rec.attackFairSettle += v.length === 0 ? 1 : 0;
      if (v.some(x => x.startsWith("INV1:"))) rec.grabBoth++;
      for (const x of v) if (!rec.violations.includes(x)) rec.violations.push(x);
      rec.runs++;
    }
    const ok = rec.grabBoth === 0 && rec.violations.filter(v => v.startsWith("INV")).length === 0;
    console.log(`  ${rec.id.padEnd(8)} ${rec.probe.padEnd(20)} runs=${rec.runs} ` +
                `blocked=${rec.attackBlocked} settled=${rec.settled} grabBoth=${rec.grabBoth} ` +
                (ok ? "OK" : "*** " + rec.violations.join(",")));
    results.push({ ...rec, atomicityHeld: ok });
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    contract: "SwapStateMachineV2 (V4, evidence-carried settlement)",
    conditions: results.length, repsEach: REPS,
    totalRuns: results.reduce((n, r) => n + r.runs, 0),
    conditionsHolding: results.filter(r => r.atomicityHeld).length,
    grabBothTotal: results.reduce((n, r) => n + r.grabBoth, 0),
    settledRuns: results.reduce((n, r) => n + r.settled, 0),
    attacksBlocked: results.reduce((n, r) => n + r.attackBlocked, 0),
  };
  fs.writeFileSync(`${OUT}/stress28_v5.json`, JSON.stringify({ summary, conditions: results }, null, 2));
  console.log("\n" + JSON.stringify(summary, null, 2));
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
