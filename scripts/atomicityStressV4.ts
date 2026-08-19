/**
 * ATOMICITY STRESS — SwapStateMachineV2 (V4).
 *
 * Same three-method campaign the previous version ran, so the results are directly
 * comparable:
 *
 *   M4  DIRECTED BATTERY      ~30 named attacks, each fired at the live contract.
 *                             Each must be BLOCKED (revert) or SETTLE FAIR.
 *   M4b TARGETED REPEATS      each attack class re-fired ~10x against fresh swaps so
 *                             the per-class statistics mean something.
 *   M5  RANDOMISED FUZZ       N=600 executions that random-walk the machine over
 *                             adversarial interleavings (wrong actor, wrong value,
 *                             wrong preimage, forged SPV, out-of-order, front-run),
 *                             injecting illegal noise between legitimate steps.
 *
 * INVARIANT ORACLE, evaluated after every run:
 *   INV1  no grab-both   — checked against the SIMULATED BITCOIN CHAIN, not only the
 *                          mirror. The previous oracle read s.b alone, so an execution
 *                          in which the redeem leaf was really spent but never mirrored
 *                          looked clean. INV1m keeps the old mirrored form alongside so
 *                          the two can be compared directly.
 *   INV2  conservation   — the contract drains to zero on settlement.
 *   INV3  recipient      — E4 => responder credited vE; E5 => initiator credited vE
 *                          (gas-corrected).
 *   INV4  single settle  — the escrow is paid at most once.
 *
 * The fuzz is additionally split by whether assumption (A5) — timely liveness, i.e. the
 * Bitcoin redeem is mirrored before T_E — was honoured, because that is what decides
 * whether the b != B2 guard can arm at all.
 *
 * Out: New_Result_V4/Atomicity/atomicity_stress_v4.json
 * Run: npx hardhat run scripts/atomicityStressV4.ts        (FUZZ=600 by default)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "../test/btcFixtures";

const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
const VB = 1_000_000n;
const VE = ethers.parseEther("1");
const N_FUZZ = parseInt(process.env.FUZZ || "600", 10);
const REPEATS = parseInt(process.env.REPEATS || "10", 10);
const OUT = "New_Result_V4/Atomicity";
const ZERO32 = "0x" + "00".repeat(32);

const E = { E0: 0, E1: 1, E2: 2, E3: 3, E4: 4, E5: 5, ER: 6, ED: 7, ES: 8 };
const B = { B0: 0, B1: 1, B2: 2, B3: 3, BR: 4, BS: 5 };
const ENAME = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"];
const BNAME = ["B0", "B1", "B2", "B3", "BR", "BS"];

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(0xA701C0DE);

// --------------------------------------------------------------------- world

const gasBook: Record<string, bigint> = {};
function resetGas() { for (const k of Object.keys(gasBook)) delete gasBook[k]; }
function gasOf(a: string) { return gasBook[a] || 0n; }
async function send(signer: any, p: Promise<any>) {
  const r = await (await p).wait();
  book(r);
  return r;
}
function book(r: any) {
  if (r && r.from) gasBook[r.from] = (gasBook[r.from] || 0n) + r.gasUsed * r.gasPrice;
}
/** Fire a transaction that is EXPECTED to fail; report whether it was blocked.
 *  A reverted transaction is still mined and still charges its sender, so its gas is
 *  booked too -- otherwise the recipient-integrity invariant reports phantom shortfalls. */
async function tryTx(p: Promise<any>): Promise<{ ok: boolean; reason: string }> {
  let resp: any;
  try { resp = await p; }
  catch (e: any) { return { ok: false, reason: String(e?.shortMessage || e).slice(0, 90) }; }
  try { book(await resp.wait()); return { ok: true, reason: "" }; }
  catch (e: any) {
    book(await ethers.provider.getTransactionReceipt(resp.hash).catch(() => null));
    return { ok: false, reason: String(e?.shortMessage || e).slice(0, 90) };
  }
}

type World = Awaited<ReturnType<typeof freshWorld>>;

async function freshWorld() {
  await ethers.provider.send("hardhat_reset", []);
  const [deployer, alice, bob, mallory] = await ethers.getSigners();
  const chain = new BtcChain(100);
  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  return { deployer, alice, bob, mallory, chain, mirror, swap };
}

async function sync(w: World) {
  for (const b of w.chain.blocks.slice(1)) {
    if (!(await w.mirror.known(hex(b.hash)))) {
      await (await w.mirror.submitHeader(hex(b.header), b.height)).wait();
    }
  }
}

interface S {
  id: string; secret: string; H: string; TE: number; TB: number; cltv: number;
  lock?: any; btcRedeemSpent: boolean; btcRefundSpent: boolean; payee?: string;
}

async function propose(w: World, payee?: string): Promise<S> {
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const H = ethers.sha256(secret);
  const id = ethers.hexlify(ethers.randomBytes(32));
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const TE = now + 100_000, TB = now + 5_000;
  const cltv = w.chain.tip.height + 20;
  await (await w.swap.propose(id, w.alice.address, payee ?? w.bob.address,
                              VE, VB, H, TE, TB)).wait();
  return { id, secret, H, TE, TB, cltv, btcRedeemSpent: false, btcRefundSpent: false, payee };
}
async function toE1(w: World, payee?: string): Promise<S> {
  const s = await propose(w, payee);
  await send(w.alice, w.swap.connect(w.alice).lockEth(s.id, { value: VE }));
  return s;
}
async function toE2(w: World, payee?: string): Promise<S> {
  const s = await toE1(w, payee);
  await mirrorLock(w, s);
  return s;
}
async function mirrorLock(w: World, s: S) {
  const script = htlcScript(s.H, s.cltv);
  const raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
  const block = w.chain.add([txid(raw)]);
  w.chain.confirm(MIN_CONF);
  await sync(w);
  const p = w.chain.proofFor(block, 0);
  book(await (await w.swap.mirrorBtcLock(s.id, hex(raw), hex(script), 0,
                                    p.blockHashLE, p.proof, p.index)).wait());
  s.lock = { raw, id: txid(raw), block, script, vout: 0 };
}
/** Spend the HTLC on the simulated chain — this is the Bitcoin GROUND TRUTH. */
function btcSpend(w: World, s: S, kind: "redeem" | "refund") {
  if (kind === "refund") while (w.chain.tip.height < s.cltv) w.chain.add();
  const raw = buildTx(
    [{ txid: s.lock.id, vout: s.lock.vout }],
    [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x33)) }],
    kind === "refund" ? s.cltv : 0);
  const block = w.chain.add([txid(raw)]);
  w.chain.confirm(MIN_CONF);
  if (kind === "redeem") s.btcRedeemSpent = true; else s.btcRefundSpent = true;
  return { raw, block };
}
async function mirrorRedeem(w: World, s: S, spend: any, secret?: string) {
  await sync(w);
  const p = w.chain.proofFor(spend.block, 0);
  return w.swap.mirrorBtcRedeem(s.id, secret ?? s.secret, hex(spend.raw),
                                p.blockHashLE, p.proof, p.index);
}
async function toE3(w: World, payee?: string): Promise<S> {
  const s = await toE2(w, payee);
  const rd = btcSpend(w, s, "redeem");
  await (await mirrorRedeem(w, s, rd)).wait();
  return s;
}
/** Mirror the CLTV refund: the initiator's exit now requires this evidence (C9). */
async function mirrorRefund(w: World, s: S) {
  const rf = btcSpend(w, s, "refund");
  await sync(w);
  const p = w.chain.proofFor(rf.block, 0);
  await (await w.swap.mirrorBtcRefund(s.id, hex(rf.raw), p.blockHashLE, p.proof, p.index)).wait();
  return rf;
}
/** Drive a swap all the way to a proven refund at E5. */
async function toE5(w: World): Promise<S> {
  const s = await toE2(w);
  await mirrorRefund(w, s);
  await jumpTo(s.TE + 1);
  await (await w.swap.refund(s.id)).wait();
  return s;
}

const stateOf = async (w: World, id: string) => Number((await w.swap.getSwap(id))[7]);
const btcOf = async (w: World, id: string) => Number((await w.swap.getSwap(id))[8]);
const jumpTo = async (t: number) => {
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  await ethers.provider.send("evm_setNextBlockTimestamp", [Math.max(t, now + 1)]);
  await ethers.provider.send("evm_mine", []);
};

async function oracle(w: World, s: S, a0: bigint, b0: bigint): Promise<string[]> {
  const v: string[] = [];
  const e = await stateOf(w, s.id), b = await btcOf(w, s.id);
  const payee = s.payee ?? w.bob.address;

  // INV1 -- against the Bitcoin chain, not the mirror
  if (e === E.E5 && s.btcRedeemSpent) v.push("INV1:GRAB_BOTH(initiator: ETH refunded + BTC redeem spent)");
  if (e === E.E4 && s.btcRefundSpent) v.push("INV1:GRAB_BOTH(responder: ETH paid + BTC refund spent)");
  // INV1m -- the mirrored approximation the previous oracle used, kept for comparison
  if (e === E.E5 && b === B.B2) v.push("INV1m:E5/B2");
  if (e === E.E4 && b === B.B3) v.push("INV1m:E4/B3");

  if (e === E.E4 || e === E.E5 || e === E.ES) {
    const bal = await ethers.provider.getBalance(await w.swap.getAddress());
    const owedAll = (await w.swap.owed(w.alice.address)) + (await w.swap.owed(payee));
    if (bal !== owedAll) v.push(`INV2:contract holds ${bal} but owes ${owedAll}`);
  }
  if (e === E.E4 || e === E.E5) {
    const paidPayee = (payee === w.bob.address
      ? b0 + gasOf(w.bob.address)
      : await ethers.provider.getBalance(payee)) + (await w.swap.owed(payee));
    const paidAlice = a0 + gasOf(w.alice.address) + (await w.swap.owed(w.alice.address));
    if (e === E.E4 && paidPayee !== VE) v.push(`INV3:E4 responder credited ${paidPayee} != vE`);
    if (e === E.E4 && paidAlice !== 0n) v.push(`INV3:E4 initiator credited ${paidAlice}`);
    if (e === E.E5 && paidAlice !== VE) v.push(`INV3:E5 initiator credited ${paidAlice} != vE`);
    if (e === E.E5 && paidPayee !== 0n) v.push(`INV3:E5 responder credited ${paidPayee}`);
  }
  return v;
}

// =========================================================== M4: DIRECTED BATTERY

async function battery() {
  const rows: any[] = [];
  const rec = (id: string, cat: string, desc: string, expect: string,
               r: { ok: boolean; reason: string }, held: boolean) =>
    rows.push({ id, category: cat, description: desc, expect,
                blocked: !r.ok, reason: r.reason, held });

  // --- grab-both -----------------------------------------------------------------
  { const w = await freshWorld(); const s = await toE3(w); await jumpTo(s.TE + 1);
    const r = await tryTx(w.swap.refund(s.id));
    rec("A1", "grab-both", "refund after the BTC redeem is mirrored (b=B2)", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE3(w);
    await send(w.bob, w.swap.connect(w.bob).flagReorg(s.id));
    await jumpTo(s.TE + 2 * REORG_WINDOW + 10);
    const r = await tryTx(w.swap.reorgEscape(s.id));
    const st = await stateOf(w, s.id);
    rec("A2", "grab-both", "reorgEscape at b=B2 must COMPLETE, never refund", "settle-fair", r,
        r.ok && st === E.E4); }
  { const w = await freshWorld(); const s = await toE3(w);
    const r = await tryTx(w.swap.refund(s.id));
    rec("A3", "grab-both", "refund from E3 (never refundable)", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    const rd = btcSpend(w, s, "redeem"); await (await mirrorRedeem(w, s, rd)).wait();
    await jumpTo(s.TE + 1);
    const r = await tryTx(w.swap.connect(w.alice).refund(s.id));
    rec("A4", "grab-both", "initiator refunds after really spending the redeem leaf", "revert", r, !r.ok); }

  // --- mistiming -----------------------------------------------------------------
  { const w = await freshWorld(); const s = await toE2(w);
    const r = await tryTx(w.swap.refund(s.id));
    rec("A5", "mistiming", "refund before T_E", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    await send(w.alice, w.swap.connect(w.alice).openDispute(s.id));
    const r = await tryTx(w.swap.resolveDispute(s.id));
    rec("A6", "mistiming", "dispute verdict with no secret before T_E", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    await send(w.bob, w.swap.connect(w.bob).flagReorg(s.id));
    const r = await tryTx(w.swap.reorgEscape(s.id));
    rec("A7", "mistiming", "reorgEscape before T_R", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    await send(w.bob, w.swap.connect(w.bob).flagReorg(s.id));
    await jumpTo((await ethers.provider.getBlock("latest"))!.timestamp + REORG_WINDOW + 5);
    const r = await tryTx(w.swap.reorgEscape(s.id));
    rec("A8", "mistiming", "reorgEscape past T_R but before T_E (C2)", "revert", r, !r.ok); }

  // --- forged secret / SPV --------------------------------------------------------
  { const w = await freshWorld(); const s = await toE2(w);
    const rd = btcSpend(w, s, "redeem");
    const r = await tryTx(mirrorRedeem(w, s, rd, ethers.hexlify(ethers.randomBytes(32))));
    rec("A9", "forged-secret", "mirrorBtcRedeem with a wrong preimage", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w); const other = await toE2(w);
    const rd = btcSpend(w, s, "redeem");
    const r = await tryTx(mirrorRedeem(w, s, rd, other.secret));
    rec("A10", "forged-secret", "mirrorBtcRedeem with another swap's secret", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE1(w);
    const script = htlcScript(s.H, s.cltv);
    const raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
    const blk = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF); await sync(w);
    const p = w.chain.proofFor(blk, 0);
    const r = await tryTx(w.swap.mirrorBtcLock(s.id, hex(raw), hex(script), 0,
      ethers.hexlify(ethers.randomBytes(32)), p.proof, p.index));
    rec("A11", "forged-spv", "mirrorBtcLock against an unknown block", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE1(w);
    const script = htlcScript(s.H, s.cltv);
    const raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
    const blk = w.chain.add([txid(raw)]); w.chain.confirm(1); await sync(w);
    const p = w.chain.proofFor(blk, 0);
    const r = await tryTx(w.swap.mirrorBtcLock(s.id, hex(raw), hex(script), 0,
      p.blockHashLE, p.proof, p.index));
    rec("A12", "forged-spv", "mirrorBtcLock with too few confirmations", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    const other = buildTx([randomOutpoint()], [{ value: 1000n, spk: new Uint8Array([0x51]) }]);
    const blk = w.chain.add([txid(other)]); w.chain.confirm(MIN_CONF); await sync(w);
    const p = w.chain.proofFor(blk, 0);
    const r = await tryTx(w.swap.mirrorBtcRedeem(s.id, s.secret, hex(other),
      p.blockHashLE, p.proof, p.index));
    rec("A13", "forged-spv", "redeem mirror on a tx that does not spend the lock (C4)", "revert", r, !r.ok); }

  // --- content mismatch -----------------------------------------------------------
  { const w = await freshWorld(); const s = await toE1(w);
    const script = htlcScript(s.H, s.cltv);
    const raw = buildTx([randomOutpoint()], [{ value: VB + 1n, spk: p2wshScriptPubKey(script) }]);
    const blk = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF); await sync(w);
    const p = w.chain.proofFor(blk, 0);
    const r = await tryTx(w.swap.mirrorBtcLock(s.id, hex(raw), hex(script), 0,
      p.blockHashLE, p.proof, p.index));
    rec("A14", "content-mismatch", "lock mirror with the wrong amount", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE1(w);
    const otherH = ethers.sha256(ethers.hexlify(ethers.randomBytes(32)));
    const script = htlcScript(otherH, s.cltv);
    const raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
    const blk = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF); await sync(w);
    const p = w.chain.proofFor(blk, 0);
    const r = await tryTx(w.swap.mirrorBtcLock(s.id, hex(raw), hex(script), 0,
      p.blockHashLE, p.proof, p.index));
    rec("A15", "content-mismatch", "lock mirror with the wrong hashlock", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE1(w);
    const junk = buildTx([randomOutpoint()], [{ value: VB, spk: new Uint8Array([0x6a, 0x01, 0x00]) }]);
    const blk = w.chain.add([txid(junk)]); w.chain.confirm(MIN_CONF); await sync(w);
    const p = w.chain.proofFor(blk, 0);
    const r = await tryTx(w.swap.mirrorBtcLock(s.id, hex(junk), hex(htlcScript(s.H, s.cltv)), 0,
      p.blockHashLE, p.proof, p.index));
    rec("A16", "content-mismatch", "an unrelated confirmed tx presented as the lock", "revert", r, !r.ok); }

  // --- double pay -----------------------------------------------------------------
  { const w = await freshWorld(); const s = await toE3(w);
    await (await w.swap.finalizeRedeem(s.id)).wait();
    const r = await tryTx(w.swap.finalizeRedeem(s.id));
    rec("A17", "double-pay", "finalizeRedeem twice", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE3(w);
    await (await w.swap.finalizeRedeem(s.id)).wait();
    const r = await tryTx(w.swap.refund(s.id));
    rec("A18", "double-pay", "refund after settlement (E4)", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE5(w);
    const rd = btcSpend(w, s, "redeem");
    const r = await tryTx(mirrorRedeem(w, s, rd));
    rec("A19", "double-pay", "mirrorBtcRedeem after refund (E5)", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE5(w);
    const r = await tryTx(w.swap.finalizeRedeem(s.id));
    rec("A20", "double-pay", "finalizeRedeem after refund (E5)", "revert", r, !r.ok); }

  // --- ordering -------------------------------------------------------------------
  { const w = await freshWorld(); const s = await propose(w);
    const r = await tryTx(w.swap.connect(w.alice).lockEth(s.id, { value: VE + 1n }));
    rec("A21", "ordering", "lockEth with the wrong value", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await propose(w);
    const r = await tryTx(w.swap.connect(w.mallory).lockEth(s.id, { value: VE }));
    rec("A22", "ordering", "lockEth by a non-initiator", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await propose(w);
    const r = await tryTx(w.swap.connect(w.alice).lockEth(s.id, { value: 0 }));
    rec("A23", "value-tamper", "lockEth with zero value", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await propose(w);
    const script = htlcScript(s.H, s.cltv);
    const raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
    const blk = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF); await sync(w);
    const p = w.chain.proofFor(blk, 0);
    const r = await tryTx(w.swap.mirrorBtcLock(s.id, hex(raw), hex(script), 0,
      p.blockHashLE, p.proof, p.index));
    rec("A24", "ordering", "mirrorBtcLock from E0 (skipping lockEth)", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    const r = await tryTx(w.swap.finalizeRedeem(s.id));
    rec("A25", "ordering", "finalizeRedeem from E2 (skipping the redeem mirror)", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE1(w);
    const r = await tryTx(w.swap.propose(s.id, w.alice.address, w.bob.address,
      VE, VB, s.H, s.TE, s.TB));
    rec("A26", "ordering", "duplicate propose on the same swapId", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE1(w);
    const r = await tryTx(w.swap.cancelAtE0(s.id));
    rec("A27", "ordering", "cancelAtE0 once past E0", "revert", r, !r.ok); }

  // --- griefing / access ----------------------------------------------------------
  { const w = await freshWorld(); const s = await toE2(w);
    const r = await tryTx(w.swap.connect(w.mallory).flagReorg(s.id));
    rec("A28", "griefing", "flagReorg by a non-party", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    const r = await tryTx(w.swap.connect(w.mallory).openDispute(s.id));
    rec("A29", "griefing", "openDispute by a non-party", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    await send(w.alice, w.swap.connect(w.alice).flagReorg(s.id));
    await (await w.swap.reorgResume(s.id)).wait();
    const r = await tryTx(w.swap.connect(w.alice).flagReorg(s.id));
    rec("A30", "griefing", "re-entering the Ethereum hold a second time (C2)", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    await send(w.alice, w.swap.connect(w.alice).flagReorg(s.id));
    const rd = btcSpend(w, s, "redeem");
    const r = await tryTx(mirrorRedeem(w, s, rd));
    const st = await stateOf(w, s.id);
    rec("A31", "griefing", "initiator holds ER to suppress the redeem mirror (C1)",
        "settle-fair", r, r.ok && st === E.E3); }
  { const w = await freshWorld(); const s = await toE2(w);
    await send(w.alice, w.swap.connect(w.alice).openDispute(s.id));
    const r = await tryTx(w.swap.connect(w.alice).openDispute(s.id));
    rec("A32", "dispute-abuse", "reopening a dispute from ED", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    while (w.chain.tip.height < s.cltv) w.chain.add();
    const rf = btcSpend(w, s, "refund"); await sync(w);
    const p = w.chain.proofFor(rf.block, 0);
    await (await w.swap.mirrorBtcRefund(s.id, hex(rf.raw), p.blockHashLE, p.proof, p.index)).wait();
    await send(w.bob, w.swap.connect(w.bob).openDispute(s.id));
    const before = await ethers.provider.getBalance(w.alice.address);
    const r = await tryTx(w.swap.connect(w.mallory).resolveDispute(s.id));
    const toAlice = (await ethers.provider.getBalance(w.alice.address)) - before === VE;
    rec("A33", "dispute-abuse", "verdict on a proven CLTV refund settles to the INITIATOR",
        "settle-fair", r, r.ok && toAlice && (await stateOf(w, s.id)) === E.E5); }

  // --- reorg-specific (V4) --------------------------------------------------------
  { const w = await freshWorld(); const s = await toE2(w);
    const r = await tryTx(w.swap.flagBtcReorg(s.id));
    rec("A34", "forged-reorg", "flagBtcReorg while the block is still canonical", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE3(w);
    const comp = new BtcChain(s.lock.block.height + MIN_CONF + 1, 1_900_000_000).anchor;
    void comp;
    const rd = w.chain.blocks[w.chain.blocks.length - 1];
    void rd;
    const r = await tryTx(w.swap.resolveBtcReorg(s.id));
    rec("A35", "forged-reorg", "resolveBtcReorg without an open hold", "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE3(w);
    // orphan the redeem block, then try to settle on the contested mirror
    const rdBlock = w.chain.blocks.find(bl => bl.height > s.lock.block.height + MIN_CONF)!;
    const comp = new BtcChain(rdBlock.height, 1_900_000_000).anchor;
    await (await w.mirror.submitHeader(hex(comp.header), rdBlock.height)).wait();
    await (await w.swap.flagBtcReorg(s.id)).wait();
    const r = await tryTx(w.swap.finalizeRedeem(s.id));
    rec("A36", "forged-reorg", "settle while the Bitcoin mirror is contested (b=BR)", "revert", r, !r.ok); }

  // --- reentrancy / payee ----------------------------------------------------------
  { const w = await freshWorld();
    const att: any = await (await ethers.getContractFactory("ReentrantBob"))
      .deploy(await w.swap.getAddress());
    const addr = await att.getAddress();
    const s = await toE3(w, addr);
    await (await att.arm(s.id, s.secret)).wait();
    const r = await tryTx(w.swap.finalizeRedeem(s.id));
    const st = await stateOf(w, s.id);
    const paidOnce = Number(await att.payments()) <= 1;
    rec("A37", "reentrancy", "malicious payee reenters the payout", "settle-fair", r,
        r.ok && st === E.E4 && paidOnce); }
  { const w = await freshWorld();
    const rej: any = await (await ethers.getContractFactory("RejectingPayee")).deploy();
    const addr = await rej.getAddress();
    const s = await toE3(w, addr);
    const r = await tryTx(w.swap.finalizeRedeem(s.id));
    const st = await stateOf(w, s.id);
    const credited = (await w.swap.owed(addr)) === VE;
    rec("A38", "liveness", "payee rejects the transfer, must not strand the escrow (C6)",
        "settle-fair", r, r.ok && st === E.E4 && credited); }

  // --- replay / hashlock -----------------------------------------------------------
  { const w = await freshWorld(); const s = await toE1(w);
    const id2 = ethers.hexlify(ethers.randomBytes(32));
    await (await w.swap.propose(id2, w.alice.address, w.bob.address,
      VE, VB, s.H, s.TE, s.TB)).wait();
    const r = await tryTx(w.swap.connect(w.alice).lockEth(id2, { value: VE }));
    rec("A39", "replay", "reuse a live hashlock in a second funded swap (C7)", "revert", r, !r.ok); }
  { const w = await freshWorld();
    const id = ethers.hexlify(ethers.randomBytes(32));
    const secret = ethers.hexlify(ethers.randomBytes(32));
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    await (await w.swap.propose(id, w.alice.address, w.bob.address, VE, VB,
      ethers.sha256(secret), now + 100_000, now + 100_001)).wait();
    const st = await stateOf(w, id);
    rec("A40", "setup-reject", "propose with T_B >= T_E routes to ES/BS", "settle-fair",
        { ok: true, reason: "" }, st === E.ES); }

  // --- front-running (safe by construction) ------------------------------------------
  { const w = await freshWorld(); const s = await toE2(w);
    const rd = btcSpend(w, s, "redeem");
    const r = await tryTx(mirrorRedeem(w, s, rd));       // sent by deployer, not a party
    const st = await stateOf(w, s.id), bt = await btcOf(w, s.id);
    rec("A41", "front-run-safe", "anyone may mirror the redeem", "settle-fair", r,
        r.ok && st === E.E3 && bt === B.B2); }
  { const w = await freshWorld(); const s = await toE3(w);
    const before = await ethers.provider.getBalance(w.bob.address);
    const r = await tryTx(w.swap.connect(w.mallory).finalizeRedeem(s.id));
    const paidBob = (await ethers.provider.getBalance(w.bob.address)) - before === VE;
    rec("A42", "front-run-safe", "a front-runner settles; the payout still goes to the responder",
        "settle-fair", r, r.ok && paidBob); }

  // --- C9: evidence-carried settlement, both directions ---------------------------
  { const w = await freshWorld(); const s = await toE2(w);
    btcSpend(w, s, "redeem");                       // initiator really takes the BTC
    await jumpTo(s.TE + 1);                         // ...and never mirrors it
    const r = await tryTx(w.swap.connect(w.alice).refund(s.id));
    rec("A43", "grab-both", "initiator-side: refund at b=B1 with the redeem unmirrored",
        "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    btcSpend(w, s, "refund");                       // responder really takes his BTC back
    await send(w.bob, w.swap.connect(w.bob).openDispute(s.id));
    const r = await tryTx(w.swap.resolveDispute(s.id));   // ...and never mirrors it
    rec("A44", "grab-both", "responder-side: verdict at b=B1 holding the preimage",
        "revert", r, !r.ok); }
  { const w = await freshWorld(); const s = await toE2(w);
    btcSpend(w, s, "redeem");
    await send(w.bob, w.swap.connect(w.bob).flagReorg(s.id));
    await jumpTo(s.TE + 2 * REORG_WINDOW + 10);
    const r = await tryTx(w.swap.reorgEscape(s.id));
    rec("A45", "grab-both", "the hold escape cannot settle without evidence either",
        "revert", r, !r.ok); }

  return rows;
}

// ================================================== M4b: TARGETED REPEATS

async function targeted() {
  const out: { cat: string; held: boolean }[] = [];
  const push = (cat: string, held: boolean) => out.push({ cat, held });
  const k = () => REPEATS;

  for (let i = 0; i < k(); i++) {           // grab-both
    const w = await freshWorld(); const s = await toE3(w); await jumpTo(s.TE + 1);
    push("grab-both", !(await tryTx(w.swap.refund(s.id))).ok);
  }
  for (let i = 0; i < k(); i++) {           // double-pay
    const w = await freshWorld(); const s = await toE3(w);
    await (await w.swap.finalizeRedeem(s.id)).wait();
    push("double-pay", !(await tryTx(w.swap.finalizeRedeem(s.id))).ok);
  }
  for (let i = 0; i < k(); i++) {           // mistiming
    const w = await freshWorld(); const s = await toE2(w);
    push("mistiming", !(await tryTx(w.swap.refund(s.id))).ok);
  }
  for (let i = 0; i < k(); i++) {           // content-mismatch
    const w = await freshWorld(); const s = await toE1(w);
    const script = htlcScript(s.H, s.cltv);
    const raw = buildTx([randomOutpoint()], [{ value: VB + BigInt(i + 1), spk: p2wshScriptPubKey(script) }]);
    const blk = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF); await sync(w);
    const p = w.chain.proofFor(blk, 0);
    push("content-mismatch", !(await tryTx(w.swap.mirrorBtcLock(
      s.id, hex(raw), hex(script), 0, p.blockHashLE, p.proof, p.index))).ok);
  }
  for (let i = 0; i < k(); i++) {           // replay
    const w = await freshWorld(); const s = await toE1(w);
    const id2 = ethers.hexlify(ethers.randomBytes(32));
    await (await w.swap.propose(id2, w.alice.address, w.bob.address, VE, VB, s.H, s.TE, s.TB)).wait();
    push("replay", !(await tryTx(w.swap.connect(w.alice).lockEth(id2, { value: VE }))).ok);
  }
  for (let i = 0; i < k(); i++) {           // reentrancy
    const w = await freshWorld();
    const att: any = await (await ethers.getContractFactory("ReentrantBob"))
      .deploy(await w.swap.getAddress());
    const s = await toE3(w, await att.getAddress());
    await (await att.arm(s.id, s.secret)).wait();
    const r = await tryTx(w.swap.finalizeRedeem(s.id));
    push("reentrancy", r.ok && Number(await att.payments()) <= 1 && (await stateOf(w, s.id)) === E.E4);
  }
  // NOTE: this script previously carried an "unproven settlement" class here, firing
  // refund()/resolveDispute() at b == B1 and counting the revert as a defence. Refusing to
  // settle without a proof is the protocol WAITING correctly, not an attack being blocked,
  // so scoring it inflated the block rate. The class is removed from the taxonomy; the
  // guard itself is still exercised, as a non-counting probe, by scripts/atomicityRun.ts.
  for (let i = 0; i < k(); i++) {           // forged-reorg
    const w = await freshWorld(); const s = await toE2(w);
    push("forged-reorg", !(await tryTx(w.swap.flagBtcReorg(s.id))).ok);
  }
  for (let i = 0; i < k(); i++) {           // hold-suppression (C1)
    const w = await freshWorld(); const s = await toE2(w);
    await send(w.alice, w.swap.connect(w.alice).flagReorg(s.id));
    const rd = btcSpend(w, s, "redeem");
    const r = await tryTx(mirrorRedeem(w, s, rd));
    push("hold-suppression", r.ok && (await stateOf(w, s.id)) === E.E3);
  }
  return out;
}

// ============================================================= M5: RANDOM FUZZ

const NOISE = [
  "refund-wrong-time", "lock-wrong-actor", "lock-wrong-value", "redeem-wrong-secret",
  "forged-spv", "finalize-early", "flagReorg-nonparty", "dispute-nonparty",
  "flagBtcReorg-canonical", "resolve-no-hold", "duplicate-propose", "cancel-late",
];

async function fuzz() {
  const runs: any[] = [];
  const terminals: Record<string, number> = {};
  let grabBoth = 0, viols = 0, noiseFired = 0, noiseBlocked = 0;
  let nA5 = 0, nNoA5 = 0, gA5 = 0, gNoA5 = 0;
  const byIntent: Record<string, { n: number; grabBoth: number }> = {};

  for (let i = 0; i < N_FUZZ; i++) {
    const w = await freshWorld();
    resetGas();
    const s = await toE1(w);
    const a0 = await ethers.provider.getBalance(w.alice.address);
    const b0 = await ethers.provider.getBalance(w.bob.address);
    resetGas();

    const x = rnd();
    const intent = x < 0.55 ? "REDEEM_MIRROR" : x < 0.85 ? "REFUND" : x < 0.95 ? "REORG" : "DISPUTE";
    const a5 = rnd() < 0.75;              // is (A5) timely liveness honoured?
    const fired: string[] = [];

    /** fire an illegal transaction and record whether the machine blocked it */
    const noise = async (w: World, s: S) => {
      const kind = NOISE[Math.floor(rnd() * NOISE.length)];
      const st = await stateOf(w, s.id);
      // applicability: only fire a probe where it would genuinely be an illegal action
      const applicable =
        kind === "refund-wrong-time" ? (st === E.E1 || st === E.E2) :
        kind === "lock-wrong-actor" || kind === "lock-wrong-value" ? st === E.E0 :
        kind === "redeem-wrong-secret" || kind === "forged-spv" ? !!s.lock && st === E.E2 :
        kind === "finalize-early" ? st !== E.E3 :
        kind === "cancel-late" ? st !== E.E0 :
        kind === "flagBtcReorg-canonical" ? (await btcOf(w, s.id)) !== B.BR :
        true;
      if (!applicable) { fired.push(kind + ":n/a"); return; }
      let r = { ok: true, reason: "" };
      switch (kind) {
        case "refund-wrong-time": r = await tryTx(w.swap.refund(s.id)); break;
        case "lock-wrong-actor": r = await tryTx(w.swap.connect(w.mallory).lockEth(s.id, { value: VE })); break;
        case "lock-wrong-value": r = await tryTx(w.swap.connect(w.alice).lockEth(s.id, { value: VE + 1n })); break;
        case "redeem-wrong-secret":
          if (s.lock) { const rd = { raw: s.lock.raw, block: s.lock.block };
            r = await tryTx(mirrorRedeem(w, s, rd, ethers.hexlify(ethers.randomBytes(32)))); }
          break;
        case "forged-spv":
          if (s.lock) r = await tryTx(w.swap.mirrorBtcRedeem(s.id, s.secret, hex(s.lock.raw),
            ethers.hexlify(ethers.randomBytes(32)), [], 0));
          break;
        case "finalize-early": r = await tryTx(w.swap.finalizeRedeem(s.id)); break;
        case "flagReorg-nonparty": r = await tryTx(w.swap.connect(w.mallory).flagReorg(s.id)); break;
        case "dispute-nonparty": r = await tryTx(w.swap.connect(w.mallory).openDispute(s.id)); break;
        case "flagBtcReorg-canonical": r = await tryTx(w.swap.flagBtcReorg(s.id)); break;
        case "resolve-no-hold": r = await tryTx(w.swap.resolveBtcReorg(s.id)); break;
        case "duplicate-propose": r = await tryTx(w.swap.propose(s.id, w.alice.address,
          w.bob.address, VE, VB, s.H, s.TE, s.TB)); break;
        case "cancel-late": r = await tryTx(w.swap.cancelAtE0(s.id)); break;
      }
      noiseFired++; if (!r.ok) noiseBlocked++;
      fired.push(kind + (r.ok ? ":ALLOWED" : ":blocked"));
    };

    try {
      await noise(w, s);
      if (rnd() < 0.9) await mirrorLock(w, s);
      await noise(w, s);

      if (intent === "REORG" && s.lock && rnd() < 0.9) {
        await send(rnd() < 0.5 ? w.alice : w.bob,
          w.swap.connect(rnd() < 0.5 ? w.alice : w.bob).flagReorg(s.id));
      }
      if (intent === "DISPUTE" && (await stateOf(w, s.id)) === E.E2) {
        await send(w.alice, w.swap.connect(w.alice).openDispute(s.id));
      }

      // which HTLC leaf actually gets spent on Bitcoin -- BOTH are now exercised, so
      // the responder-side grab-both can fire as well as the initiator-side one
      const leaf: "redeem" | "refund" | "none" =
        !s.lock ? "none" : intent === "REFUND" ? "refund" : (rnd() < 0.25 ? "refund" : "redeem");

      if (leaf === "refund") {
        const rf = btcSpend(w, s, "refund");
        if (a5) {
          await sync(w);
          const p = w.chain.proofFor(rf.block, 0);
          try { book(await (await w.swap.mirrorBtcRefund(s.id, hex(rf.raw),
            p.blockHashLE, p.proof, p.index)).wait()); } catch { /* not enabled */ }
        } else fired.push("A5-violated:CLTV refund never mirrored");
      }
      if (leaf === "redeem") {
        const rd = btcSpend(w, s, "redeem");            // the initiator really takes the BTC
        if (a5) { try { book(await (await mirrorRedeem(w, s, rd)).wait()); } catch { /* not enabled */ } }
        else fired.push("A5-violated:redeem never mirrored");
        await noise(w, s);
        if (intent === "REORG" && a5 && (await btcOf(w, s.id)) === B.B2) {
          const comp = new BtcChain(rd.block.height, 1_900_000_000 + i).anchor;
          await (await w.mirror.submitHeader(hex(comp.header), rd.block.height)).wait();
          s.btcRedeemSpent = false;   // the spend left the canonical chain with its block
          try { book(await (await w.swap.flagBtcReorg(s.id)).wait()); } catch { /* */ }
        }
      }

      // drive to a terminal past every deadline
      await jumpTo(s.TE + 2 * REORG_WINDOW + 20);
      for (let step = 0; step < 8; step++) {
        const e = await stateOf(w, s.id);
        if (e === E.E4 || e === E.E5 || e === E.ES) break;
        const moves = [
          () => w.swap.resolveBtcReorg(s.id),
          () => w.swap.finalizeRedeem(s.id),
          () => w.swap.reorgEscape(s.id),
          () => w.swap.refund(s.id),
          () => w.swap.resolveDispute(s.id),
          () => w.swap.resolveDispute(s.id),
        ];
        let moved = false;
        for (const m of moves) { try { book(await (await m()).wait()); moved = true; break; } catch { /* */ } }
        if (!moved) break;
      }
    } catch (err) {
      fired.push("threw:" + String((err as any)?.shortMessage || err).slice(0, 50));
    }

    const e = await stateOf(w, s.id), b = await btcOf(w, s.id);
    const label = ENAME[e] + "/" + BNAME[b];
    terminals[label] = (terminals[label] || 0) + 1;
    const v = await oracle(w, s, (await ethers.provider.getBalance(w.alice.address)) - a0,
                                 (await ethers.provider.getBalance(w.bob.address)) - b0);
    // C9 trades a safety failure for a liveness one: with no Bitcoin evidence the
    // escrow WAITS rather than settling wrongly. That is the designed behaviour, so it
    // is reported separately from a defect. Resting anywhere else while evidence
    // exists WOULD be a defect.
    if (e !== E.E4 && e !== E.E5 && e !== E.ES) {
      if (b === B.B1 || b === B.BR) v.push(`AWAITING_EVIDENCE:${label}`);
      else v.push(`LIVENESS:not settled at ${label} although evidence exists`);
    }

    const g = v.some(t => t.startsWith("INV1:"));
    if (g) grabBoth++;
    if (a5) { nA5++; if (g) gA5++; } else { nNoA5++; if (g) gNoA5++; }
    (byIntent[intent] ??= { n: 0, grabBoth: 0 }).n++;
    if (g) byIntent[intent].grabBoth++;
    viols += v.length;

    runs.push({ run: i, intent, a5, noise: fired, terminal: label, violations: v });
    if ((i + 1) % 50 === 0) console.log(`  fuzz ${i + 1}/${N_FUZZ}  (grab-both so far: ${grabBoth})`);
  }
  return { runs, terminals, grabBoth, viols, noiseFired, noiseBlocked,
           nA5, nNoA5, gA5, gNoA5, byIntent };
}

// ============================================================================ main

async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  console.log(`== M4 directed battery ==`);
  const bat = await battery();
  const batHeld = bat.filter(r => r.held).length;
  console.log(`  battery: ${batHeld}/${bat.length} atomicity held`);
  for (const r of bat) if (!r.held) console.log(`   FAILED ${r.id}: ${r.description} (${r.reason})`);

  console.log(`== M4b targeted repeats (${REPEATS} per class) ==`);
  const tg = await targeted();
  const tgByCat: Record<string, { n: number; held: number }> = {};
  for (const t of tg) { (tgByCat[t.cat] ??= { n: 0, held: 0 }).n++; if (t.held) tgByCat[t.cat].held++; }
  console.log("  " + JSON.stringify(tgByCat));

  console.log(`== M5 randomised adversarial fuzz (N=${N_FUZZ}) ==`);
  const f = await fuzz();

  const total = bat.length + tg.length + f.runs.length;
  const summary = {
    generatedAt: new Date().toISOString(),
    contract: "SwapStateMachineV2 (V4)",
    params: { minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW },
    totalAttacks: total,
    battery: {
      attacks: bat.length, held: batHeld,
      byCategory: bat.reduce<Record<string, { n: number; held: number }>>((m, r) => {
        (m[r.category] ??= { n: 0, held: 0 }).n++; if (r.held) m[r.category].held++; return m;
      }, {}),
    },
    targeted: { attacks: tg.length, byCategory: tgByCat },
    fuzz: {
      runs: f.runs.length,
      noiseFired: f.noiseFired, noiseBlocked: f.noiseBlocked,
      noiseBlockedPct: +(100 * f.noiseBlocked / Math.max(1, f.noiseFired)).toFixed(2),
      grabBothRuns: f.grabBoth,
      withA5: { runs: f.nA5, grabBoth: f.gA5 },
      withoutA5: { runs: f.nNoA5, grabBoth: f.gNoA5 },
      byIntent: f.byIntent,
      defectStuckRuns: f.runs.filter(r => r.violations.some((v: string) => v.startsWith("LIVENESS"))).length,
      awaitingEvidenceRuns: f.runs.filter(r => r.violations.some((v: string) => v.startsWith("AWAITING_EVIDENCE"))).length,
      totalViolations: f.viols,
      terminalHistogram: f.terminals,
    },
  };

  fs.writeFileSync(`${OUT}/atomicity_stress_v4.json`,
    JSON.stringify({ summary, battery: bat, targeted: tgByCat, fuzz: f.runs }, null, 2));
  console.log("\n" + JSON.stringify(summary, null, 2));
  console.log(`\nwrote ${OUT}/atomicity_stress_v4.json  (${total} attacks total)`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
