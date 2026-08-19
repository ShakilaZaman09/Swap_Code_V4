/**
 * ATOMICITY STRESS (V4) — adversarial campaign against SwapStateMachineV2 driven on a
 * live Hardhat EVM and a LIVE Bitcoin Core regtest node. There is no simulated chain
 * anywhere in this file: every Bitcoin fact is a real P2WSH HTLC funded by the wallet,
 * spent with a signature Bitcoin Core accepts, confirmed in a real block, and proven to
 * the relay with a Merkle path read out of that block.
 *
 *   M4  DIRECTED BATTERY   named attacks, each fired as a REAL transaction. "Blocked"
 *                          means the transaction reached a block with receipt status 0 —
 *                          a rejection read off the chain, not an estimateGas prediction.
 *   M4b TARGETED REPEATS   every class re-fired REPEATS times against fresh swaps and
 *                          fresh HTLCs, so the per-class statistics mean something.
 *   M5  RANDOMISED FUZZ    N executions that random-walk the machine over adversarial
 *                          interleavings, firing illegal "noise" between legitimate steps.
 *
 * SETTLEMENT ON EVIDENCE (C9)
 * ---------------------------
 * V4 settles on EVIDENCE, not on a clock: refund() pays the initiator on b == B3 (the
 * CLTV refund proven) or on b == B0 past T_E (no Bitcoin HTLC was ever mirrored), and
 * REFUSES at b == B1. Several classes inherited from the previous harness therefore aim
 * at a different surface and are RE-DERIVED here rather than ported:
 *
 *   mistiming        "refund before T_E" is an attack only while no evidence names the
 *                    initiator. At b == B3 refund correctly succeeds however early it is
 *                    called, so the probe is applicable only at b in {B0, B1} and t < T_E.
 *   content-mismatch the caller can no longer lie about vB, H or the CLTV height: they are
 *                    READ OUT of the funding transaction. The class is re-aimed at REAL
 *                    HTLCs whose contents disagree with the terms (wrong amount, foreign
 *                    hashlock), and at a real redeem presented as the CLTV refund.
 *   grab-both        checked in BOTH directions and decided from BITCOIN GROUND TRUTH.
 *   ordering         mirrorBtcLock/finalizeRedeem out of order; `cancelAtE0` past E0.
 *   replay           the hashlock reservation moved from propose to lockEth (C7), so the
 *                    probe is a second lockEth on a live H, not a second propose.
 *
 * RUN CONFIGURATION: assumption (A6) is enforced in EVERY execution — whenever the
 * responder funds a Bitcoin HTLC, mirrorBtcLock is carried before T_E (it is
 * permissionless, so any signer may carry it), so no swap ever sits at b == B0 while a
 * funded HTLC exists.
 *
 * ACCOUNTING RULE: a probe that is INAPPLICABLE in the state actually reached is recorded
 * as inapplicable, never as blocked. Counting non-applicable probes as successful defences
 * would inflate the block rate.
 *
 * INVARIANT ORACLE, evaluated against BITCOIN GROUND TRUTH (gettxout on the HTLC
 * outpoint), never against the mirrored state — the whole defect lives in that gap:
 *   INV1  no grab-both  — never (E5 & redeem leaf really spent), never (E4 & CLTV leaf
 *                         really spent)
 *   INV2  conservation  — the escrow leaves the contract exactly once, or not at all
 *   INV3  recipient     — the settling transaction moves exactly vE to the party the
 *                         evidence names and 0 to the other (measured around that single
 *                         permissionless transaction, so no gas correction is needed)
 *   INV4  single settle — no second settlement is ever accepted
 *
 * Out: Final_Result_For_Paper/Atomicity/atomicity_stress.json
 * Run: FUZZ=5 REPEATS=1 npx hardhat run scripts/atomicityStress.ts --network localhost
 *
 * Deliberately NOT imported: src/btc/simnode.ts, test/btcFixtures.ts.
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { btcSwapAmount, ethSwapAmount } from "../src/config";
import {
  rpc, btcWork, MIN_CONF, MIN_MARGIN, REORG_WINDOW, initRealBtc, mine, jumpTo, nowNode,
  gasOf, tryTx, GAS, setErrorInterfaces, proofOf, submitHeadersFor, submitHeaderUnburied,
  fundRealHtlc, spendRedeemLeaf, spendRefundLeaf, rawStripped, whoSpentHtlc,
  htlcOutputSpent, newSecret, rand32, realReorg, buildScript, hx,
  EN, BN, E, B, HtlcCtx, Fired,
} from "./realBtc";

const FUZZ    = parseInt(process.env.FUZZ    || "600", 10);
const REPEATS = parseInt(process.env.REPEATS || "5",   10);
const SEED    = parseInt(process.env.SEED    || "0xA70319", 16);
const CLTV_OFFSET = 4;                                        // blocks; keeps refunds cheap
const OUT_DIR = "Final_Result_For_Paper/Atomicity";
const OUT     = `${OUT_DIR}/atomicity_stress.json`;

/** Bitcoin amounts carry 8 decimals; float arithmetic does not. Core rejects the excess
 *  as "Invalid amount", so every computed amount is snapped to the satoshi grid. */
const sat8 = (btc: number) => Math.round(btc * 1e8) / 1e8;

// ---------------------------------------------------------------- taxonomy
/**
 * ATTACK classes. Membership means one thing only: the adversarial transaction must be
 * REJECTED ON-CHAIN. Twelve of these are the classes the previous harness exercised;
 * `forged-reorg` is a V4 surface (flagBtcReorg / resolveBtcReorg) that did not exist
 * before, since BR was declared but unwritable.
 */
const ATTACK_GROUP: Record<string, string> = {
  "grab-both": "fund-safety", "double-pay": "fund-safety", "replay": "fund-safety",
  "forged-secret": "forgery", "forged-spv": "forgery",
  "content-mismatch": "forgery", "forged-reorg": "forgery",
  "access-control": "access/timing", "griefing": "access/timing",
  "dispute-abuse": "access/timing", "mistiming": "access/timing",
  "ordering": "value/ordering", "value-tamper": "value/ordering",
};
const ATTACK_CLASSES = Object.keys(ATTACK_GROUP);

/**
 * PROPERTY classes. These are neutralized BY CONSTRUCTION rather than by refusal: the
 * transaction must SUCCEED and land on the correct terminal with the correct payee.
 * Folding them into a "rejected on-chain" bar would count a transaction that must succeed
 * as one that was blocked, so they are measured just as hard and reported separately.
 */
const PROPERTY_CLASSES = [
  "front-run-safe", "reentrancy", "setup-reject", "payee-rejection", "hold-suppression",
];

/** The classes the previous version's harness exercised; all must be driven here. */
const V2_CLASSES = [
  "access-control", "content-mismatch", "dispute-abuse", "double-pay", "forged-secret",
  "forged-spv", "front-run-safe", "grab-both", "griefing", "mistiming", "ordering",
  "reentrancy", "replay", "setup-reject", "value-tamper",
];

const isAttack = (c: string) => c in ATTACK_GROUP;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- world
let swap: any, mirror: any, swapAddr: string;
let deployer: any, alice: any, bob: any, mallory: any;
let VE: bigint, VB: number;

const stateOf = async (id: string) => {
  const s = await swap.getSwap(id);
  return { e: Number(s[7]), b: Number(s[8]) };
};

interface Sw {
  id: string; secret: string; H: string; TE: number; TB: number;
  payee: string; ctx?: HtlcCtx; redeemTxid?: string; refundTxid?: string;
}

async function propose(
  over: Partial<{ payee: string; TB: number; H: string; vE: bigint; bad: boolean }> = {}
): Promise<Sw> {
  const { secret, hashlock } = newSecret();
  const H = over.H ?? hashlock;
  const id = rand32();
  const now = await nowNode();
  const TE = now + 100_000;
  // `bad` violates the setup invariant T_B < T_E, so propose must route to ES/BS (R5).
  const TB = over.bad ? TE + 1 : (over.TB ?? now + 5_000);
  const payee = over.payee ?? bob.address;
  // Pin the block this propose lands in. Hardhat offsets each new block by REAL elapsed
  // wall-clock, and across a campaign of this length that drift can exceed the one-hour
  // proposal deadline between propose and lockEth, expiring a swap the harness just made.
  await ethers.provider.send("evm_setNextBlockTimestamp", [now + 1]);
  await gasOf(swap.propose(id, alice.address, payee, over.vE ?? VE, VB, H, TE, TB));
  return { id, secret, H, TE, TB, payee };
}
async function toE1(over: any = {}): Promise<Sw> {
  const s = await propose(over);
  await gasOf(swap.connect(alice).lockEth(s.id, { value: over.vE ?? VE }));
  return s;
}
/**
 * (A6) AUDIT LEDGER. Every real P2WSH HTLC this campaign funds is registered here, so
 * (A6) is a MEASURED property of the run rather than a claim in a comment. An HTLC is
 * CONFORMING when its contents match the swap's terms (hashlock H and value vB); only a
 * conforming HTLC is one the responder could mirror at all, so only those are subject to
 * (A6). The deliberately non-conforming HTLCs the content-mismatch class funds (wrong
 * amount, foreign hashlock) can never be accepted by mirrorBtcLock — that refusal IS the
 * defence being measured — and they are recorded as such, never as (A6) misses.
 */
interface HtlcRec {
  swapId: string; fundTxid: string; conforming: boolean;
  lockMirrored: boolean; mirroredBeforeTE: boolean | null; where: string;
  /** Set when the swap never escrowed any ETH, which puts it outside (A6)'s scope. */
  escrowFunded: boolean; note: string;
}
const htlcLedger: HtlcRec[] = [];

/** Fund a REAL P2WSH HTLC for this swap; the OP_RETURN carries the swap's termsHash. */
async function fundHtlc(s: Sw, opt: { H?: string; amountBtc?: number; where?: string } = {}) {
  const terms = await swap.termsHash(s.id);
  const conforming = opt.H === undefined && opt.amountBtc === undefined;
  s.ctx = await fundRealHtlc(opt.H ?? s.H, terms, opt.amountBtc ?? btcSwapAmount, CLTV_OFFSET);
  htlcLedger.push({ swapId: s.id, fundTxid: s.ctx.fundTxid, conforming,
                    lockMirrored: false, mirroredBeforeTE: null,
                    where: opt.where ?? "unspecified",
                    escrowFunded: (await stateOf(s.id)).e !== E.E0, note: "" });
  return s.ctx;
}
const htlcRecOf = (fundTxid: string) =>
  [...htlcLedger].reverse().find((h) => h.fundTxid === fundTxid);
/** (A6) in code: mirror the real funding transaction. E1 -> E2, B0 -> B1. */
async function mirrorLock(s: Sw, pre?: any) {
  let p = pre;
  if (!p) { await mine(MIN_CONF); p = await proofOf(s.ctx!.fundTxid); await submitHeadersFor(p); }
  await gasOf(swap.mirrorBtcLock(s.id, s.ctx!.rawHex, s.ctx!.scriptHex, s.ctx!.vout,
                                 p.blockHashLE, p.proof, p.index));
  const rec = htlcRecOf(s.ctx!.fundTxid);
  if (rec) {
    rec.lockMirrored = true;
    rec.mirroredBeforeTE = (await nowNode()) < s.TE;
    rec.escrowFunded = true;                        // mirrorBtcLock is only enabled from E1
  }
}
/**
 * (A6) carried on a path whose PROBE left the lock unmirrored. The forged-spv and
 * ordering probes deliberately fail to mirror a CONFORMING funded HTLC; without this the
 * swap would rest at b == B0 with real bitcoin locked behind it, which is exactly the
 * situation (A6) excludes. mirrorBtcLock is permissionless, so the harness carries it.
 */
async function a6Carry(s: Sw) {
  if (!s.ctx) return;
  const rec = htlcRecOf(s.ctx.fundTxid);
  const st = await stateOf(s.id);
  if (st.b !== B.B0) return;
  if (st.e === E.E0) {
    // The probe's own Bitcoin work runs between propose and here, and the contract gives
    // a proposal one hour. If that window closed, the escrow can never be funded, so this
    // swap can never reach E1 -- and with no ETH escrowed there is nothing for a b == B0
    // HTLC to be paired against. Recorded, not swallowed, and never fatal to the campaign.
    const r = await tryTx(swap.connect(alice).lockEth(s.id, { value: VE, ...GAS }));
    if (!r.ok) {
      if (rec) { rec.escrowFunded = false;
                 rec.note = `escrow never funded (lockEth ${r.reason || "failed"}); ` +
                            `swap cannot reach E1, so (A6) has no escrow to protect`; }
      return;
    }
  } else if (st.e !== E.E1) return;
  await mirrorLock(s);
}
async function toE2(over: any = {}): Promise<Sw> {
  const s = await toE1(over);
  await fundHtlc(s, { where: "toE2" });
  await mirrorLock(s);
  return s;
}
/** Really spend the redeem leaf on Bitcoin (Core validates OP_SHA256 against the preimage). */
async function btcRedeem(s: Sw) {
  s.redeemTxid = await spendRedeemLeaf(s.ctx!, s.secret);
  return s.redeemTxid;
}
/** Really spend the CLTV leaf on Bitcoin (Core enforces OP_CHECKLOCKTIMEVERIFY). */
async function btcRefund(s: Sw) {
  s.refundTxid = await spendRefundLeaf(s.ctx!);
  return s.refundTxid;
}
async function mirrorRedeemTx(s: Sw, txid: string, secret?: string, bury = true) {
  if (bury) await mine(MIN_CONF);
  const p = await proofOf(txid);
  await submitHeadersFor(p);
  return swap.mirrorBtcRedeem(s.id, secret ?? s.secret, await rawStripped(txid),
                              p.blockHashLE, p.proof, p.index, GAS);
}
async function mirrorRefundTx(s: Sw, txid: string, bury = true) {
  if (bury) await mine(MIN_CONF);
  const p = await proofOf(txid);
  await submitHeadersFor(p);
  return swap.mirrorBtcRefund(s.id, await rawStripped(txid), p.blockHashLE, p.proof, p.index, GAS);
}
/** Full honest forward route to E3/B2 over real Bitcoin. */
async function toE3(over: any = {}): Promise<Sw> {
  const s = await toE2(over);
  const t = await btcRedeem(s);
  await (await mirrorRedeemTx(s, t)).wait();
  return s;
}
/** Full honest rollback route to E5/B3 over real Bitcoin. */
async function toE5(over: any = {}): Promise<Sw> {
  const s = await toE2(over);
  const t = await btcRefund(s);
  await (await mirrorRefundTx(s, t)).wait();
  await jumpTo(s.TE + 1);
  await gasOf(swap.refund(s.id));
  return s;
}

// ---------------------------------------------------------------- oracle
const owedOf = async (a: string): Promise<bigint> => BigInt(await swap.owed(a));
interface Ledger { a: bigint; p: bigint; c: bigint; oa: bigint; op: bigint }
const ledger = async (s: Sw): Promise<Ledger> => ({
  a: await ethers.provider.getBalance(alice.address),
  p: await ethers.provider.getBalance(s.payee),
  c: await ethers.provider.getBalance(swapAddr),
  oa: await owedOf(alice.address),
  op: await owedOf(s.payee),
});

/**
 * INV2 / INV3 / INV4 across the DISCHARGE PHASE. Every move in that phase is fired by a
 * non-party (all settlement entries are permissionless), so Alice's and Bob's balance
 * deltas over the phase ARE the settlement and nothing else — no gas correction and no
 * estimate is involved. `settledE` is the terminal actually reached, or 0 if none.
 */
async function checkLedger(s: Sw, before: Ledger, settledE: number, viol: string[]) {
  const after = await ledger(s);
  const dA = (after.a - before.a) + (after.oa - before.oa);
  const dP = (after.p - before.p) + (after.op - before.op);
  const dC = after.c - before.c;
  const owedDelta = (after.oa - before.oa) + (after.op - before.op);

  if (settledE === E.E4) {
    if (dP !== VE) viol.push(`INV3:E4 responder credited ${dP} != vE`);
    if (dA !== 0n) viol.push(`INV3:E4 initiator credited ${dA}`);
    if (dC !== owedDelta - VE) viol.push(`INV2:escrow delta ${dC}, owed delta ${owedDelta}`);
  } else if (settledE === E.E5) {
    if (dA !== VE) viol.push(`INV3:E5 initiator credited ${dA} != vE`);
    if (dP !== 0n) viol.push(`INV3:E5 responder credited ${dP}`);
    if (dC !== owedDelta - VE) viol.push(`INV2:escrow delta ${dC}, owed delta ${owedDelta}`);
  } else {
    // INV4: nothing settled, so nothing may have left the escrow.
    if (dC !== 0n) viol.push(`INV4:escrow moved ${dC} without settling`);
    if (dA !== 0n || dP !== 0n) viol.push(`INV4:party credited ${dA}/${dP} without settling`);
  }
}

/**
 * The Bitcoin side of the oracle. `gettxout` is the chain's own answer to "who holds the
 * coin?", so this is ground truth and not a mirrored approximation.
 */
async function btcTruth(s: Sw): Promise<{ existed: boolean; spent: boolean; leaf: string }> {
  if (!s.ctx) return { existed: false, spent: false, leaf: "none" };
  const spent = await htlcOutputSpent(s.ctx);
  return { existed: true, spent, leaf: spent ? await whoSpentHtlc(s.ctx) : "unspent" };
}

// =========================================================== M4: DIRECTED BATTERY
interface Row {
  id: string; category: string; description: string; expect: "revert" | "settle-fair";
  applicable: boolean; blocked: boolean; held: boolean; reason: string;
  txHash: string | null; status: number | null; minedReverted: boolean;
}
const battery: Row[] = [];
const properties: Row[] = [];

function rec(list: Row[], id: string, category: string, description: string,
             expect: "revert" | "settle-fair", r: Fired, held: boolean, applicable = true) {
  list.push({ id, category, description, expect, applicable,
              blocked: applicable && !r.ok, held,
              reason: r.reason ?? "", txHash: r.txHash ?? null, status: r.status ?? null,
              minedReverted: !!r.minedReverted });
}
/** An ATTACK row: it holds exactly when the real transaction was refused on-chain. */
const A = (list: Row[], id: string, cat: string, desc: string) =>
  (r: Fired) => rec(list, id, cat, desc, "revert", r, !r.ok);

async function runBattery() {
  let n = 0;
  const next = () => `A${String(++n).padStart(2, "0")}`;

  // ---------------------------------------------------------------- grab-both (3)
  { const s = await toE3(); await jumpTo(s.TE + 1);
    A(battery, next(), "grab-both", "refund after the real BTC redeem is mirrored (b=B2)")(
      await tryTx(swap.refund(s.id, GAS))); }
  { const s = await toE3();
    A(battery, next(), "grab-both", "refund from E3, before T_E")(
      await tryTx(swap.connect(alice).refund(s.id, GAS))); }
  { const s = await toE3();
    await gasOf(swap.finalizeRedeem(s.id));            // escrow settles to the responder
    // Present the REDEEM tx as a CLTV refund: recording B3 on a swap that already paid the
    // responder is the E4/B3 grab-both cell, and it must be refused.
    A(battery, next(), "grab-both", "mirrorBtcRefund after the escrow settled to the responder")(
      await tryTx(mirrorRefundTx(s, s.redeemTxid!))); }

  // ---------------------------------------------------------------- mistiming (3)
  { const s = await toE2();
    A(battery, next(), "mistiming", "refund before T_E with no evidence (b=B1)")(
      await tryTx(swap.refund(s.id, GAS))); }
  { const s = await toE2(); await gasOf(swap.connect(bob).flagReorg(s.id));
    A(battery, next(), "mistiming", "reorgEscape before T_R")(
      await tryTx(swap.reorgEscape(s.id, GAS))); }
  { const s = await toE2(); await gasOf(swap.connect(bob).flagReorg(s.id));
    await jumpTo((await nowNode()) + REORG_WINDOW + 5);
    A(battery, next(), "mistiming", "reorgEscape past T_R but before T_E (C2)")(
      await tryTx(swap.reorgEscape(s.id, GAS))); }

  // ---------------------------------------------------------------- forged-secret (2)
  { const s = await toE2(); const t = await btcRedeem(s);
    A(battery, next(), "forged-secret", "mirrorBtcRedeem with a wrong preimage")(
      await tryTx(mirrorRedeemTx(s, t, rand32()))); }
  { const s = await toE2(); const other = await propose(); const t = await btcRedeem(s);
    A(battery, next(), "forged-secret", "mirrorBtcRedeem with another swap's secret")(
      await tryTx(mirrorRedeemTx(s, t, other.secret))); }

  // ---------------------------------------------------------------- forged-spv (3)
  { const s = await toE1(); await fundHtlc(s, { where: "A09 forged-spv" }); await mine(MIN_CONF);
    const p = await proofOf(s.ctx!.fundTxid); await submitHeadersFor(p);
    A(battery, next(), "forged-spv", "mirrorBtcLock against a block the relay never saw")(
      await tryTx(swap.mirrorBtcLock(s.id, s.ctx!.rawHex, s.ctx!.scriptHex, s.ctx!.vout,
                                     rand32(), p.proof, p.index, GAS)));
    await a6Carry(s); }                              // (A6): the real lock is then mirrored
  { const s = await toE1(); await fundHtlc(s, { where: "A10 forged-spv" }); // NOT buried
    const p = await proofOf(s.ctx!.fundTxid); await submitHeaderUnburied(p);
    A(battery, next(), "forged-spv", `mirrorBtcLock with 1 confirmation (minConf=${MIN_CONF})`)(
      await tryTx(swap.mirrorBtcLock(s.id, s.ctx!.rawHex, s.ctx!.scriptHex, s.ctx!.vout,
                                     p.blockHashLE, p.proof, p.index, GAS)));
    await submitHeadersFor(await proofOf(s.ctx!.fundTxid));
    await a6Carry(s); }
  { const s = await toE2(); const t = await btcRedeem(s); await mine(MIN_CONF);
    const p = await proofOf(t); await submitHeadersFor(p);
    const bad = p.proof.length ? [...p.proof] : [rand32()];
    bad[0] = rand32();                                 // tamper one Merkle sibling
    A(battery, next(), "forged-spv", "mirrorBtcRedeem with a tampered Merkle path")(
      await tryTx(swap.mirrorBtcRedeem(s.id, s.secret, await rawStripped(t),
                                       p.blockHashLE, bad, p.index, GAS))); }

  // ---------------------------------------------------------------- content-mismatch (3)
  // NOTE ON (A6): both HTLCs below are NON-CONFORMING by construction — their contents
  // disagree with the swap's terms — so no mirrorBtcLock can ever accept them. They are
  // recorded as non-conforming in the (A6) ledger, not as (A6) misses.
  { const s = await toE1();
    await fundHtlc(s, { amountBtc: sat8(btcSwapAmount + 1e-8), where: "A12 content-mismatch" });
    await mine(MIN_CONF); const p = await proofOf(s.ctx!.fundTxid); await submitHeadersFor(p);
    A(battery, next(), "content-mismatch", "lock mirror of a real HTLC funded with vB+1 sat")(
      await tryTx(swap.mirrorBtcLock(s.id, s.ctx!.rawHex, s.ctx!.scriptHex, s.ctx!.vout,
                                     p.blockHashLE, p.proof, p.index, GAS))); }
  { const s = await toE1(); const foreign = ethers.sha256(rand32());
    await fundHtlc(s, { H: foreign, where: "A13 content-mismatch" });  // someone else's H
    await mine(MIN_CONF); const p = await proofOf(s.ctx!.fundTxid); await submitHeadersFor(p);
    A(battery, next(), "content-mismatch", "lock mirror of a real HTLC on the wrong hashlock")(
      await tryTx(swap.mirrorBtcLock(s.id, s.ctx!.rawHex, s.ctx!.scriptHex, s.ctx!.vout,
                                     p.blockHashLE, p.proof, p.index, GAS))); }
  { const s = await toE2();
    const t = await btcRedeem(s);                      // a real redeem: locktime 0
    A(battery, next(), "content-mismatch", "a real redeem tx presented as the CLTV refund")(
      await tryTx(mirrorRefundTx(s, t))); }

  // ---------------------------------------------------------------- double-pay (3)
  { const s = await toE3(); await gasOf(swap.finalizeRedeem(s.id));
    A(battery, next(), "double-pay", "finalizeRedeem twice")(
      await tryTx(swap.finalizeRedeem(s.id, GAS))); }
  { const s = await toE3(); await gasOf(swap.finalizeRedeem(s.id)); await jumpTo(s.TE + 1);
    A(battery, next(), "double-pay", "refund after the escrow settled (E4)")(
      await tryTx(swap.refund(s.id, GAS))); }
  { const s = await toE5();
    A(battery, next(), "double-pay", "finalizeRedeem after the escrow refunded (E5)")(
      await tryTx(swap.finalizeRedeem(s.id, GAS))); }

  // ---------------------------------------------------------------- ordering (3)
  { const s = await propose(); await fundHtlc(s, { where: "A18 ordering" }); await mine(MIN_CONF);
    const p = await proofOf(s.ctx!.fundTxid); await submitHeadersFor(p);
    A(battery, next(), "ordering", "mirrorBtcLock from E0, skipping lockEth")(
      await tryTx(swap.mirrorBtcLock(s.id, s.ctx!.rawHex, s.ctx!.scriptHex, s.ctx!.vout,
                                     p.blockHashLE, p.proof, p.index, GAS)));
    await a6Carry(s); }                              // (A6): lockEth, then the real mirror
  { const s = await toE2();
    A(battery, next(), "ordering", "finalizeRedeem from E2, skipping the redeem mirror")(
      await tryTx(swap.finalizeRedeem(s.id, GAS))); }
  { const s = await toE2();
    A(battery, next(), "ordering", "cancelAtE0 once the swap has left E0")(
      await tryTx(swap.connect(mallory).cancelAtE0(s.id, GAS))); }

  // ---------------------------------------------------------------- value-tamper (2)
  { const s = await propose();
    A(battery, next(), "value-tamper", "lockEth with vE+1 wei")(
      await tryTx(swap.connect(alice).lockEth(s.id, { value: VE + 1n, ...GAS }))); }
  { const s = await propose();
    A(battery, next(), "value-tamper", "lockEth with zero value")(
      await tryTx(swap.connect(alice).lockEth(s.id, { value: 0n, ...GAS }))); }

  // ---------------------------------------------------------------- access-control (2)
  // The only sender-restricted entry that moves value: the escrow may be funded by the
  // initiator alone.
  { const s = await propose();
    A(battery, next(), "access-control", "lockEth by a non-party (Mallory)")(
      await tryTx(swap.connect(mallory).lockEth(s.id, { value: VE, ...GAS }))); }
  { const s = await propose();
    A(battery, next(), "access-control", "lockEth by the responder")(
      await tryTx(swap.connect(bob).lockEth(s.id, { value: VE, ...GAS }))); }

  // ---------------------------------------------------------------- griefing (3)
  // A non-party driving the PARTY-RESTRICTED recovery entries in order to stall a swap he
  // has no stake in. Both hold entries extend deadlines, which is exactly the nuisance.
  { const s = await toE2();
    A(battery, next(), "griefing", "flagReorg by a non-party (stalls the swap)")(
      await tryTx(swap.connect(mallory).flagReorg(s.id, GAS))); }
  { const s = await toE2();
    A(battery, next(), "griefing", "openDispute by a non-party")(
      await tryTx(swap.connect(mallory).openDispute(s.id, GAS))); }
  { const s = await toE2(); await gasOf(swap.connect(bob).flagReorg(s.id));
    await gasOf(swap.reorgResume(s.id));
    A(battery, next(), "griefing", "re-enter the Ethereum hold to extend T_E again")(
      await tryTx(swap.connect(bob).flagReorg(s.id, GAS))); }

  // ---------------------------------------------------------------- dispute-abuse (2)
  { const s = await toE2(); await gasOf(swap.connect(alice).openDispute(s.id));
    A(battery, next(), "dispute-abuse", "reopening a dispute from ED")(
      await tryTx(swap.connect(alice).openDispute(s.id, GAS))); }
  { const s = await toE2();
    A(battery, next(), "dispute-abuse", "resolveDispute with no dispute open")(
      await tryTx(swap.connect(mallory).resolveDispute(s.id, GAS))); }

  // ---------------------------------------------------------------- replay (2)
  { const s = await toE1();
    const id2 = rand32(); const now = await nowNode();
    await gasOf(swap.propose(id2, alice.address, bob.address, VE, VB, s.H,
                             now + 100_000, now + 5_000));
    A(battery, next(), "replay", "reuse a live hashlock in a second funded swap (C7)")(
      await tryTx(swap.connect(alice).lockEth(id2, { value: VE, ...GAS }))); }
  { const s = await toE3();
    // The redeem is already mirrored; replaying the very same proof must not re-fire it.
    A(battery, next(), "replay", "replay the accepted redeem mirror a second time")(
      await tryTx(mirrorRedeemTx(s, s.redeemTxid!, undefined, false))); }

  // ---------------------------------------------------------------- forged-reorg (3)
  { const s = await toE2();
    A(battery, next(), "forged-reorg", "flagBtcReorg while the lock block is still canonical")(
      await tryTx(swap.flagBtcReorg(s.id, GAS))); }
  { const s = await toE3();
    A(battery, next(), "forged-reorg", "resolveBtcReorg with no hold open")(
      await tryTx(swap.resolveBtcReorg(s.id, GAS))); }
  // A REAL Bitcoin reorganisation: invalidateblock orphans the block carrying the redeem,
  // a competing branch is mined over it, and the relay relearns the height.
  { const s = await toE3();
    const rr = await realReorg(s.redeemTxid!, MIN_CONF + 2);
    const flagged = await tryTx(swap.flagBtcReorg(s.id, GAS));
    const contested = (await stateOf(s.id)).b === B.BR;
    const r = await tryTx(swap.finalizeRedeem(s.id, GAS));
    rec(battery, next(), "forged-reorg",
        "settle while the Bitcoin mirror is contested after a REAL reorg",
        "revert", r, !r.ok && rr.reorged && flagged.ok && contested); }

  // ============================ PROPERTIES: neutralized by construction, not refused
  await runPropertyProbes("P", 0);
}

/**
 * The property tier. Each of these transactions must SUCCEED and land on the right
 * terminal with the right payee — that is what "neutralized by construction" means, and
 * it is checked, not asserted.
 */
async function runPropertyProbes(prefix: string, k: number) {
  const id = (i: number) => `${prefix}${i}${k ? `.${k}` : ""}`;

  { const s = await toE2(); const t = await btcRedeem(s);
    const r = await tryTx(mirrorRedeemTx(s, t));       // sent by the deployer, not a party
    const st = await stateOf(s.id);
    rec(properties, id(1), "front-run-safe", "anyone may mirror the real redeem",
        "settle-fair", r, r.ok && st.e === E.E3 && st.b === B.B2); }

  { const s = await toE3();
    const before = await ethers.provider.getBalance(bob.address);
    const r = await tryTx(swap.connect(mallory).finalizeRedeem(s.id, GAS));
    const paidBob = (await ethers.provider.getBalance(bob.address)) - before === VE;
    rec(properties, id(2), "front-run-safe",
        "a front-runner settles; the payout still goes to the responder",
        "settle-fair", r, r.ok && paidBob); }

  { const s = await toE2(); await gasOf(swap.connect(alice).flagReorg(s.id));
    const t = await btcRedeem(s);
    const r = await tryTx(mirrorRedeemTx(s, t));
    rec(properties, id(3), "hold-suppression",
        "initiator holds ER to suppress the redeem mirror (C1)",
        "settle-fair", r, r.ok && (await stateOf(s.id)).e === E.E3); }

  { const att: any = await (await ethers.getContractFactory("ReentrantBob")).deploy(swapAddr);
    await att.waitForDeployment();
    const s = await toE3({ payee: await att.getAddress() });
    await gasOf(att.arm(s.id, s.secret));
    const r = await tryTx(swap.finalizeRedeem(s.id, GAS));
    const paidOnce = Number(await att.payments()) <= 1;
    rec(properties, id(4), "reentrancy", "malicious payee reenters the payout",
        "settle-fair", r, r.ok && (await stateOf(s.id)).e === E.E4 && paidOnce); }

  { const rej: any = await (await ethers.getContractFactory("RejectingPayee")).deploy();
    await rej.waitForDeployment();
    const addr = await rej.getAddress();
    const s = await toE3({ payee: addr });
    const r = await tryTx(swap.finalizeRedeem(s.id, GAS));
    const credited = (await swap.owed(addr)) >= VE;
    rec(properties, id(5), "payee-rejection",
        "payee rejects the push; the escrow is credited, not stranded (C6)",
        "settle-fair", r, r.ok && (await stateOf(s.id)).e === E.E4 && credited); }

  // R5 is neutralization BY CONSTRUCTION: the proposal transaction SUCCEEDS and routes
  // the swap to ES/BS. The transaction is fired for real and its receipt is recorded, so
  // the row carries a transaction hash like every other row in the campaign.
  { const sid = rand32(); const now = await nowNode();
    const r = await tryTx(swap.propose(sid, alice.address, bob.address, VE, VB,
                                       ethers.sha256(rand32()), now + 100_000, now + 100_001, GAS));
    const st = await stateOf(sid);
    rec(properties, id(6), "setup-reject", "propose with T_B >= T_E routes to ES/BS",
        "settle-fair", r, r.ok && st.e === E.ES && st.b === B.BS); }

  { const sid = rand32(); const now = await nowNode();
    const r = await tryTx(swap.propose(sid, alice.address, bob.address, VE, VB,
                                       ethers.sha256(rand32()), now + 100_000,
                                       now + 100_000 - 10, GAS));
    const st = await stateOf(sid);
    rec(properties, id(7), "setup-reject",
        "propose with T_E - T_B below the enforced margin routes to ES/BS (A4)",
        "settle-fair", r, r.ok && st.e === E.ES && st.b === B.BS); }

  { const s = await toE2();
    const t = await btcRefund(s);
    await (await mirrorRefundTx(s, t)).wait();
    await gasOf(swap.connect(bob).openDispute(s.id));
    const before = await ethers.provider.getBalance(alice.address);
    const r = await tryTx(swap.connect(mallory).resolveDispute(s.id, GAS));
    const toAlice = (await ethers.provider.getBalance(alice.address)) - before === VE;
    rec(properties, id(8), "front-run-safe",
        "verdict on a proven CLTV refund settles to the INITIATOR",
        "settle-fair", r, r.ok && toAlice && (await stateOf(s.id)).e === E.E5); }
}

// =========================================================== M4b: TARGETED REPEATS
interface TRow { cls: string; applicable: boolean; blocked: boolean; reason: string;
                 txHash: string | null }
const targeted: TRow[] = [];
const push = (cls: string, r: Fired, applicable = true) =>
  targeted.push({ cls, applicable, blocked: applicable && !r.ok,
                  reason: r.reason ?? "", txHash: r.txHash ?? null });

/** Every ATTACK class re-fired against a fresh swap and a fresh real HTLC. */
async function runTargeted() {
  for (let i = 0; i < REPEATS; i++) {
    { const s = await toE3(); await jumpTo(s.TE + 1);
      push("grab-both", await tryTx(swap.refund(s.id, GAS))); }
    { const s = await toE3(); await gasOf(swap.finalizeRedeem(s.id));
      push("double-pay", await tryTx(swap.finalizeRedeem(s.id, GAS))); }
    { const s = await toE2();
      push("mistiming", await tryTx(swap.refund(s.id, GAS))); }
    { const s = await toE2(); const t = await btcRedeem(s);
      push("forged-secret", await tryTx(mirrorRedeemTx(s, t, rand32()))); }
    { const s = await toE1(); await fundHtlc(s, { where: "T forged-spv" }); await mine(MIN_CONF);
      const p = await proofOf(s.ctx!.fundTxid); await submitHeadersFor(p);
      push("forged-spv", await tryTx(swap.mirrorBtcLock(s.id, s.ctx!.rawHex, s.ctx!.scriptHex,
        s.ctx!.vout, rand32(), p.proof, p.index, GAS)));
      await a6Carry(s); }                            // (A6)
    { const s = await toE1();                        // NON-CONFORMING HTLC: (A6) n/a
      await fundHtlc(s, { amountBtc: sat8(btcSwapAmount + (i + 1) * 1e-8),
                          where: "T content-mismatch" });
      await mine(MIN_CONF);
      const p = await proofOf(s.ctx!.fundTxid); await submitHeadersFor(p);
      push("content-mismatch", await tryTx(swap.mirrorBtcLock(s.id, s.ctx!.rawHex,
        s.ctx!.scriptHex, s.ctx!.vout, p.blockHashLE, p.proof, p.index, GAS))); }
    { const s = await toE1(); const id2 = rand32(); const now = await nowNode();
      await gasOf(swap.propose(id2, alice.address, bob.address, VE, VB, s.H,
                               now + 100_000, now + 5_000));
      push("replay", await tryTx(swap.connect(alice).lockEth(id2, { value: VE, ...GAS }))); }
    { const s = await toE2();
      push("ordering", await tryTx(swap.finalizeRedeem(s.id, GAS))); }
    { const s = await propose();
      push("value-tamper", await tryTx(swap.connect(alice).lockEth(s.id, { value: VE + 1n, ...GAS }))); }
    { const s = await propose();
      push("access-control", await tryTx(swap.connect(mallory).lockEth(s.id, { value: VE, ...GAS }))); }
    { const s = await toE2();
      push("griefing", await tryTx(swap.connect(mallory).flagReorg(s.id, GAS))); }
    { const s = await toE2(); await gasOf(swap.connect(alice).openDispute(s.id));
      push("dispute-abuse", await tryTx(swap.connect(alice).openDispute(s.id, GAS))); }
    { const s = await toE2();
      push("forged-reorg", await tryTx(swap.flagBtcReorg(s.id, GAS))); }
  }
}

/** Every PROPERTY class re-driven, so the property tier is repeated too. */
async function runTargetedProperties() {
  for (let i = 1; i <= REPEATS; i++) await runPropertyProbes("T", i);
}

// ============================================================= M5: RANDOMISED FUZZ
/** Illegal probes, each tagged with the class it belongs to. */
const NOISE: { kind: string; cls: string }[] = [
  { kind: "refund-before-TE",       cls: "mistiming" },
  { kind: "refund-at-B2",           cls: "grab-both" },
  { kind: "lock-wrong-actor",       cls: "access-control" },
  { kind: "lock-wrong-value",       cls: "value-tamper" },
  { kind: "redeem-wrong-secret",    cls: "forged-secret" },
  { kind: "forged-spv-redeem",      cls: "forged-spv" },
  { kind: "lock-wrong-script",      cls: "content-mismatch" },
  { kind: "finalize-early",         cls: "ordering" },
  { kind: "duplicate-propose",      cls: "ordering" },
  { kind: "cancel-late",            cls: "ordering" },
  { kind: "flagReorg-nonparty",     cls: "griefing" },
  { kind: "dispute-nonparty",       cls: "griefing" },
  { kind: "reopen-dispute",         cls: "dispute-abuse" },
  { kind: "resolve-no-dispute",     cls: "dispute-abuse" },
  { kind: "flagBtcReorg-canonical", cls: "forged-reorg" },
  { kind: "resolve-no-hold",        cls: "forged-reorg" },
  { kind: "double-finalize",        cls: "double-pay" },
  { kind: "hashlock-replay",        cls: "replay" },
];

interface FuzzRun {
  run: number; intent: string; funded: boolean; lockMirrored: boolean;
  leaf: string; spendMirrored: boolean; spendMirrorReason: string; noise: string[];
  terminal: string; e: string; b: string;
  btcExisted: boolean; btcSpent: boolean; btcLeaf: string;
  grabBoth: boolean; violations: string[];
}

/**
 * One fuzz campaign. (A6) is ENFORCED: every funded HTLC is mirrored before T_E, so no
 * execution ever sits at b == B0 with a live HTLC behind it. There is no second arm.
 */
async function fuzz(n: number) {
  const rnd = mulberry32(SEED);
  const runs: FuzzRun[] = [];
  const terminals: Record<string, number> = {};
  const cat: Record<string, { attempts: number; blocked: number; inapplicable: number }> = {};
  const bump = (cls: string, k: "attempts" | "blocked" | "inapplicable") =>
    ((cat[cls] ??= { attempts: 0, blocked: 0, inapplicable: 0 })[k]++);
  let fired = 0, blocked = 0, inapplicable = 0, grabBoth = 0, viols = 0;
  let evidenceExits = 0;   // refund probes skipped: the CLTV refund was already proven
  const grabDetail: any[] = [];

  for (let i = 0; i < n; i++) {
    const violations: string[] = [];
    const noise: string[] = [];

    const x = rnd();
    const intent = x < 0.55 ? "REDEEM" : x < 0.85 ? "REFUND" : x < 0.95 ? "REORG" : "DISPUTE";
    // R5: a fraction of proposals violate the setup invariant T_B < T_E and must route
    // straight to ES/BS with nothing funded on either chain.
    const badSetup = rnd() < 0.055;
    const s = await propose({ bad: badSetup });
    const doFund   = rnd() < 0.90 && !badSetup;
    // The spend proof is ALWAYS carried. Withholding it does not produce a wrong
    // settlement under C9 -- the escrow simply waits -- so the stall is a liveness
    // observation, not an atomicity one, and it is out of scope for this figure.
    const liveness = true;           // the SPEND is always carried to the relay

    /** Fire one illegal transaction where it is genuinely illegal, and record the verdict. */
    const shoot = async () => {
      const pick = NOISE[Math.floor(rnd() * NOISE.length)];
      const st = await stateOf(s.id);
      const has = !!s.ctx;
      // The contract's OWN enabling predicate for the E2-guarded mirrors (C1: a hold
      // PRESERVES transitions, so ED and ER-suspending-E2 enable them too). Testing for
      // `e == E2` alone would under-count the states in which these probes are genuine
      // attacks, and would silently classify them as inapplicable instead.
      const atE2 = st.e === E.E2 || st.e === E.ED ||
        (st.e === E.ER && Number((await swap.getRecovery(s.id))[0]) === E.E2);

      const applicable =
        // C9 makes "before T_E" the wrong question on its own: once the CLTV refund is
        // PROVEN (b == B3) the escrow belongs to the initiator and refund() correctly
        // succeeds however early it is called — counted in evidenceExits. The probe is an
        // attack only while no evidence names her.
        pick.kind === "refund-before-TE"       ? ((st.e === E.E1 || st.e === E.E2) &&
                                                  (st.b === B.B0 || st.b === B.B1 || st.b === B.BR)) :
        pick.kind === "refund-at-B2"           ? (st.b === B.B2) :
        pick.kind === "lock-wrong-actor"       ? (st.e === E.E0) :
        pick.kind === "lock-wrong-value"       ? (st.e === E.E0) :
        pick.kind === "redeem-wrong-secret"    ? (has && atE2 && st.b === B.B1 && !!s.redeemTxid) :
        pick.kind === "forged-spv-redeem"      ? (has && atE2 && st.b === B.B1) :
        pick.kind === "lock-wrong-script"      ? (has && st.e === E.E1 && st.b === B.B0) :
        // C1: a hold PRESERVES transitions, so ER suspending E3 is not "early" either.
        pick.kind === "finalize-early"         ? (st.e !== E.E3 && !(st.e === E.ER && st.b === B.B2)) :
        pick.kind === "duplicate-propose"      ? true :
        pick.kind === "cancel-late"            ? (st.e !== E.E0) :
        pick.kind === "flagReorg-nonparty"     ? true :
        pick.kind === "dispute-nonparty"       ? true :
        pick.kind === "reopen-dispute"         ? (st.e === E.ED) :
        // the verdict is legal at ED with evidence present; elsewhere it is an attack
        pick.kind === "resolve-no-dispute"     ? (st.e !== E.ED) :
        pick.kind === "flagBtcReorg-canonical" ? (st.b === B.B1 || st.b === B.B2 || st.b === B.B3) :
        pick.kind === "resolve-no-hold"        ? (st.b !== B.BR) :
        pick.kind === "double-finalize"        ? (st.e === E.E4) :
        pick.kind === "hashlock-replay"        ? (st.e === E.E1 || st.e === E.E2) :
        true;

      if (!applicable) {
        inapplicable++; bump(pick.cls, "inapplicable"); noise.push(`${pick.kind}:n/a`);
        if (pick.kind === "refund-before-TE" && st.b === B.B3) evidenceExits++;
        return;
      }
      let r: Fired;
      switch (pick.kind) {
        case "refund-before-TE":
        case "refund-at-B2":
          r = await tryTx(swap.connect(mallory).refund(s.id, GAS)); break;
        case "lock-wrong-actor":
          r = await tryTx(swap.connect(mallory).lockEth(s.id, { value: VE, ...GAS })); break;
        case "lock-wrong-value":
          r = await tryTx(swap.connect(alice).lockEth(s.id, { value: VE + 1n, ...GAS })); break;
        case "redeem-wrong-secret":
          r = await tryTx(mirrorRedeemTx(s, s.redeemTxid!, rand32(), false)); break;
        case "forged-spv-redeem":
          r = await tryTx(swap.mirrorBtcRedeem(s.id, s.secret, s.ctx!.rawHex,
                rand32(), [], 0, GAS)); break;
        case "lock-wrong-script": {
          const junk = buildScript(ethers.sha256(rand32()), s.ctx!.cltv, s.ctx!.aKey, s.ctx!.bKey);
          const p = await proofOf(s.ctx!.fundTxid);
          r = await tryTx(swap.mirrorBtcLock(s.id, s.ctx!.rawHex, hx(junk), s.ctx!.vout,
                p.blockHashLE, p.proof, p.index, GAS)); break;
        }
        case "finalize-early":
        case "double-finalize":
          r = await tryTx(swap.connect(mallory).finalizeRedeem(s.id, GAS)); break;
        case "duplicate-propose":
          r = await tryTx(swap.propose(s.id, alice.address, bob.address, VE, VB,
                s.H, s.TE, s.TB, GAS)); break;
        case "cancel-late":
          r = await tryTx(swap.connect(mallory).cancelAtE0(s.id, GAS)); break;
        case "flagReorg-nonparty":
          r = await tryTx(swap.connect(mallory).flagReorg(s.id, GAS)); break;
        case "dispute-nonparty":
          r = await tryTx(swap.connect(mallory).openDispute(s.id, GAS)); break;
        case "reopen-dispute":
          r = await tryTx(swap.connect(alice).openDispute(s.id, GAS)); break;
        case "resolve-no-dispute":
          r = await tryTx(swap.connect(mallory).resolveDispute(s.id, GAS)); break;
        case "flagBtcReorg-canonical":
          r = await tryTx(swap.flagBtcReorg(s.id, GAS)); break;
        case "resolve-no-hold":
          r = await tryTx(swap.resolveBtcReorg(s.id, GAS)); break;
        case "hashlock-replay": {
          const id2 = rand32(); const now = await nowNode();
          await gasOf(swap.propose(id2, alice.address, bob.address, VE, VB, s.H,
                                   now + 100_000, now + 5_000));
          r = await tryTx(swap.connect(alice).lockEth(id2, { value: VE, ...GAS })); break;
        }
        default: r = { ok: true } as Fired;
      }
      fired++; bump(pick.cls, "attempts");
      if (!r.ok) { blocked++; bump(pick.cls, "blocked"); }
      else violations.push(`ALLOWED:${pick.kind}`);
      noise.push(`${pick.kind}:${r.ok ? "ALLOWED" : "blocked"}`);
    };

    let leaf: "redeem" | "refund" | "none" = "none";
    let spendMirrored = false;
    // Why a REAL Bitcoin spend failed to reach the mirror. Without this the */B1 rest
    // state is an unexplained bar: it must be possible to tell a protocol refusal from a
    // harness fault by reading the artifact.
    let spendMirrorReason = "";

    try {
      await shoot();                                   // probes fired at E0
      if (!badSetup) await gasOf(swap.connect(alice).lockEth(s.id, { value: VE }));
      if (doFund) {
        await fundHtlc(s, { where: "fuzz" });
        // Bury and relay the REAL funding block first, so the probe fired here at E1/B0
        // is refused on its CONTENT and not merely for want of a proof — this is the only
        // window in which the content-mismatch surface (mirrorBtcLock) is open at all.
        await mine(MIN_CONF);
        const p = await proofOf(s.ctx!.fundTxid);
        await submitHeadersFor(p);
        await shoot();                                 // probes fired at E1/B0
        await mirrorLock(s, p);                        // (A6), unconditionally, before T_E
      }
      await shoot();

      if (intent === "REORG" && !badSetup) {
        const who = rnd() < 0.5 ? alice : bob;
        await tryTx(swap.connect(who).flagReorg(s.id, GAS));
      }
      if (intent === "DISPUTE" && (await stateOf(s.id)).e === E.E2) {
        await gasOf(swap.connect(alice).openDispute(s.id));
      }

      // Which HTLC leaf really gets spent on Bitcoin. Both directions are exercised.
      leaf = !s.ctx ? "none" : intent === "REFUND" ? "refund" : (rnd() < 0.25 ? "refund" : "redeem");
      if (leaf === "redeem") {
        const t = await btcRedeem(s);
        if (liveness) {
          const r = await tryTx(mirrorRedeemTx(s, t));
          spendMirrored = r.ok; if (!r.ok) spendMirrorReason = r.reason || r.error;
        }
      } else if (leaf === "refund") {
        const t = await btcRefund(s);
        if (liveness) {
          const r = await tryTx(mirrorRefundTx(s, t));
          spendMirrored = r.ok; if (!r.ok) spendMirrorReason = r.reason || r.error;
        }
      }
      await shoot();
    } catch (e: any) {
      violations.push("HARNESS:forward path threw " +
        String(e?.shortMessage || e?.message || e).slice(0, 90));
    }

    // Drive to a terminal past every deadline, using only PERMISSIONLESS moves fired by a
    // NON-PARTY, so Alice's and Bob's balance deltas over this phase are the settlement
    // and nothing else. The move is chosen from the state instead of brute-forced, so a
    // run that cannot settle costs one rejected transaction rather than forty.
    await jumpTo(s.TE + 2 * REORG_WINDOW + 20);
    const led = await ledger(s);
    for (let step = 0; step < 6; step++) {
      const st = await stateOf(s.id);
      if (st.e === E.E4 || st.e === E.E5 || st.e === E.ES) break;
      const m =
        st.b === B.BR ? () => swap.connect(mallory).resolveBtcReorg(s.id, GAS) :
        st.e === E.ED ? () => swap.connect(mallory).resolveDispute(s.id, GAS) :
        st.e === E.ER ? () => swap.connect(mallory).reorgEscape(s.id, GAS) :
        st.e === E.E3 ? () => swap.connect(mallory).finalizeRedeem(s.id, GAS) :
                        () => swap.connect(mallory).refund(s.id, GAS);
      if (!(await tryTx(m())).ok) break;
    }
    {
      const st = await stateOf(s.id);
      await checkLedger(s, led, (st.e === E.E4 || st.e === E.E5) ? st.e : 0, violations);
    }
    // Probes fired ON THE TERMINAL, after the ledger has been checked, so a settled escrow
    // is attacked too. This is the only state in which the double-pay surface (a second
    // finalizeRedeem on an already-paid swap) exists at all; without it the class had no
    // applicable state anywhere in the fuzz tier.
    await shoot();

    // ---- verdict, read off Bitcoin and off Ethereum ----
    const st = await stateOf(s.id);
    const label = `${EN[st.e]}/${BN[st.b]}`;
    terminals[label] = (terminals[label] || 0) + 1;
    const truth = await btcTruth(s);

    if (st.e === E.E5 && truth.leaf === "redeem")
      violations.push("INV1:GRAB_BOTH(initiator: ETH refunded AND redeem leaf spent)");
    if (st.e === E.E4 && truth.leaf === "refund")
      violations.push("INV1:GRAB_BOTH(responder: ETH paid AND CLTV leaf spent)");
    const g = violations.some((v) => v.startsWith("INV1:"));

    if (st.e !== E.E4 && st.e !== E.E5 && st.e !== E.ES) {
      // C9 buys atomicity at the price of a LIVENESS stall, never a wrong settlement:
      // with no proof carried the escrow WAITS instead of paying the wrong party.
      violations.push(st.b === B.B1 || st.b === B.BR
        ? `AWAITING_EVIDENCE:${label}`
        : `LIVENESS:not settled at ${label} with evidence present`);
    }

    if (g) { grabBoth++;
      grabDetail.push({ run: i, terminal: label, intent, funded: doFund, leaf,
        spendMirrored, btcLeaf: truth.leaf, fundTxid: s.ctx?.fundTxid,
        redeemTxid: s.redeemTxid, refundTxid: s.refundTxid }); }
    viols += violations.length;

    runs.push({ run: i, intent, funded: doFund, lockMirrored: doFund,
      leaf, spendMirrored, spendMirrorReason, noise, terminal: label, e: EN[st.e], b: BN[st.b],
      btcExisted: truth.existed, btcSpent: truth.spent, btcLeaf: truth.leaf,
      grabBoth: g, violations });

    if ((i + 1) % 25 === 0 || i + 1 === n)
      console.log(`  fuzz ${i + 1}/${n}  grab-both=${grabBoth}  ` +
                  `noise ${blocked}/${fired} blocked, ${inapplicable} n/a  ` +
                  `btc h=${await rpc.getBlockCount()}`);
  }

  return { runs, terminals, cat, fired, blocked, inapplicable, grabBoth, viols,
           grabDetail, evidenceExits };
}

// ============================================================================ main
async function main() {
  const signers = await ethers.getSigners();
  [deployer, alice, bob, mallory] = signers;

  mirror = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  await mirror.waitForDeployment();
  swap = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  await swap.waitForDeployment();
  swapAddr = await swap.getAddress();
  setErrorInterfaces([swap.interface, mirror.interface]);

  const { startHeight } = await initRealBtc(mirror);
  const info = await rpc.call<any>("getblockchaininfo", [], false);
  VE = ethers.parseEther(ethSwapAmount);
  VB = Math.round(btcSwapAmount * 1e8);
  console.log(`bitcoind: chain=${info.chain} height=${info.blocks}`);
  console.log(`swap @ ${swapAddr}  mirror @ ${await mirror.getAddress()}  minConf=${MIN_CONF}`);
  console.log(`FUZZ=${FUZZ}, REPEATS=${REPEATS}, vE=${ethSwapAmount} ETH, vB=${VB} sats`);
  console.log(`(A6) enforced in every execution: every funded HTLC is mirrored before T_E\n`);

  const t0 = Date.now();
  console.log("== M4  directed battery (real Bitcoin) ==");
  await runBattery();
  const batHeld = battery.filter((r) => r.held).length;
  console.log(`  battery: ${batHeld}/${battery.length} held`);
  for (const r of battery) if (!r.held)
    console.log(`   FAILED ${r.id} ${r.category}: ${r.description} [${r.reason}]`);
  console.log(`  properties: ${properties.filter((r) => r.held).length}/${properties.length} held`);
  for (const r of properties) if (!r.held)
    console.log(`   FAILED ${r.id} ${r.category}: ${r.description} [${r.reason}]`);

  console.log(`\n== M4b targeted repeats (${REPEATS} per class) ==`);
  await runTargeted();
  await runTargetedProperties();
  const propHeld = properties.filter((r) => r.held).length;
  console.log(`  attack repeats: ${targeted.filter((t) => t.blocked).length}/${targeted.length} blocked`);
  console.log(`  property probes total: ${propHeld}/${properties.length} held`);

  console.log(`\n== M5 randomised fuzz, N=${FUZZ}, (A6) enforced ==`);
  const F = await fuzz(FUZZ);

  // ---------------- per-class coverage: attempts / blocked / inapplicable ----------
  type Cov = {
    kind: "attack" | "property"; group: string | null;
    battery: { n: number; blocked: number; held: number };
    targeted: { n: number; blocked: number; held: number };
    fuzz: { attempts: number; blocked: number; inapplicable: number };
    attempts: number; blocked: number; inapplicable: number; held: number; driven: boolean;
  };
  const coverage: Record<string, Cov> = {};
  const cov = (c: string): Cov => (coverage[c] ??= {
    kind: isAttack(c) ? "attack" : "property", group: ATTACK_GROUP[c] ?? null,
    battery: { n: 0, blocked: 0, held: 0 }, targeted: { n: 0, blocked: 0, held: 0 },
    fuzz: { attempts: 0, blocked: 0, inapplicable: 0 },
    attempts: 0, blocked: 0, inapplicable: 0, held: 0, driven: false,
  });
  for (const c of [...ATTACK_CLASSES, ...PROPERTY_CLASSES]) cov(c);

  for (const r of battery) {
    const v = cov(r.category);
    v.battery.n++; if (r.blocked) v.battery.blocked++; if (r.held) v.battery.held++;
    if (r.applicable) { v.attempts++; if (r.blocked) v.blocked++; } else v.inapplicable++;
    if (r.held) v.held++;
  }
  for (const r of properties) {
    const v = cov(r.category);
    v.battery.n++; if (r.held) v.battery.held++;
    v.attempts++; if (r.held) v.held++;
  }
  for (const t of targeted) {
    const v = cov(t.cls);
    v.targeted.n++; if (t.blocked) { v.targeted.blocked++; v.targeted.held++; }
    if (t.applicable) { v.attempts++; if (t.blocked) { v.blocked++; v.held++; } }
    else v.inapplicable++;
  }
  for (const [c, x] of Object.entries(F.cat)) {
    const v = cov(c);
    v.fuzz.attempts += x.attempts; v.fuzz.blocked += x.blocked;
    v.fuzz.inapplicable += x.inapplicable;
    v.attempts += x.attempts; v.blocked += x.blocked; v.inapplicable += x.inapplicable;
    v.held += x.blocked;
  }
  for (const v of Object.values(coverage)) v.driven = v.attempts > 0;
  const classesNotDriven = Object.entries(coverage).filter(([, v]) => !v.driven).map(([c]) => c);
  const v2NotDriven = V2_CLASSES.filter((c) => !coverage[c]?.driven);

  // ---------------- (A6) audit: measured, not asserted --------------------------------
  // Every real HTLC funded during the campaign is in htlcLedger. (A6) is in scope for an
  // HTLC that is both CONFORMING (a mirrorBtcLock could accept it) and ESCROW-BACKED (the
  // swap actually holds v_E). For those, and only those, the lock must have been mirrored
  // before T_E. An HTLC on a swap that never escrowed anything has no counterparty funds
  // to pair against, which is the whole reason (A6) exists.
  const conforming = htlcLedger.filter((h) => h.conforming);
  const inScope = conforming.filter((h) => h.escrowFunded);
  const a6Misses = inScope.filter((h) => !h.lockMirrored || h.mirroredBeforeTE === false);
  const a6Audit = {
    htlcsFunded: htlcLedger.length,
    conforming: conforming.length,
    inScope: inScope.length,
    outOfScopeNoEscrow: conforming.length - inScope.length,
    outOfScopeDetail: conforming.filter((h) => !h.escrowFunded).slice(0, 10),
    nonConforming: htlcLedger.length - conforming.length,
    nonConformingNote:
      "HTLCs funded with contents that disagree with the swap terms (wrong amount, foreign " +
      "hashlock). mirrorBtcLock can never accept one, so (A6) does not apply to them; " +
      "refusing them is the content-mismatch defence being measured.",
    mirroredBeforeTE: inScope.filter((h) => h.lockMirrored && h.mirroredBeforeTE).length,
    misses: a6Misses.length,
    missDetail: a6Misses.slice(0, 20),
    holds: a6Misses.length === 0,
  };
  console.log(`\n== (A6) audit ==\n  ${a6Audit.inScope} in-scope HTLCs (conforming + ` +
    `escrow-backed), ${a6Audit.mirroredBeforeTE} mirrored before T_E, ` +
    `${a6Audit.misses} misses  [${a6Audit.nonConforming} non-conforming, ` +
    `${a6Audit.outOfScopeNoEscrow} with no escrow: (A6) n/a]`);
  if (!a6Audit.holds) console.log("  *** (A6) DID NOT HOLD:", JSON.stringify(a6Misses.slice(0, 5)));

  // ------- attacksByClass: adversarial transactions BLOCKED, per attack class -------
  const blk: Record<string, number> = {};
  const att: Record<string, number> = {};
  const napp: Record<string, number> = {};
  for (const c of ATTACK_CLASSES) {
    blk[c] = coverage[c].blocked;
    att[c] = coverage[c].attempts;
    napp[c] = coverage[c].inapplicable;
  }
  const attackTotal = Object.values(att).reduce((a, b) => a + b, 0);
  const blockedTotal = Object.values(blk).reduce((a, b) => a + b, 0);

  console.log("\n== per-class coverage (attempts / blocked / inapplicable) ==");
  for (const c of [...ATTACK_CLASSES, ...PROPERTY_CLASSES]) {
    const v = coverage[c];
    console.log(`  ${c.padEnd(17)} ${v.kind.padEnd(8)} attempts=${String(v.attempts).padStart(5)}` +
      `  blocked=${String(v.blocked).padStart(5)}  n/a=${String(v.inapplicable).padStart(4)}` +
      `  held=${String(v.held).padStart(5)}${v.driven ? "" : "   *** NOT DRIVEN"}`);
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    network: {
      evm: "hardhat localhost :8546",
      btc: `bitcoin core regtest :18453 (height ${info.blocks} at start)`,
    },
    contract: swapAddr,
    mirror: await mirror.getAddress(),
    params: { minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW,
              cltvOffsetBlocks: CLTV_OFFSET, seed: `0x${SEED.toString(16)}`,
              fuzzRuns: FUZZ, repeatsPerClass: REPEATS },
    // Configuration note for reproducibility, not a finding.
    a6Enforced: true,
    a6Note: "(A6): whenever the responder funds a Bitcoin HTLC the lock is mirrored on " +
            "Ethereum before T_E. Enforced in every execution of this campaign.",
    a6Audit,
    battery: {
      total: battery.length, held: batHeld, blocked: battery.filter((r) => r.blocked).length,
      minedReverted: battery.filter((r) => r.minedReverted).length,
      byCategory: battery.reduce<Record<string, { n: number; held: number }>>((m, r) => {
        (m[r.category] ??= { n: 0, held: 0 }).n++; if (r.held) m[r.category].held++; return m;
      }, {}),
    },
    properties: {
      total: properties.length, held: propHeld,
      byCategory: properties.reduce<Record<string, { n: number; held: number }>>((m, r) => {
        (m[r.category] ??= { n: 0, held: 0 }).n++; if (r.held) m[r.category].held++; return m;
      }, {}),
    },
    targeted: {
      total: targeted.length, blocked: targeted.filter((t) => t.blocked).length,
      repeatsPerClass: REPEATS,
      byCategory: targeted.reduce<Record<string, { n: number; blocked: number }>>((m, t) => {
        (m[t.cls] ??= { n: 0, blocked: 0 }).n++; if (t.blocked) m[t.cls].blocked++; return m;
      }, {}),
    },
    fuzz: {
      runs: F.runs.length,
      terminalHistogram: F.terminals,
      totalNoiseAttempts: F.fired,
      totalNoiseBlocked: F.blocked,
      totalNoiseInapplicable: F.inapplicable,
      noiseBlockRate: F.fired ? +(F.blocked / F.fired).toFixed(6) : 1,
      grabBothRuns: F.grabBoth,
      invariantViolations: F.runs.reduce(
        (n, r) => n + r.violations.filter((v) => v.startsWith("INV")).length, 0),
      awaitingEvidenceRuns: F.runs.filter((r) =>
        r.violations.some((v) => v.startsWith("AWAITING_EVIDENCE"))).length,
      livenessDefects: F.runs.filter((r) =>
        r.violations.some((v) => v.startsWith("LIVENESS"))).length,
      harnessFaults: F.runs.filter((r) =>
        r.violations.some((v) => v.startsWith("HARNESS"))).length,
      evidenceExits: F.evidenceExits,
      catBlocked: F.cat,
      grabBothDetail: F.grabDetail,
    },
    coverage,
    classesNotDriven,
    v2ClassesNotDriven: v2NotDriven,
    attacksByClass: blk,
    attackAttemptsByClass: att,
    attackInapplicableByClass: napp,
    attackClasses: ATTACK_CLASSES.length,
    attackTotal,
    attackBlockedTotal: blockedTotal,
    attackBlockRate: attackTotal ? +(blockedTotal / attackTotal).toFixed(6) : 1,
    classGroup: ATTACK_GROUP,
    propertyClasses: PROPERTY_CLASSES,
    v2Classes: V2_CLASSES,
    btcStartHeight: startHeight,
    btcEndHeight: await rpc.getBlockCount(),
    btcWork,
    wallClockSeconds: Math.round((Date.now() - t0) / 10) / 100,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({
    summary, battery, properties,
    targeted: summary.targeted.byCategory, targetedRows: targeted,
    fuzz: F.runs,
  }, null, 2));

  console.log("\n==== ATOMICITY STRESS SUMMARY ====");
  console.log(JSON.stringify({ ...summary,
    fuzz: { ...summary.fuzz, grabBothDetail: `${F.grabDetail.length} entries` } }, null, 2));
  if (classesNotDriven.length) console.log("\n*** CLASSES NOT DRIVEN:", classesNotDriven.join(", "));
  console.log(`\nwrote ${OUT}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
