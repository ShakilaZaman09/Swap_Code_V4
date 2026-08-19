/**
 * Q4b — THROUGHPUT UNDER ATTACK (V4).  "What does honest capacity cost while a share of
 * the transaction stream is adversarial?"
 *
 * ===========================================================================
 *  THE QUESTION
 * ===========================================================================
 * scripts/atomicityStress.ts proves that thirteen classes of attack are REJECTED
 * ON-CHAIN.  It says nothing about what those rejections cost the honest users who are
 * sharing the chain, the shared SPV relay (BTCMirror) and the shared collision guard
 * (SwapStateMachineV2.hashlockActive) with the attacker.  A rejection that is free for
 * the attacker and expensive for everyone else is a denial-of-service surface even
 * though every invariant holds.
 *
 * This script runs K honest swaps end-to-end (E0 -> E1 -> E2 -> E3 -> E4) while a
 * configurable SHARE of the transaction stream inside the same timed window, the same
 * pending pool and the same EVM blocks is adversarial traffic that MUST be rejected.
 * The share is swept over 0, 10, 25 and 50 percent.
 *
 *   share s  =>  A adversarial transactions such that  A / (A + 5K) = s
 *                (the honest lifecycle is exactly 5 transactions per swap)
 *
 * ===========================================================================
 *  THE ATTACKS ARE NOT NEW
 * ===========================================================================
 * Every adversarial transaction here is one of the attack constructions already driven
 * and already shown to be refused by scripts/atomicityStress.ts.  Nothing is invented:
 * all thirteen ATTACK classes of that catalogue are driven, using the same contract
 * entry, the same illegal argument and the same illegal sender.
 *
 *   grab-both        refund() on a swap whose BTC redeem is already mirrored (E3/B2)
 *   double-pay       finalizeRedeem() on a swap whose escrow already settled (E4)
 *   replay           lockEth() on a second swap carrying a LIVE hashlock (C7)
 *   forged-secret    mirrorBtcRedeem() with a wrong preimage
 *   forged-spv       mirrorBtcLock() against a block the relay never saw
 *   content-mismatch mirrorBtcLock() with a witness script from a different HTLC
 *   forged-reorg     flagBtcReorg() while the proof block is still canonical
 *   access-control   lockEth() by a non-initiator
 *   griefing         flagReorg() / openDispute() by a non-party
 *   dispute-abuse    resolveDispute() with no dispute open
 *   mistiming        refund() before T_E with no evidence naming the initiator
 *   ordering         finalizeRedeem() from E2, skipping the redeem mirror
 *   value-tamper     lockEth() with v_E + 1 wei
 *
 * EVERY ONE OF THEM IS FIRED WITH AN EXPLICIT GAS LIMIT, exactly as in atomicityStress,
 * so it is really BROADCAST AND MINED instead of being turned away by eth_estimateGas.
 * "Rejected" is therefore a receipt with status 0 read out of a block — a fact, not a
 * prediction — and the gas it burned is the attacker's real bill.
 *
 * ===========================================================================
 *  WHY NO ATTACK CAN PERTURB AN HONEST SWAP, BY CONSTRUCTION
 * ===========================================================================
 * The adversarial transactions are interleaved into the honest phases, so at the moment
 * one is MINED the honest swap it targets may be in any of the states that phase can
 * produce.  Each probe is therefore chosen so that the contract refuses it in EVERY
 * state reachable inside the window, never merely in the state it was aimed at:
 *
 *   lockEth by a non-initiator      NotAlice at E0, NotState at E1..E4
 *   flagReorg / openDispute         NotParty first, in every state
 *   refund (t < T_E)                BeforeTE at E1/B0 and E2/B1, NotState at E0/E3/E4
 *   mirrorBtcLock (forged / junk)   SpvInvalid or NotHtlcOutput at E1/B0, NotState else
 *   mirrorBtcRedeem (wrong secret)  BadSecret at E2/B1, NotState else
 *   flagBtcReorg                    StillCanonical at B1/B2, NotState at B0 and E4/E5
 *   resolveDispute                  NotState whenever no dispute is open
 *
 * That is the HONEST-TARGETED group, and it is the group a referee cares about: it aims
 * at the victims themselves and therefore at the SHARED state — the honest swaps' storage
 * slots, the shared hashlockActive guard, and the shared BTCMirror relay.  Its weakness
 * as EVIDENCE is that an honest swap is MOVING while the phase is mined, so the guard
 * that fires is usually the state guard rather than the deep content check.
 *
 * A second, PARKED-TARGETED group therefore runs alongside it, aimed at adversary swaps
 * FROZEN in the exact state in which each class's own deep guard must fire: E1/B0 for the
 * two mirrorBtcLock forgeries, E2/B1 for the redeem forgery / the premature refund / the
 * false Bitcoin reorg / the dispute abuse / the ordering violation, E3/B2 for grab-both,
 * E4 for double-pay, E0 for the value tamper and the access-control violation.  Because
 * every probe reverts, those states are immutable for the whole run — which the script
 * re-checks after every arm — so their refusals are deterministic, and the decoded revert
 * is the deep guard itself: BTCMirror's "unknown block", NotHtlcOutput, BadSecret,
 * BeforeTE, StillCanonical, BadValue, HashlockBusy.
 *
 * `replay` is the one probe with a phase restriction, and the restriction is what makes
 * it an attack rather than a legal action: hashlockActive[H] is set by the honest
 * lockEth in phase 2 and RELEASED by the honest settlement in phase 5, so the duplicate
 * lockEth is fired in phases 3 and 4 only.  Outside that interval the same transaction
 * would be legitimate and would succeed, which is not the thing being measured.  It is
 * aimed at an HONEST swap's hashlock, so it attacks the shared collision guard directly.
 *
 * The parked cohort exists in EVERY arm INCLUDING the 0 % baseline, so the arms differ
 * only in the adversarial TRAFFIC, never in the size or shape of contract state.
 *
 * WHICH GUARD REFUSED IT is not taken on trust either: one rejected transaction per probe
 * per arm is replayed with eth_call against the state of the block BEFORE the one that
 * mined it, and the revert data is decoded against both contract ABIs.  A status-0 count
 * alone cannot tell "the contract refused it on the guard this class probes" from "the
 * transaction ran out of gas"; the decoded reason can, and the out-of-gas count is
 * reported separately as well.
 *
 * ===========================================================================
 *  WHAT IS TIMED
 * ===========================================================================
 *   t0
 *     1. K x propose          [deployer]  + attacks  [8 attacker accounts]
 *     2. K x lockEth          [alice]     + attacks
 *     3. K x mirrorBtcLock    [deployer]  + attacks
 *     4. K x mirrorBtcRedeem  [deployer]  + attacks
 *     5. K x finalizeRedeem   [deployer]  + attacks
 *   execMs = now - t0
 *
 * Auto-mine is OFF.  A phase submits honest and adversarial transactions INTERLEAVED
 * into one pending pool with explicit sequential nonces through a POOL-wide worker pool,
 * then drains (evm_mine until a block comes back empty), so block production is inside
 * the window and receipt collection is outside it.
 *
 * DELIBERATE DEVIATIONS, each recorded in the output JSON:
 *   1. Block gas limit pinned to 30,000,000 — MAINNET's limit, not Hardhat's default
 *      60,000,000 — so "blocks consumed" and "honest share of block gas" are quantities
 *      a referee can map onto Ethereum.  Re-applied after every hardhat_reset.
 *   2. EIP-1559 base fee pinned to 0 and maxFeePerGas / maxPriorityFeePerGas pinned on
 *      every transaction, so nothing is evicted on fee grounds and no eth_getFeeData
 *      round trip sits in the window.  Capacity is what is being measured, not the fee
 *      market.  A side effect is that the ETH cost of gas is zero, which makes the
 *      settlement audit below exact rather than approximate.
 *   3. BTCMirror header submission is OUTSIDE the window in every arm (the parked
 *      cohort must be established during setup, which needs the headers relayed first).
 *      It is a constant 5 transactions independent of K and of the share, so it shifts
 *      every arm by the same constant.  Absolute latency here is therefore NOT the same
 *      quantity as concurrent_runs.json's execMs; only BETWEEN-ARM differences are.
 *   4. eth_estimateGas is left ON for honest transactions, exactly as in
 *      benchmarkConcurrent.ts, so the honest submit-side cost stays comparable.
 *      Adversarial transactions cannot use it (they revert) and carry a pinned gas
 *      limit.  That limit is CALIBRATED, not guessed: a discarded pass at 50 % share
 *      with atomicityStress's own 3,000,000 limit measures what each probe really burns,
 *      and the limit is then set to 1.30x the worst case seen for that (class, contract
 *      entry).  A rational attacker sets his limit at his transaction's true cost, so
 *      this models the attacker at his most block-space-efficient rather than handicapping
 *      him with an oversized reservation.  The number of adversarial transactions that
 *      nonetheless ran out of gas is reported, and is the check that the limits never bound.
 *
 * ===========================================================================
 *  THE SAFETY ORACLE (must be 0, or the run is a finding)
 * ===========================================================================
 *   honestFailed        an honest transaction mined with status 0, or an honest swap not
 *                       ending in E4/B2
 *   wrongSettlement     an honest swap that settled to the INITIATOR (E5) or was
 *                       rejected (ES), plus an exact wei-level ETH audit over the window:
 *                       the responder's balance rises by exactly K*v_E, the initiator's
 *                       falls by exactly K*v_E, the escrow's NET delta is exactly 0
 *                       (K deposits in, K payouts out) and it still holds exactly the
 *                       parked cohort's deposits, owed(alice) == owed(bob) == 0, and no
 *                       attacker account gains a single wei
 *   attackAccepted      an adversarial transaction mined with status 1
 *   parkedCohortMoved   any frozen adversary swap that changed state
 *
 * ===========================================================================
 *  THE ECONOMIC RESULT
 * ===========================================================================
 * The number a referee wants is what it costs an attacker to degrade honest throughput,
 * and whether the design gives him LEVERAGE.  Two quantities answer it:
 *
 *   amplification   (total window gas at share s - at share 0) / attacker gas at share s.
 *                   1.000 means the adversarial transactions added exactly their own gas
 *                   and created no extra honest work — no leverage.  Anything above 1 is
 *                   honest work manufactured by the attacker, and would be a real defect.
 *   gas per 1 %     attacker gas burned per percentage point of honest throughput lost,
 *                   PAIRED within repetition (arms of a repetition share a machine state
 *                   and a Bitcoin pool and run seconds apart, so the within-repetition
 *                   ratio removes the run-to-run drift that dominates a bare wall-clock
 *                   throughput number).
 *
 * Note that a 50 % share of the TRANSACTION stream is far less than 50 % of the GAS:
 * rejected transactions are refused early and cost ~25-70 k, against ~91 k for the average
 * honest lifecycle transaction.  The honest share of block gas, and therefore the honest
 * capacity, is reported against both.
 *
 * ===========================================================================
 *  REALITY
 * ===========================================================================
 * Every Bitcoin artefact is real.  P2WSH HTLCs are funded by the live regtest bitcoind,
 * the redeem leaves are really spent with signatures Core validates against
 * OP_SHA256 <H>, the spends confirm in real blocks, the chain is really extended until
 * both blocks are buried under minConf, and the inclusion proofs are Merkle paths read
 * out of those blocks.  The forged-spv and content-mismatch probes are forgeries built
 * ON TOP of those real proofs.  There is no BtcSimNode and no fixture in this file.
 *
 * The one harness artefact that must be labelled wherever it appears: btcPrepMs.  The
 * HTLCs are funded SEQUENTIALLY from ONE wallet whose UTXO set fragments as it goes.
 * That is a property of the measurement rig, not of the protocol, and it is untimed.
 *
 * Out: Final_Result_For_Paper/Scalability/adversarial_load.json
 *      (APPEND=1 merges this LABEL's experiment into the file, replacing any earlier one
 *       with the same label, so several K levels live side by side)
 * Verify: python3 Final_Result_For_Paper/Scalability/verify_adversarial.py
 *      re-derives every headline number from the raw per-repetition records alone.
 *
 * Run (primary sweep):
 *   BTC_RPC_URL=http://127.0.0.1:18453 K=100 REPS=12 LABEL=K100_main \
 *     npx hardhat run scripts/benchmarkAdversarial.ts
 * Run (block-limited: K large enough that a phase overflows a 30 M gas block):
 *   BTC_RPC_URL=http://127.0.0.1:18453 K=400 REPS=6 POOL_REUSE=6 APPEND=1 \
 *     LABEL=K400_blocklimited npx hardhat run scripts/benchmarkAdversarial.ts
 * Smoke:
 *   K=12 REPS=2 SHARES=0,0.5 PARK_E1=4 PARK_E2=4 PARK_E3=4 PARK_E4=4 N_ATT=4 \
 *     npx hardhat run scripts/benchmarkAdversarial.ts
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import * as bitcoin from "bitcoinjs-lib";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof, MerkleProof } from "../src/btc/merkle";
import { IBtcRpc } from "../src/btc/iface";
import {
  rpc, strip, hx, newSecret, buildScript,
  MIN_CONF, MIN_MARGIN, REORG_WINDOW, FEE_SATS,
} from "./realBtc";
import { btcRpcConfig } from "../src/config";

// ------------------------------------------------------------------ knobs
const K      = parseInt(process.env.K || "100", 10);          // honest swaps per arm
const REPS   = parseInt(process.env.REPS || "12", 10);        // independent repetitions
const POOL   = parseInt(process.env.POOL || "64", 10);        // in-flight submission width
/** Adversarial SHARE OF THE TRANSACTION STREAM. 0 is the baseline arm and must be present. */
const SHARES = (process.env.SHARES || "0,0.10,0.25,0.50")
  .split(",").map((x) => parseFloat(x.trim()));
/** Mainnet Ethereum block gas limit — the point of pinning it is comparability. */
const BLOCK_GAS_LIMIT = parseInt(process.env.BLOCK_GAS_LIMIT || "30000000", 10);
/** Mainnet slot time, used ONLY to turn swaps/block into swaps/second (DERIVED). */
const ETH_SLOT_SECONDS = Number(process.env.ETH_SLOT_SECONDS || 12);
/** Parked adversary cohort sizes (each E1/E2/E3/E4 member consumes one real HTLC). */
const PARK_E1 = parseInt(process.env.PARK_E1 || "8", 10);
const PARK_E2 = parseInt(process.env.PARK_E2 || "8", 10);
const PARK_E3 = parseInt(process.env.PARK_E3 || "8", 10);
const PARK_E4 = parseInt(process.env.PARK_E4 || "8", 10);
/** Attacker accounts. More accounts = fewer head-of-line nonce queues on the attack side. */
const N_ATT  = parseInt(process.env.N_ATT || "8", 10);
/** How many repetitions share one pool of real Bitcoin HTLCs (the pool is an INPUT). */
const POOL_REUSE = parseInt(process.env.POOL_REUSE || "1", 10);
/** Host-level pause guard: flagged, never silently averaged in, never auto-discarded. */
const STALL_MS = parseInt(process.env.STALL_MS || "10000", 10);
const LABEL  = process.env.LABEL || `K${K}`;
const OUT    = process.env.OUTJSON || "Final_Result_For_Paper/Scalability/adversarial_load.json";
/** Equivalence margin for the honest gas/swap TOST, as a fraction of the baseline. */
const EQ_GAS = parseFloat(process.env.EQ_GAS || "0.01");
const EQ_LAT = parseFloat(process.env.EQ_LAT || "0.05");
/**
 * PIN_HONEST_GAS=1 pins the honest transactions' gas limits from a measured calibration
 * instead of letting eth_estimateGas choose them.  Needed ONLY for the block-limited
 * configuration, and for one reason:
 *
 *   A block builder packs by tx.gasLimit, but a block's gasUsed is the actual burn.
 *   Hardhat's eth_estimateGas hands these calls a limit about 2.26x what they use, so a
 *   30,000,000-gas block reaches its LIMIT at only ~13,300,000 gas USED. The adversarial
 *   transactions, whose limits are calibrated tight, then pack far more efficiently than
 *   the honest ones -- an artefact of the harness that flatters the attacker and has
 *   nothing to do with the protocol.
 *
 * With this on, both sides are packed by the same rule (measured worst case x1.30) and a
 * full block really is ~30,000,000 gas of work. It is OFF by default so the primary sweep
 * keeps eth_estimateGas ON exactly as benchmarkConcurrent.ts does.
 */
const PIN_HONEST_GAS = process.env.PIN_HONEST_GAS === "1";
const GAS_HEADROOM = parseFloat(process.env.GAS_HEADROOM || "1.30");

const AMOUNT_BTC = 0.001;
const AMOUNT_SATS = Math.round(AMOUNT_BTC * 1e8);
/** Fees pinned: no fee market inside a capacity measurement (deviation 2). */
const FEE = { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n };

/** Real Bitcoin work performed by this script, reported in the output file. */
const btcWork = { p2wshFunded: 0, redeemLeafSpent: 0, blocksMined: 0, merkleProofs: 0 };

/** Deterministic forgeries — fixed, so attacker calldata is identical across arms/reps. */
const FORGED_BLOCK  = ethers.keccak256(ethers.toUtf8Bytes("Q4b:block-the-relay-never-saw"));
const FORGED_SECRET = ethers.keccak256(ethers.toUtf8Bytes("Q4b:not-the-preimage"));

// =================================================================== statistics
// Regularised incomplete beta -> Student-t CDF -> paired-t CI / p / TOST.
// Identical implementation to scripts/benchmarkIsolation.ts, so Q4a and Q4b are analysed
// with the same estimator and the two sections' numbers are directly comparable.

function lnGamma(x: number): number {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091,
             -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}
function betacf(a: number, b: number, x: number): number {
  const FPMIN = 1e-300, EPS = 3e-16;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - qab * x / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c; h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}
function betai(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? bt * betacf(a, b, x) / a : 1 - bt * betacf(b, a, 1 - x) / b;
}
function tCdf(t: number, df: number): number {
  const p = 0.5 * betai(df / 2, 0.5, df / (df + t * t));
  return t > 0 ? 1 - p : p;
}
function tInv(q: number, df: number): number {
  let lo = -300, hi = 300;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (tCdf(mid, df) < q) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
/** Sub-millisecond wall clock: the timed window is only a few hundred ms. */
const now = () => performance.now();

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
function sd(a: number[]): number {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1));
}
const r4 = (x: number) => (Number.isFinite(x) ? +x.toFixed(4) : null);

function summarise(a: number[]) {
  const n = a.length, m = mean(a), s = sd(a);
  if (n < 2) return { n, mean: r4(m), sd: 0, ci95: null as any, halfWidth: null as any };
  const hw = tInv(0.975, n - 1) * s / Math.sqrt(n);
  return { n, mean: r4(m), sd: r4(s), ci95: [r4(m - hw), r4(m + hw)], halfWidth: r4(hw) };
}

/** Paired difference arm - baseline, 95 % CI, paired-t p, and a TOST equivalence verdict. */
function pairedDelta(armVals: number[], baseVals: number[], margin: number) {
  const d = armVals.map((v, i) => v - baseVals[i]);
  const n = d.length, m = mean(d), s = sd(d);
  if (d.every((x) => x === 0)) {
    return { n, meanDelta: 0, sdDelta: 0, ci95: [0, 0], p: 1, exactlyZero: true,
             significant: false, equivalenceMargin: r4(margin), equivalent: margin > 0,
             tostP: 0, maxAbsDelta: 0 };
  }
  if (n < 2 || s === 0) {
    return { n, meanDelta: r4(m), sdDelta: 0, ci95: null as any, p: null as any,
             exactlyZero: false, significant: null as any, equivalenceMargin: r4(margin),
             equivalent: null as any, tostP: null as any,
             maxAbsDelta: r4(Math.max(...d.map(Math.abs))) };
  }
  const df = n - 1, se = s / Math.sqrt(n);
  const hw95 = tInv(0.975, df) * se;
  const p = 2 * (1 - tCdf(Math.abs(m / se), df));
  const p1 = 1 - tCdf((m + margin) / se, df);
  const p2 = tCdf((m - margin) / se, df);
  const tostP = Math.max(p1, p2);
  return { n, meanDelta: r4(m), sdDelta: r4(s), ci95: [r4(m - hw95), r4(m + hw95)],
           p: r4(p), exactlyZero: false, significant: p < 0.05,
           equivalenceMargin: r4(margin), equivalent: tostP < 0.05, tostP: r4(tostP),
           maxAbsDelta: r4(Math.max(...d.map(Math.abs))) };
}

/** Holm-Bonferroni (FWER) and Benjamini-Hochberg (FDR); a result is called only if it survives. */
function multipleComparison(tests: { name: string; p: number }[]) {
  const m = tests.length;
  const idx = tests.map((_t, i) => i).sort((a, b) => tests[a].p - tests[b].p);
  const holm = new Array(m).fill(0), bh = new Array(m).fill(0);
  let running = 0;
  idx.forEach((i, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * tests[i].p));
    holm[i] = running;
  });
  running = 1;
  for (let rank = m - 1; rank >= 0; rank--) {
    const i = idx[rank];
    running = Math.min(running, Math.min(1, (m / (rank + 1)) * tests[i].p));
    bh[i] = running;
  }
  return tests.map((t, i) => ({ name: t.name, p: r4(t.p), pHolm: r4(holm[i]), pBH: r4(bh[i]),
                                significantHolm: holm[i] < 0.05, significantBH: bh[i] < 0.05 }));
}

// =================================================================== helpers

async function mapPool<TItem, TRes>(
  items: TItem[], limit: number, fn: (it: TItem, i: number) => Promise<TRes>
): Promise<TRes[]> {
  const results = new Array<TRes>(items.length); let idx = 0;
  async function worker() { while (idx < items.length) { const i = idx++; results[i] = await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled<T>(arr: T[], rnd: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Memoise the read-only block/header fetches buildMerkleProof repeats per proof. */
function cachingRpc(base: IBtcRpc): IBtcRpc {
  const memo = new Map<string, Promise<any>>();
  const once = (k: string, f: () => Promise<any>) => {
    let p = memo.get(k);
    if (!p) { p = f(); memo.set(k, p); }
    return p;
  };
  return {
    ...base,
    call: (m: string, p?: any[], w?: boolean) => base.call(m, p, w),
    getBlockCount: () => base.getBlockCount(),
    getNewAddress: (l?: string) => base.getNewAddress(l),
    getBlockHash: (h: number) => base.getBlockHash(h),
    getBlock: (h: string, v = 1) => once(`b:${h}:${v}`, () => base.getBlock(h, v)),
    getBlockHeader: (h: string, v = false) => once(`h:${h}:${v}`, () => base.getBlockHeader(h, v)),
    sendToAddress: (a: string, n: number) => base.sendToAddress(a, n),
    getRawTransaction: (t: string, v?: boolean, b?: string) => base.getRawTransaction(t, v, b),
    decodeRawTransaction: (h: string) => base.decodeRawTransaction(h),
    sendRawTransaction: (h: string) => base.sendRawTransaction(h),
    generateToAddress: (n: number, a: string) => base.generateToAddress(n, a),
    getTransaction: (t: string) => base.getTransaction(t),
  };
}

/**
 * Fund a P2WSH HTLC from the regtest wallet and BROADCAST WITHOUT MINING, so the whole
 * pool confirms in ONE block and one relayed header covers every inclusion proof.
 * `minconf: 1` keeps coin selection on confirmed outputs so a large pool does not become
 * one unconfirmed cluster and trip Core's mempool cluster limit.
 */
async function fundHtlcBatched(htlcAddress: string): Promise<{ txid: string; signedHex: string }> {
  const raw = await rpc.call<string>("createrawtransaction",
    [[], [{ [htlcAddress]: AMOUNT_BTC }]], false);
  const funded = await rpc.call<any>("fundrawtransaction",
    [raw, { lockUnspents: false, fee_rate: 5, minconf: 1 }]);
  const signed = await rpc.call<any>("signrawtransactionwithwallet", [funded.hex]);
  const txid = await rpc.sendRawTransaction(signed.hex);
  btcWork.p2wshFunded++;
  return { txid, signedHex: signed.hex };
}

function voutOf(signedHex: string, scriptPubKey: Buffer): { vout: number; valueSats: number } {
  const tx = bitcoin.Transaction.fromHex(signedHex);
  for (let i = 0; i < tx.outs.length; i++) {
    if (Buffer.from(tx.outs[i].script).equals(scriptPubKey)) {
      return { vout: i, valueSats: Number(tx.outs[i].value) };
    }
  }
  throw new Error("HTLC output not found in funding tx");
}

// =================================================================== BTC pool

type Prepped = {
  secret: string; hashlock: string;
  script: Buffer; scriptHex: string; scriptPubKey: Buffer; address: string; cltv: number;
  fundTxid: string; fundRaw: string; vout: number; valueSats: number;
  redeemTxid: string; redeemRaw: string;
  lockProof: MerkleProof; redeemProof: MerkleProof;
};
type BtcPool = {
  swaps: Prepped[]; lockHeight: number; redeemHeight: number;
  headers: { header: string; height: number }[]; prepMs: number;
};

/** One pool of P real HTLCs: all funded in one real block, all redeemed in the next. */
async function buildBtcPool(P: number, mineAddr: string): Promise<BtcPool> {
  const t0 = Date.now();
  const cached = cachingRpc(rpc);
  const tip = await rpc.getBlockCount();

  const base = [] as any[];
  for (let i = 0; i < P; i++) {
    const { secret, hashlock } = newSecret();
    const aKey = htlc.makeKeyPair(), bKey = htlc.makeKeyPair();
    const cltv = tip + 50;
    const script = buildScript(hashlock, cltv, aKey, bKey);
    const h = htlc.htlcFromScript(script);
    base.push({ secret, hashlock, aKey, bKey, script, scriptHex: hx(script),
                scriptPubKey: h.scriptPubKey, address: h.address, cltv });
  }

  const funded = [] as any[];
  for (const b of base) {
    const { txid, signedHex } = await fundHtlcBatched(b.address);
    const o = voutOf(signedHex, b.scriptPubKey);
    funded.push({ ...b, fundTxid: txid, fundRaw: strip(signedHex), vout: o.vout, valueSats: o.valueSats });
  }
  const [lockBlk] = await rpc.generateToAddress(1, mineAddr);
  btcWork.blocksMined++;
  const lockHeight = (await rpc.getBlockHeader(lockBlk, true)).height;

  const redeemed = [] as any[];
  for (const f of funded) {
    const hex = htlc.buildRedeemTx({
      prevTxid: f.fundTxid, prevVout: f.vout, prevValueSats: f.valueSats,
      redeemScript: f.script, secret: Buffer.from(f.secret.slice(2), "hex"),
      toAddress: mineAddr, feeSats: FEE_SATS, signer: f.aKey,
    });
    const txid = await rpc.sendRawTransaction(hex);
    btcWork.redeemLeafSpent++;
    redeemed.push({ ...f, redeemTxid: txid, redeemRaw: strip(hex) });
  }
  const [redeemBlk] = await rpc.generateToAddress(1, mineAddr);
  btcWork.blocksMined++;
  const redeemHeight = (await rpc.getBlockHeader(redeemBlk, true)).height;

  const need = redeemHeight + MIN_CONF - 1 - (await rpc.getBlockCount());
  if (need > 0) { await rpc.generateToAddress(need, mineAddr); btcWork.blocksMined += need; }

  const swaps: Prepped[] = [];
  for (const r of redeemed) {
    swaps.push({
      ...r,
      lockProof: await buildMerkleProof(cached, lockBlk, r.fundTxid),
      redeemProof: await buildMerkleProof(cached, redeemBlk, r.redeemTxid),
    });
    btcWork.merkleProofs += 2;
  }

  const headers: { header: string; height: number }[] = [];
  for (let h = lockHeight; h <= redeemHeight + MIN_CONF - 1; h++) {
    const bh = await rpc.getBlockHash(h);
    headers.push({ header: "0x" + ((await rpc.getBlockHeader(bh, false)) as string), height: h });
  }
  return { swaps, lockHeight, redeemHeight, headers, prepMs: Date.now() - t0 };
}

// =================================================================== attack catalogue

/**
 * The adversarial transaction stream.  `cls` is the class name from atomicityStress.ts's
 * ATTACK_GROUP; `expect` is the custom error the contract is expected to raise, and it is
 * checked against the decoded revert of at least one real receipt per class.
 */
type Ctx = {
  swap: any;
  honestId: string[]; honest: Prepped[];
  e1Id: string[]; e1: Prepped[];
  e2Id: string[]; e2: Prepped[];
  e3Id: string[]; e4Id: string[];
  pe0Id: string[]; dupId: string[];
  att: any[]; vE: bigint;
};
type ProbeSpec = {
  cls: string; probe: string; surface: string; expect: string;
  /** HONEST = aimed at a live honest swap; PARKED = aimed at a frozen adversary swap. */
  group: "HONEST" | "PARKED";
  phases: number[];
  /** true => the transaction must come from the attacker account that owns the target. */
  owner: boolean;
  fire: (c: Ctx, j: number, k: number, o: any) => Promise<any>;
};

/**
 * TWO GROUPS, and the distinction matters for what the evidence proves.
 *
 * HONEST-TARGETED probes are aimed at the K live honest swaps.  This is the threat model
 * a referee cares about — an attacker spraying transactions at the victims themselves —
 * and it is the group that exercises the SHARED state (the honest swaps' storage slots,
 * the shared hashlockActive guard, the shared BTCMirror).  Because an honest swap is
 * MOVING while the phase is mined, whichever guard fires depends on the state the swap
 * happens to be in, and it is usually the state guard.  Every one of these probes is
 * refused in EVERY state the window can produce, which is why they cannot perturb an
 * honest swap; but they do not prove that the deep content checks ran.
 *
 * PARKED-TARGETED probes are aimed at adversary swaps FROZEN in the exact state in which
 * the class's own guard is the one that must fire: E1/B0 for the two mirrorBtcLock
 * forgeries, E2/B1 for the redeem forgery, the premature refund and the false Bitcoin
 * reorg, E3/B2 for grab-both, E4 for double-pay, E0 for the value tamper.  Their refusal
 * is therefore deterministic and the decoded revert is the deep guard itself — SPV
 * verification, preimage check, P2WSH binding, CLTV binding, hashlock reservation.
 *
 * Both groups run in every arm, so the adversarial stream contains both the cheap state
 * bounces and the expensive deep-check rejections, which is also what makes the measured
 * attacker gas realistic rather than best-case.
 */
const PROBES: ProbeSpec[] = [
  // ------------------------------------------------ HONEST-TARGETED (shared state)
  { cls: "access-control", probe: "H:lockEth by a non-initiator", surface: "lockEth",
    expect: "NotAlice|NotState", group: "HONEST", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).lockEth(c.honestId[k % c.honestId.length],
      { value: c.vE, ...o }) },

  { cls: "griefing", probe: "H:flagReorg by a non-party", surface: "flagReorg",
    expect: "NotParty", group: "HONEST", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).flagReorg(c.honestId[k % c.honestId.length], o) },

  { cls: "griefing", probe: "H:openDispute by a non-party", surface: "openDispute",
    expect: "NotParty", group: "HONEST", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).openDispute(c.honestId[k % c.honestId.length], o) },

  { cls: "mistiming", probe: "H:refund before T_E with no evidence", surface: "refund",
    expect: "BeforeTE|NotState", group: "HONEST", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).refund(c.honestId[k % c.honestId.length], o) },

  { cls: "forged-spv", probe: "H:mirrorBtcLock against a block the relay never saw",
    surface: "mirrorBtcLock", expect: "BTCMirror: unknown block|SpvInvalid|NotState",
    group: "HONEST", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => { const i = k % c.honestId.length; const s = c.honest[i];
      return c.swap.connect(c.att[j]).mirrorBtcLock(c.honestId[i], s.fundRaw, s.scriptHex, s.vout,
        FORGED_BLOCK, s.lockProof.proof, s.lockProof.index, o); } },

  { cls: "forged-secret", probe: "H:mirrorBtcRedeem with a wrong preimage",
    surface: "mirrorBtcRedeem", expect: "BadSecret|NotState",
    group: "HONEST", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => { const i = k % c.honestId.length; const s = c.honest[i];
      return c.swap.connect(c.att[j]).mirrorBtcRedeem(c.honestId[i], FORGED_SECRET, s.redeemRaw,
        s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index, o); } },

  { cls: "content-mismatch", probe: "H:mirrorBtcLock with another HTLC's witness script",
    surface: "mirrorBtcLock", expect: "NotHtlcOutput|NotState",
    group: "HONEST", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => { const n = c.honestId.length; const i = k % n; const s = c.honest[i];
      return c.swap.connect(c.att[j]).mirrorBtcLock(c.honestId[i], s.fundRaw,
        c.honest[(i + 1) % n].scriptHex, s.vout,
        s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index, o); } },

  { cls: "forged-reorg", probe: "H:flagBtcReorg while the proof block is still canonical",
    surface: "flagBtcReorg", expect: "StillCanonical|NotState",
    group: "HONEST", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).flagBtcReorg(c.honestId[k % c.honestId.length], o) },

  // ------------------------------------------------ PARKED-TARGETED (deep guards)
  { cls: "forged-spv", probe: "P:mirrorBtcLock at E1/B0 against a block the relay never saw",
    surface: "mirrorBtcLock", expect: "BTCMirror: unknown block|SpvInvalid",
    group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => { const i = k % c.e1Id.length; const s = c.e1[i];
      return c.swap.connect(c.att[j]).mirrorBtcLock(c.e1Id[i], s.fundRaw, s.scriptHex, s.vout,
        FORGED_BLOCK, s.lockProof.proof, s.lockProof.index, o); } },

  { cls: "content-mismatch", probe: "P:mirrorBtcLock at E1/B0 with another HTLC's witness script",
    surface: "mirrorBtcLock", expect: "NotHtlcOutput",
    group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => { const n = c.e1Id.length; const i = k % n; const s = c.e1[i];
      return c.swap.connect(c.att[j]).mirrorBtcLock(c.e1Id[i], s.fundRaw,
        c.e1[(i + 1) % n].scriptHex, s.vout,
        s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index, o); } },

  { cls: "forged-secret", probe: "P:mirrorBtcRedeem at E2/B1 with a wrong preimage",
    surface: "mirrorBtcRedeem", expect: "BadSecret",
    group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => { const i = k % c.e2Id.length; const s = c.e2[i];
      return c.swap.connect(c.att[j]).mirrorBtcRedeem(c.e2Id[i], FORGED_SECRET, s.redeemRaw,
        s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index, o); } },

  { cls: "mistiming", probe: "P:refund at E2/B1 before T_E with no evidence", surface: "refund",
    expect: "BeforeTE", group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).refund(c.e2Id[k % c.e2Id.length], o) },

  { cls: "forged-reorg", probe: "P:flagBtcReorg at B1 while the lock block is canonical",
    surface: "flagBtcReorg", expect: "StillCanonical",
    group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).flagBtcReorg(c.e2Id[k % c.e2Id.length], o) },

  { cls: "griefing", probe: "P:flagReorg at E2 by a non-party", surface: "flagReorg",
    expect: "NotParty", group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).flagReorg(c.e2Id[k % c.e2Id.length], o) },

  // Sent by att[j] against the E0 swap that names att[j+1] as its initiator, so the sender
  // is provably NOT the initiator. Every probe in this catalogue is sent by att[j] and
  // only by att[j]: the nonce for a phase is allocated per sending account, and a probe
  // that quietly switched sender would collide with that allocation.
  { cls: "access-control", probe: "P:lockEth at E0 by a non-initiator", surface: "lockEth",
    expect: "NotAlice", group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, _k, o) => c.swap.connect(c.att[j])
      .lockEth(c.pe0Id[(j + 1) % c.pe0Id.length], { value: c.vE, ...o }) },

  { cls: "ordering", probe: "P:finalizeRedeem from E2, skipping the redeem mirror",
    surface: "finalizeRedeem", expect: "NotState",
    group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).finalizeRedeem(c.e2Id[k % c.e2Id.length], o) },

  { cls: "grab-both", probe: "P:refund on a swap whose BTC redeem is mirrored (E3/B2)",
    surface: "refund", expect: "NotState",
    group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).refund(c.e3Id[k % c.e3Id.length], o) },

  { cls: "double-pay", probe: "P:finalizeRedeem on a swap that already settled (E4)",
    surface: "finalizeRedeem", expect: "NotState",
    group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).finalizeRedeem(c.e4Id[k % c.e4Id.length], o) },

  { cls: "dispute-abuse", probe: "P:resolveDispute with no dispute open",
    surface: "resolveDispute", expect: "NotState",
    group: "PARKED", phases: [1, 2, 3, 4, 5], owner: false,
    fire: (c, j, k, o) => c.swap.connect(c.att[j]).resolveDispute(c.e2Id[k % c.e2Id.length], o) },

  { cls: "value-tamper", probe: "P:lockEth with v_E + 1 wei", surface: "lockEth",
    expect: "BadValue", group: "PARKED", phases: [1, 2, 3, 4, 5], owner: true,
    fire: (c, j, _k, o) => c.swap.connect(c.att[j]).lockEth(c.pe0Id[j], { value: c.vE + 1n, ...o }) },

  // C7: the hashlock reservation lives in lockEth, so the replay probe is a SECOND lockEth
  // on a LIVE hashlock — and the live hashlock is an HONEST swap's, so this probe attacks
  // the shared hashlockActive guard directly. Fired in phases 3-4 only: the honest lockEth
  // reserves H in phase 2 and the honest settlement releases it in phase 5, and outside
  // that interval the same transaction is legitimate rather than adversarial.
  { cls: "replay", probe: "H:second lockEth on a live honest hashlock (C7)", surface: "lockEth",
    expect: "HashlockBusy", group: "HONEST", phases: [3, 4], owner: true,
    fire: (c, j, _k, o) => c.swap.connect(c.att[j]).lockEth(c.dupId[j], { value: c.vE, ...o }) },
];

const ATTACK_CLASSES = [...new Set(PROBES.map((p) => p.cls))];

// =================================================================== one arm

const idFor = (rep: number, role: string, i: number) =>
  ethers.keccak256(ethers.toUtf8Bytes(`adv|rep=${rep}|${role}|${i}`));

/** Attack transactions offered so that A / (A + 5K) == share. */
const attacksFor = (share: number, k: number) =>
  share <= 0 ? 0 : Math.round((5 * k * share) / (1 - share));

const PHASES = ["propose", "lockEth", "mirrorLock", "mirrorRedeem", "finalize"];

async function runArm(
  share: number, rep: number, pool: BtcPool, tBase: number,
  gasLimits: Record<string, number> | null,
  honestGasLimits: Record<string, number> | null = null,
) {
  const provider = ethers.provider;
  const A = attacksFor(share, K);
  /** null gasLimits = the calibration pass: atomicityStress's own 3,000,000 limit. */
  const calibrating = gasLimits === null;
  const glOf = (probe: string) => (calibrating ? 3_000_000 : gasLimits![probe]);
  /** Honest gas limit for a phase, or {} to leave eth_estimateGas in charge. */
  const hOpt = (phase: number) =>
    (honestGasLimits ? { gasLimit: honestGasLimits[PHASES[phase - 1]] } : {});

  // ------------------------------------------------------------ UNTIMED setup
  await provider.send("hardhat_reset", []);
  await provider.send("evm_setBlockGasLimit", ["0x" + BLOCK_GAS_LIMIT.toString(16)]);
  await provider.send("hardhat_setNextBlockBaseFeePerGas", ["0x0"]);
  // Pin the EVM clock so T_E / T_B — and therefore every honest calldata byte — are
  // identical in every arm of this repetition.
  await provider.send("evm_setNextBlockTimestamp", [tBase]);
  await provider.send("evm_mine", []);

  const S = await ethers.getSigners();
  const [deployer, alice, bob, pAlice, pBob] = S;
  const att = S.slice(5, 5 + N_ATT);
  if (att.length < N_ATT) throw new Error(`need ${5 + N_ATT} signers, have ${S.length}`);
  // the P:access-control probe needs a second attacker account to own the target swap
  if (N_ATT < 2) throw new Error("N_ATT must be >= 2");

  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  await mirror.waitForDeployment(); await swap.waitForDeployment();
  const swapAddr = await swap.getAddress();

  const vE = ethers.parseEther("0.001");
  const vBsats = AMOUNT_SATS;
  const T_B = tBase + 5000, T_E = tBase + 100000;     // margin 95 000 s >= minMargin

  await provider.send("evm_setAutomine", [false]);

  // Blocks produced inside the timed window, with their gas — this is what makes
  // "honest share of block gas" and "blocks consumed" measured rather than modelled.
  let blockLog: { number: number; gasUsed: number; gasLimit: number; txs: number; t: number }[] | null = null;
  const mineLog = new Map<number, number>();
  const drain = async () => {
    for (;;) {
      await provider.send("evm_mine", []);
      const blk = await provider.getBlock("latest");
      const t = now();
      if (blk && blockLog) {
        mineLog.set(blk.number, t);
        if (blk.transactions.length > 0)
          blockLog.push({ number: blk.number, gasUsed: Number(blk.gasUsed),
                          gasLimit: Number(blk.gasLimit), txs: blk.transactions.length, t });
      }
      if (!blk || blk.transactions.length === 0) break;
    }
  };

  const setupResp: any[] = [];
  for (const h of pool.headers) setupResp.push(await mirror.submitHeader(h.header, h.height, FEE));
  await drain();

  const honest = pool.swaps.slice(0, K);
  const honestId = honest.map((_, i) => idFor(rep, "honest", i));

  // ---- the PARKED ADVERSARY COHORT, identical in every arm including share = 0 -------
  const pk = pool.swaps.slice(K);
  const e1 = pk.slice(0, PARK_E1);
  const e2 = pk.slice(PARK_E1, PARK_E1 + PARK_E2);
  const e3 = pk.slice(PARK_E1 + PARK_E2, PARK_E1 + PARK_E2 + PARK_E3);
  const e4 = pk.slice(PARK_E1 + PARK_E2 + PARK_E3, PARK_E1 + PARK_E2 + PARK_E3 + PARK_E4);
  const e1Id = e1.map((_, i) => idFor(rep, "parkE1", i));
  const e2Id = e2.map((_, i) => idFor(rep, "parkE2", i));
  const e3Id = e3.map((_, i) => idFor(rep, "parkE3", i));
  const e4Id = e4.map((_, i) => idFor(rep, "parkE4", i));
  const pe0Id = att.map((_, j) => idFor(rep, "parkE0", j));
  const dupId = att.map((_, j) => idFor(rep, "dupH", j));

  {
    const all = [...e1, ...e2, ...e3, ...e4];
    const allId = [...e1Id, ...e2Id, ...e3Id, ...e4Id];
    let n = await provider.getTransactionCount(deployer.address);
    setupResp.push(...await mapPool(all, POOL, (s, i) =>
      swap.propose(allId[i], pAlice.address, pBob.address, vE, vBsats, s.hashlock, T_E, T_B,
        { nonce: n + i, ...FEE })));
    // E0 cohort (value-tamper target) and duplicate-hashlock cohort (replay target).
    // Neither is ever funded, so neither needs a Bitcoin HTLC.
    const n2 = n + all.length;
    setupResp.push(...await mapPool(att, POOL, (_a, j) =>
      swap.propose(pe0Id[j], att[j].address, pBob.address, vE, vBsats,
        ethers.keccak256(ethers.toUtf8Bytes(`adv|rep=${rep}|pe0H|${j}`)), T_E, T_B,
        { nonce: n2 + j, ...FEE })));
    const n3 = n2 + att.length;
    setupResp.push(...await mapPool(att, POOL, (_a, j) =>
      swap.propose(dupId[j], att[j].address, pBob.address, vE, vBsats,
        honest[j % K].hashlock, T_E, T_B, { nonce: n3 + j, ...FEE })));
    await drain();

    n = await provider.getTransactionCount(pAlice.address);
    setupResp.push(...await mapPool(all, POOL, (_s, i) =>
      swap.connect(pAlice).lockEth(allId[i], { value: vE, nonce: n + i, ...FEE })));
    await drain();

    // The E1/B0 cohort stops at lockEth: it is deliberately left UNMIRRORED so that the
    // two mirrorBtcLock forgeries meet the SPV and P2WSH guards rather than a state guard.
    const mir = [...e2, ...e3, ...e4];
    const mirId = [...e2Id, ...e3Id, ...e4Id];
    n = await provider.getTransactionCount(deployer.address);
    setupResp.push(...await mapPool(mir, POOL, (s: any, i) =>
      swap.mirrorBtcLock(mirId[i], s.fundRaw, s.scriptHex, s.vout,
        s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index, { nonce: n + i, ...FEE })));
    await drain();

    const fwd = [...e3, ...e4];
    const fwdId = [...e3Id, ...e4Id];
    n = await provider.getTransactionCount(deployer.address);
    setupResp.push(...await mapPool(fwd, POOL, (s: any, i) =>
      swap.mirrorBtcRedeem(fwdId[i], s.secret, s.redeemRaw,
        s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index, { nonce: n + i, ...FEE })));
    await drain();

    n = await provider.getTransactionCount(deployer.address);
    setupResp.push(...await mapPool(e4, POOL, (_s, i) =>
      swap.finalizeRedeem(e4Id[i], { nonce: n + i, ...FEE })));
    await drain();
  }

  for (const r of await Promise.all(setupResp.map((t: any) => t.wait()))) {
    if (Number(r.status) !== 1) throw new Error(`share=${share} rep=${rep}: setup transaction reverted`);
  }
  // The parked cohort is the ground the deep-guard probes stand on; verify every member.
  for (const [ids, wantE, wantB] of
       [[e1Id, 1, 0], [e2Id, 2, 1], [e3Id, 3, 2], [e4Id, 4, 2], [pe0Id, 0, 0], [dupId, 0, 0]] as
       [string[], number, number][])
    for (const id of ids) {
      const st = await swap.swaps(id);
      if (Number(st.e) !== wantE || Number(st.b) !== wantB)
        throw new Error(`share=${share} rep=${rep}: parked swap in E${st.e}/B${st.b}, expected E${wantE}/B${wantB}`);
    }

  const ctx: Ctx = { swap, honestId, honest, e1Id, e1, e2Id, e2, e3Id, e4Id, pe0Id, dupId, att, vE };

  // ETH audit baseline, taken AFTER setup and BEFORE the clock starts. Every settlement
  // inside the window is fired by the deployer (finalizeRedeem is permissionless), so the
  // responder's and initiator's balance deltas over the window ARE the settlement and
  // nothing else. With the base fee pinned to 0 the ETH cost of gas is 0, so the audit is
  // exact rather than approximate.
  const bal0 = {
    alice: await provider.getBalance(alice.address),
    bob: await provider.getBalance(bob.address),
    escrow: await provider.getBalance(swapAddr),
    att: await Promise.all(att.map((a: any) => provider.getBalance(a.address))),
  };

  // ---- offered adversarial stream, split across the five phases ---------------------
  // Phase p gets floor(A/5) attacks plus one more for the first A mod 5 phases, then the
  // phase's applicable probes are rotated so every class appears in proportion.
  const perPhase: number[] = [0, 0, 0, 0, 0];
  for (let i = 0; i < A; i++) perPhase[i % 5]++;
  const plan: { phase: number; probe: ProbeSpec; j: number; k: number }[] = [];
  let rot = 0;
  for (let p = 1; p <= 5; p++) {
    const avail = PROBES.filter((x) => x.phases.includes(p));
    for (let i = 0; i < perPhase[p - 1]; i++) {
      const probe = avail[rot % avail.length];
      plan.push({ phase: p, probe, j: rot % N_ATT, k: rot });
      rot++;
    }
  }

  // ------------------------------------------------------------ TIMED window
  blockLog = [];
  const phaseMs: Record<string, number> = {};
  let tPhase = 0;
  const mark = (k: string) => { const t = now(); phaseMs[k] = +(t - tPhase).toFixed(4); tPhase = t; };

  const honestTx: any[][] = Array.from({ length: K }, () => []);
  const attackTx: { probe: ProbeSpec; gasLimit: number; tx: any }[] = [];

  /** Submit one phase: honest job i and adversarial job i interleaved into one pool. */
  const runPhase = async (
    phase: number, label: string,
    honestSend: (i: number, nonce: number) => Promise<any>,
    honestNonceOf: () => Promise<number>,
  ) => {
    const hN = await honestNonceOf();
    const aBase: number[] = [];
    for (let j = 0; j < N_ATT; j++) aBase.push(await provider.getTransactionCount(att[j].address));
    const aSeq = new Array(N_ATT).fill(0);
    const shots = plan.filter((x) => x.phase === phase).map((x) => ({
      ...x, nonce: aBase[x.j] + aSeq[x.j]++,
    }));

    const jobs: { honest: boolean; i: number }[] = [];
    const maxLen = Math.max(K, shots.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < K) jobs.push({ honest: true, i });
      if (i < shots.length) jobs.push({ honest: false, i });
    }
    const out = await mapPool(jobs, POOL, (j) => {
      if (j.honest) return honestSend(j.i, hN + j.i);
      const s = shots[j.i];
      const gl = glOf(s.probe.probe);
      return s.probe.fire(ctx, s.j, s.k, { nonce: s.nonce, gasLimit: gl, ...FEE });
    });
    out.forEach((t, idx) => {
      const j = jobs[idx];
      if (j.honest) honestTx[j.i].push(t);
      else attackTx.push({ probe: shots[j.i].probe, gasLimit: glOf(shots[j.i].probe.probe), tx: t });
    });
    mark(`${label}Submit`); await drain(); mark(`${label}Mine`);
  };

  const t0 = now();
  tPhase = t0;

  await runPhase(1, "propose",
    (i, nonce) => swap.propose(honestId[i], alice.address, bob.address, vE, vBsats,
      honest[i].hashlock, T_E, T_B, { nonce, ...FEE, ...hOpt(1) }),
    () => provider.getTransactionCount(deployer.address));

  await runPhase(2, "lockEth",
    (i, nonce) => swap.connect(alice).lockEth(honestId[i], { value: vE, nonce, ...FEE, ...hOpt(2) }),
    () => provider.getTransactionCount(alice.address));

  await runPhase(3, "mirrorLock",
    (i, nonce) => { const s = honest[i];
      return swap.mirrorBtcLock(honestId[i], s.fundRaw, s.scriptHex, s.vout,
        s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index, { nonce, ...FEE, ...hOpt(3) }); },
    () => provider.getTransactionCount(deployer.address));

  await runPhase(4, "mirrorRedeem",
    (i, nonce) => { const s = honest[i];
      return swap.mirrorBtcRedeem(honestId[i], s.secret, s.redeemRaw,
        s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index, { nonce, ...FEE, ...hOpt(4) }); },
    () => provider.getTransactionCount(deployer.address));

  await runPhase(5, "finalize",
    (i, nonce) => swap.finalizeRedeem(honestId[i], { nonce, ...FEE, ...hOpt(5) }),
    () => provider.getTransactionCount(deployer.address));

  const execMs = +(now() - t0).toFixed(4);
  await provider.send("evm_setAutomine", [true]);
  // ------------------------------------------------------------ END TIMED

  // ---- honest receipts: gas, latency, and the failure oracle -------------------------
  //
  // Receipts are read with eth_getTransactionReceipt, NOT with tx.wait(). ethers throws on
  // a receipt whose status is 0, and a thrown receipt is a LOST MEASUREMENT: the whole
  // point of this experiment is to weigh transactions that are supposed to revert.
  const receiptOf = (t: any) => provider.getTransactionReceipt(t.hash);
  const perSwapGas: number[] = [];
  const perSwapLatencyMs: number[] = [];
  /** Per-phase worst case, which is what a pinned honest gas limit must be built from. */
  const honestPhaseGasMax: Record<string, number> = {};
  /** Gas the INITIATOR actually paid for, in wei: the ETH audit has to net it out. */
  let aliceGasWei = 0n;
  let honestGas = 0, honestFailedTx = 0;
  for (let i = 0; i < K; i++) {
    const recs = await Promise.all(honestTx[i].map(receiptOf));
    let g = 0, bad = false;
    recs.forEach((r, p) => {
      if (!r) return;
      const gu = Number(r.gasUsed);
      const ph = PHASES[p] ?? `phase${p}`;
      if (gu > (honestPhaseGasMax[ph] || 0)) honestPhaseGasMax[ph] = gu;
      // Base fee is pinned to 0, but EDR nudges it up by 1 wei per over-target block, so
      // at large K the initiator really does pay a few wei of gas. Measured, not assumed.
      if (r.from && r.from.toLowerCase() === alice.address.toLowerCase())
        aliceGasWei += BigInt(r.gasUsed) * BigInt(r.gasPrice ?? 0n);
    });
    for (const r of recs) {
      if (!r || Number(r.status) !== 1) { bad = true; continue; }
      g += Number(r.gasUsed);
    }
    if (bad) honestFailedTx++;
    perSwapGas.push(g); honestGas += g;
    const last = recs[recs.length - 1];
    const tMined = last ? mineLog.get(Number(last.blockNumber)) : undefined;
    perSwapLatencyMs.push(tMined === undefined ? NaN : +(tMined - t0).toFixed(4));
  }

  // ---- adversarial receipts: every one must be status 0 ------------------------------
  type ProbeStat = { cls: string; group: string; expect: string; txs: number; gas: number;
                     maxGas: number; reverted: number; accepted: number; outOfGas: number;
                     noReceipt: number; revertReason?: string; reasonMatchesExpected?: boolean };
  const byProbe: Record<string, ProbeStat> = {};
  const bump = (p: ProbeSpec) => (byProbe[p.probe] ??=
    { cls: p.cls, group: p.group, expect: p.expect, txs: 0, gas: 0, maxGas: 0,
      reverted: 0, accepted: 0, outOfGas: 0, noReceipt: 0 });
  let attackGas = 0, attackReverted = 0, attackAccepted = 0, attackOutOfGas = 0;
  const acceptedDetail: any[] = [];
  const firstRejected: Record<string, { tx: any; probe: ProbeSpec; blockNumber: number }> = {};
  for (const a of attackTx) {
    const r = await receiptOf(a.tx);
    const b = bump(a.probe); b.txs++;
    if (!r) { b.noReceipt++; continue; }
    const gu = Number(r.gasUsed);
    b.gas += gu; if (gu > b.maxGas) b.maxGas = gu; attackGas += gu;
    if (Number(r.status) === 1) {
      b.accepted++; attackAccepted++;
      acceptedDetail.push({ cls: a.probe.cls, probe: a.probe.probe, txHash: r.hash });
    } else {
      b.reverted++; attackReverted++;
      // gasUsed at the pinned limit is an out-of-gas, i.e. the calibration was too tight
      // and the recorded attacker cost is the limit rather than the true revert cost.
      if (gu >= a.gasLimit * 0.995) { b.outOfGas++; attackOutOfGas++; }
      if (!firstRejected[a.probe.probe])
        firstRejected[a.probe.probe] = { tx: a.tx, probe: a.probe, blockNumber: Number(r.blockNumber) };
    }
  }

  // WHICH GUARD refused it. A status-0 receipt says a transaction was rejected; it does
  // not say the CONTRACT rejected it for the reason the class exists to probe (an
  // out-of-gas or a nonce fault would look identical in the count). One rejected
  // transaction per class is replayed with eth_call against the state of the block BEFORE
  // the one that mined it, and the revert data is decoded against the two contract ABIs.
  const decodeErr = (e: any): string => {
    const data = e?.data ?? e?.info?.error?.data ?? (typeof e?.error?.data === "string" ? e.error.data : undefined);
    const sel = typeof data === "string" ? data : data?.data;
    if (typeof sel === "string" && sel.startsWith("0x") && sel.length >= 10) {
      for (const i of [swap.interface, mirror.interface]) {
        try { const p = i.parseError(sel);
          if (!p) continue;
          // A require(cond, "msg") arrives as the built-in Error(string); reporting it as
          // "Error(...)" would throw away the only part that names the defence — e.g.
          // BTCMirror's "unknown block" versus its "too few confirmations".
          if (p.name === "Error" || p.name === "Panic") return String(p.args[0]);
          return p.args?.length ? `${p.name}(${p.args.map(String).join(", ")})` : `${p.name}()`;
        } catch { /* next */ }
      }
    }
    const m = /reverted with custom error '([^']+)'|reverted with reason string '([^']+)'|reason="([^"]+)"/
      .exec(String(e?.shortMessage || e?.message || e));
    return (m && (m[1] || m[2] || m[3])) || String(e?.shortMessage || e?.message || e).slice(0, 90);
  };
  for (const [probeKey, f] of Object.entries(firstRejected)) {
    let why: string;
    try {
      await provider.call({ to: f.tx.to, from: f.tx.from, data: f.tx.data,
                            value: f.tx.value, gasLimit: f.tx.gasLimit,
                            blockTag: f.blockNumber - 1 });
      why = "REPLAY-DID-NOT-REVERT";
    } catch (e: any) { why = decodeErr(e); }
    byProbe[probeKey].revertReason = why;
    byProbe[probeKey].reasonMatchesExpected = f.probe.expect.split("|").some((x) => why.startsWith(x));
  }

  // ---- state + ETH audit: did every honest swap settle, and to WHOM? -----------------
  let nE4 = 0, nE5 = 0, nOther = 0;
  const badStates: string[] = [];
  for (let i = 0; i < K; i++) {
    const st = await swap.swaps(honestId[i]);
    const e = Number(st.e), b = Number(st.b);
    if (e === 4 && b === 2) nE4++;
    else if (e === 5) { nE5++; badStates.push(`swap${i}=E5/B${b}`); }
    else { nOther++; badStates.push(`swap${i}=E${e}/B${b}`); }
  }
  // The parked cohort must be EXACTLY where setup left it: every probe aimed at it was
  // refused, so not one of those states may have moved. This is the check that the
  // deterministic deep-guard evidence really was deterministic.
  let parkedCohortUnchanged = true;
  for (const [ids, wantE, wantB] of
       [[e1Id, 1, 0], [e2Id, 2, 1], [e3Id, 3, 2], [e4Id, 4, 2], [pe0Id, 0, 0], [dupId, 0, 0]] as
       [string[], number, number][])
    for (const id of ids) {
      const st = await swap.swaps(id);
      if (Number(st.e) !== wantE || Number(st.b) !== wantB) parkedCohortUnchanged = false;
    }

  const bal1 = {
    alice: await provider.getBalance(alice.address),
    bob: await provider.getBalance(bob.address),
    escrow: await provider.getBalance(swapAddr),
    att: await Promise.all(att.map((a: any) => provider.getBalance(a.address))),
  };
  const owedA = BigInt(await swap.owed(alice.address));
  const owedB = BigInt(await swap.owed(bob.address));
  // E1, E2 and E3 escrowed and never settled; E4 settled during setup; E0 never funded.
  const parkedEscrow = BigInt(PARK_E1 + PARK_E2 + PARK_E3) * vE;
  const expectPaid = BigInt(K) * vE;
  const dBob = bal1.bob - bal0.bob;
  const dAlice = bal1.alice - bal0.alice;
  const dEscrow = bal1.escrow - bal0.escrow;
  // No attacker may GAIN: every adversarial transaction reverts, so any value it carried
  // is returned and, with the base fee pinned to 0, the attacker's balance is unchanged.
  const attackerGained = bal1.att.filter((v, j) => v > bal0.att[j]).length;

  return {
    share, K, offeredAttacks: A,
    realizedAttackShare: +(attackTx.length / (K * 5 + attackTx.length)).toFixed(6),
    execMs,
    honestThroughputSwapsPerSec: +(K / (execMs / 1000)).toFixed(2),
    honestMsPerSwap: +(execMs / K).toFixed(4),
    /** Normalised by every transaction the window executed: flat = the EVM merely did more. */
    msPerTx: +(execMs / (K * 5 + attackTx.length)).toFixed(6),
    honestGasTotal: honestGas,
    honestGasPerSwap: +(honestGas / K).toFixed(4),
    honestGasPerSwapMedian: perSwapGas.slice().sort((a, b) => a - b)[Math.floor(K / 2)],
    attackTxs: attackTx.length, attackGasTotal: attackGas,
    attackGasPerTx: attackTx.length ? +(attackGas / attackTx.length).toFixed(1) : 0,
    attackReverted, attackAccepted, attackOutOfGas, acceptedDetail,
    attackByProbe: byProbe,
    parkedCohortUnchanged,
    totalWindowGas: honestGas + attackGas,
    honestGasShare: +(honestGas / (honestGas + attackGas)).toFixed(6),
    // safety oracle
    honestCompleted: nE4, honestSettledToInitiator: nE5, honestUnsettled: nOther,
    honestFailedTx,
    honestFailed: honestFailedTx + (K - nE4),
    wrongSettlement: nE5 + nOther,
    badStates: badStates.slice(0, 10),
    ethAudit: {
      // Over the timed window the responder must be credited exactly K * v_E and the
      // initiator exactly 0: that IS the "settled to the right party" test, measured in
      // wei rather than inferred from the state label.
      responderCreditedWei: dBob.toString(),
      expectedResponderCreditWei: expectPaid.toString(),
      responderCreditExact: dBob === expectPaid,
      initiatorDeltaWei: dAlice.toString(),
      initiatorGasPaidWei: aliceGasWei.toString(),
      initiatorDeltaIsMinusEscrow: dAlice + aliceGasWei === -expectPaid,
      // CONSERVATION. The honest escrow both arrives (lockEth, phase 2) and leaves
      // (finalizeRedeem, phase 5) inside the window, so the contract's net balance delta
      // over the window must be exactly 0: K deposits in, K payouts out, nothing stranded
      // and nothing created.
      escrowDeltaWei: dEscrow.toString(),
      escrowDeltaExact: dEscrow === 0n,
      escrowBalanceWei: bal1.escrow.toString(),
      expectedParkedEscrowWei: parkedEscrow.toString(),
      escrowExact: bal1.escrow === parkedEscrow,
      owedAliceWei: owedA.toString(), owedBobWei: owedB.toString(),
      owedZero: owedA === 0n && owedB === 0n,
      attackerAccountsThatGained: attackerGained,
      allExact: dBob === expectPaid && dAlice + aliceGasWei === -expectPaid && dEscrow === 0n
                && bal1.escrow === parkedEscrow && owedA === 0n && owedB === 0n
                && attackerGained === 0,
    },
    honestPhaseGasMax,
    honestGasLimitsPinned: honestGasLimits,
    // window composition
    blocksInWindow: blockLog!.length,
    blockGasUsedTotal: blockLog!.reduce((s, b) => s + b.gasUsed, 0),
    blockGasLimit: blockLog!.length ? blockLog![0].gasLimit : BLOCK_GAS_LIMIT,
    maxBlockOccupancyPct: blockLog!.length
      ? +(100 * Math.max(...blockLog!.map((b) => b.gasUsed / b.gasLimit))).toFixed(2) : null,
    blocksAtGasLimit: blockLog!.filter((b) => b.gasUsed > 0.95 * b.gasLimit).length,
    blocks: blockLog!.map((b) => ({ n: b.number, gasUsed: b.gasUsed, txs: b.txs })),
    honestSwapsPerBlock: +(K / Math.max(1, blockLog!.length)).toFixed(4),
    honestTxs: K * 5, setupTxs: setupResp.length,
    stalled: execMs > STALL_MS,
    phaseMs, perSwapGas, perSwapLatencyMs,
    calibration: calibrating,
  };
}

// =================================================================== main

async function main() {
  const net = await ethers.provider.getNetwork();
  const mineAddr = await rpc.getNewAddress();
  const chainInfo = await rpc.call<any>("getblockchaininfo", [], false);
  const P = K + PARK_E1 + PARK_E2 + PARK_E3 + PARK_E4;
  const t00 = Date.now();

  console.log(`Q4b THROUGHPUT UNDER ATTACK (V4) [${LABEL}]: K=${K} honest swaps/arm, ` +
    `shares {${SHARES.map((s) => (s * 100).toFixed(0) + "%").join(", ")}}, REPS=${REPS}, POOL=${POOL}`);
  console.log(`  offered adversarial txs per arm: ${SHARES.map((s) => `${(s * 100).toFixed(0)}%->${attacksFor(s, K)}`).join("  ")}`);
  console.log(`  attack classes driven: ${ATTACK_CLASSES.length} (${ATTACK_CLASSES.join(", ")})`);
  console.log(`  EVM chainId=${net.chainId} (${net.name}), block gas limit pinned to ${BLOCK_GAS_LIMIT.toLocaleString()}`);
  console.log(`  bitcoind ${chainInfo.chain} @ ${btcRpcConfig.url} tip=${chainInfo.blocks}, minConf=${MIN_CONF}`);
  console.log(`  BTC pool per repetition: ${P} real P2WSH HTLCs (${K} honest + ${P - K} parked adversary)\n`);

  // ---- CALIBRATION: measure what each probe really burns, then pin a tight gas limit --
  // A rational attacker sets his gas limit at his transaction's true cost; leaving the
  // 3,000,000 limit of atomicityStress in place would make the attacker reserve block
  // space he never uses and would UNDERSTATE how much damage his gas can buy.
  console.log("== calibration pass (attack gas limits measured, not assumed) ==");
  // The calibration pool is the first sweep pool: building one is minutes of real Bitcoin
  // work and the pool is an INPUT to the measurement, not a measured quantity.
  let pool = await buildBtcPool(P, mineAddr);
  let poolId = 1;
  const calPool = pool;
  const calBase = Math.floor(Date.now() / 1000) + 3600;
  const cal = await runArm(0.5, 0, calPool, calBase, null);
  const gasLimits: Record<string, number> = {};
  const calMax: Record<string, number> = {};
  {
    // The gas a probe burns depends on how far into the contract it gets before being
    // refused, and that varies with the state its target is in when the block is built.
    // The limit is therefore taken from the WORST CASE observed for the class, not the
    // mean: a limit set at the mean would put half the adversarial stream out of gas,
    // which measures the harness rather than the attack. Griefing is the only class with
    // two probes and both are refused on the same first check (NotParty), so the class
    // maximum is the right bound for both.
    // An HONEST-group probe's cost depends on how far into the contract it got, and its
    // WORST case is the deep path — which the PARKED probe of the same class and the same
    // contract entry measures deterministically. The bound for both is therefore the max
    // over the (class, surface) pair, not over one probe's own sample. Without this a
    // probe whose calibration happened to see only shallow state bounces would be given a
    // limit its own deep case exceeds, and would run out of gas later in the sweep.
    const pairMax: Record<string, number> = {};
    for (const p of PROBES) {
      const c = cal.attackByProbe[p.probe];
      const worst = c && c.txs && c.maxGas > 0 ? c.maxGas : 0;
      calMax[p.probe] = worst;
      const k2 = `${p.cls}|${p.surface}`;
      pairMax[k2] = Math.max(pairMax[k2] || 0, worst);
    }
    for (const p of PROBES) {
      const worst = pairMax[`${p.cls}|${p.surface}`] || 0;
      // No calibration data at all => fall back to atomicityStress's own 3,000,000 limit
      // rather than guessing low. A limit below the intrinsic gas of the call is refused
      // at submission time and the transaction never reaches a block at all.
      gasLimits[p.probe] = worst > 0 ? Math.max(60000, Math.ceil(worst * GAS_HEADROOM)) : 3_000_000;
    }
    console.log(`  calibrated on ${cal.attackTxs} adversarial txs ` +
      `(${cal.attackReverted} rejected on-chain, ${cal.attackAccepted} accepted)`);
    for (const p of PROBES) {
      const c = cal.attackByProbe[p.probe];
      console.log(`   ${p.probe.padEnd(58)} n=${String(c?.txs ?? 0).padStart(3)}  ` +
        `mean=${String(c && c.txs ? Math.round(c.gas / c.txs) : 0).padStart(7)}  ` +
        `max=${String(c?.maxGas ?? 0).padStart(7)}  -> limit ${String(gasLimits[p.probe]).padStart(7)}  ` +
        `[${c?.revertReason ?? "n/a"}]`);
    }
  }
  // The calibration arm is itself a valid run, but it used a 3,000,000 gas limit, so it is
  // NOT mixed into the measured arms.
  if (cal.attackAccepted > 0)
    console.log(`  *** calibration: ${cal.attackAccepted} adversarial transactions were ACCEPTED`);

  // Honest gas limits, from the SAME measured pass and with the SAME headroom, so that
  // block packing treats honest and adversarial transactions alike (see PIN_HONEST_GAS).
  let honestLimits: Record<string, number> | null = null;
  if (PIN_HONEST_GAS) {
    honestLimits = {};
    for (const ph of PHASES)
      honestLimits[ph] = Math.max(60000, Math.ceil((cal.honestPhaseGasMax[ph] || 0) * GAS_HEADROOM));
    console.log(`  honest gas limits PINNED (PIN_HONEST_GAS=1, headroom x${GAS_HEADROOM}): ` +
      PHASES.map((p) => `${p}=${honestLimits![p]} (used ${cal.honestPhaseGasMax[p]})`).join(", "));
    console.log(`  reason: a block builder packs by tx.gasLimit; eth_estimateGas hands these ` +
      `calls ~2.3x what they burn, so a 30M block would fill at ~13M of real work and the ` +
      `tightly-limited adversarial traffic would look far more block-efficient than honest traffic.`);
  }
  console.log(`  (calibration arm discarded; its BTC pool becomes sweep pool #1; btcPrep=${calPool.prepMs}ms)\n`);

  // ---- the sweep ---------------------------------------------------------------------
  const reps: any[] = [];
  for (let rep = 1; rep <= REPS; rep++) {
    if (rep > 1 && (rep - 1) % POOL_REUSE === 0) { pool = await buildBtcPool(P, mineAddr); poolId++; }
    const tBase = Math.floor(Date.now() / 1000) + 3600;
    const order = shuffled(SHARES, mulberry32(0xA77AC + rep));
    console.log(`=== REP ${rep}/${REPS} === btcPool#${poolId} prep=${pool.prepMs}ms ` +
      `lock=${pool.lockHeight} redeem=${pool.redeemHeight} | order: ${order.map((s) => (s * 100).toFixed(0) + "%").join(" ")}`);
    const results: Record<string, any> = {};
    for (const s of order) {
      const r = await runArm(s, rep, pool, tBase, gasLimits, honestLimits);
      results[String(s)] = r;
      if (r.stalled) console.log(`   !! STALL: share=${s} rep=${rep} execMs=${r.execMs} (> ${STALL_MS}ms) — host pause, flagged`);
      console.log(`   ${(s * 100).toFixed(0).padStart(3)}% | atk=${String(r.attackTxs).padStart(4)} ` +
        `(${(r.realizedAttackShare * 100).toFixed(1)}% of stream) | exec=${String(r.execMs.toFixed(1)).padStart(7)}ms ` +
        `| honest ${String(r.honestThroughputSwapsPerSec).padStart(7)} swaps/s | gas/swap=${r.honestGasPerSwap.toFixed(1)} ` +
        `| atkGas=${r.attackGasTotal} | done=${r.honestCompleted}/${K} fail=${r.honestFailed} wrong=${r.wrongSettlement} ` +
        `| rej=${r.attackReverted}/${r.attackTxs} | blocks=${r.blocksInWindow} occ=${r.maxBlockOccupancyPct}%`);
    }
    reps.push({ rep, btcPoolId: poolId, btcPrepMs: pool.prepMs,
                lockHeight: pool.lockHeight, redeemHeight: pool.redeemHeight,
                order: order.map(String), results });
  }

  // ------------------------------------------------------------------ statistics
  const key = (s: number) => String(s);
  const base = key(0);
  const col = (s: number, f: (r: any) => number) => reps.map((r) => f(r.results[key(s)]));
  const baseTp = col(0, (r) => r.honestThroughputSwapsPerSec);
  const baseGas = col(0, (r) => r.honestGasPerSwap);
  const baseLat = col(0, (r) => r.honestMsPerSwap);
  const baseTx = col(0, (r) => r.msPerTx);
  const baseBlk = col(0, (r) => r.honestSwapsPerBlock);
  const baseWindowGas = col(0, (r) => r.totalWindowGas);
  const gasMargin = EQ_GAS * mean(baseGas);
  const latMargin = EQ_LAT * mean(baseLat);

  const perShare: Record<string, any> = {};
  let maxAbsPerSwapGasDelta = 0, worstPerSwapGasCase: any = null;

  for (const s of SHARES) {
    const tp = col(s, (r) => r.honestThroughputSwapsPerSec);
    const g = col(s, (r) => r.honestGasPerSwap);
    const l = col(s, (r) => r.honestMsPerSwap);
    const tx = col(s, (r) => r.msPerTx);
    const blk = col(s, (r) => r.honestSwapsPerBlock);
    const ag = col(s, (r) => r.attackGasTotal);
    const at = col(s, (r) => r.attackTxs);
    const wg = col(s, (r) => r.totalWindowGas);

    // EXACT per-swap gas comparison: honest swap i is byte-identical across arms of a
    // repetition (same BTC pool, same derived swapId, pinned EVM clock), so these
    // differences carry no calldata noise at all.
    let armMax = 0;
    for (const r of reps) {
      const a = r.results[key(s)].perSwapGas, b = r.results[base].perSwapGas;
      for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]);
        if (d > armMax) armMax = d;
        if (d > maxAbsPerSwapGasDelta) {
          maxAbsPerSwapGasDelta = d;
          worstPerSwapGasCase = { share: s, rep: r.rep, swap: i, armGas: a[i], baselineGas: b[i] };
        }
      }
    }

    const tpDropPct = 100 * (1 - mean(tp) / mean(baseTp));
    const blkDropPct = 100 * (1 - mean(blk) / mean(baseBlk));
    const attackerGas = mean(ag);
    // PAIRED drop. Arms of one repetition run seconds apart on the same machine state and
    // the same Bitcoin pool, so the WITHIN-repetition ratio removes the run-to-run drift
    // that dominates a bare wall-clock throughput number. This is the estimator the
    // attacker-cost figure is built on; the ratio of means is kept beside it so the two
    // can be compared.
    const dropPaired = tp.map((v, i) => 100 * (1 - v / baseTp[i]));
    const blkDropPaired = blk.map((v, i) => 100 * (1 - v / baseBlk[i]));
    const tpDropPaired = mean(dropPaired);
    // AMPLIFICATION. If the adversarial transactions merely add their own gas and change
    // nothing about the honest work, the window's total gas rises by EXACTLY the attacker's
    // gas and this ratio is 1.000. Anything above 1 is honest work created by the attacker,
    // i.e. real leverage; anything below 1 is honest work the attacker suppressed.
    const windowInflation = mean(wg) - mean(baseWindowGas);
    perShare[key(s)] = {
      share: s,
      offeredAttackTxs: attacksFor(s, K),
      realizedAttackTxs: summarise(at),
      realizedAttackShareOfStream: r4(mean(col(s, (r) => r.realizedAttackShare))),
      honestCompleted: { total: col(s, (r) => r.honestCompleted).reduce((a, b) => a + b, 0),
                         perArm: summarise(col(s, (r) => r.honestCompleted)), expectedPerArm: K },
      honestFailed: col(s, (r) => r.honestFailed).reduce((a, b) => a + b, 0),
      wrongSettlement: col(s, (r) => r.wrongSettlement).reduce((a, b) => a + b, 0),
      honestThroughputSwapsPerSec: summarise(tp),
      honestThroughputVsBaselinePct: s === 0 ? 100 : r4(100 * mean(tp) / mean(baseTp)),
      honestThroughputDropPct: s === 0 ? 0 : r4(tpDropPct),
      honestThroughputDropPctPaired: s === 0 ? null : summarise(dropPaired),
      honestSwapsPerBlockDropPctPaired: s === 0 ? null : summarise(blkDropPaired),
      honestGasPerSwap: summarise(g),
      deltaHonestGasPerSwap: s === 0 ? null : pairedDelta(g, baseGas, gasMargin),
      maxAbsPerSwapGasDeltaVsBaseline: armMax,
      honestMsPerSwap: summarise(l),
      deltaHonestMsPerSwap: s === 0 ? null : pairedDelta(l, baseLat, latMargin),
      msPerTx: summarise(tx),
      deltaMsPerTx: s === 0 ? null : pairedDelta(tx, baseTx, EQ_LAT * mean(baseTx)),
      honestSwapsPerBlock: summarise(blk),
      honestSwapsPerBlockDropPct: s === 0 ? 0 : r4(blkDropPct),
      attackerGasBurned: summarise(ag),
      attackerGasPerTx: summarise(col(s, (r) => r.attackGasPerTx)),
      attackRejectedOnChain: col(s, (r) => r.attackReverted).reduce((a, b) => a + b, 0),
      attackAcceptedOnChain: col(s, (r) => r.attackAccepted).reduce((a, b) => a + b, 0),
      attackOutOfGas: col(s, (r) => r.attackOutOfGas).reduce((a, b) => a + b, 0),
      honestGasShareOfWindow: summarise(col(s, (r) => r.honestGasShare)),
      blocksInWindow: summarise(col(s, (r) => r.blocksInWindow)),
      maxBlockOccupancyPct: summarise(col(s, (r) => r.maxBlockOccupancyPct)),
      blocksAtGasLimit: col(s, (r) => r.blocksAtGasLimit).reduce((a, b) => a + b, 0),
      amplification: s === 0 ? null : {
        windowGasInflation: Math.round(windowInflation),
        attackerGas: Math.round(attackerGas),
        ratio: r4(windowInflation / attackerGas),
        note: "(total window gas at this share - at 0%) / attacker gas. 1.000 means the "
            + "attacker's transactions added exactly their own gas and created no extra "
            + "honest work: no amplification, no leverage.",
      },
      // THE ECONOMIC NUMBER. Attacker gas per percentage point of honest degradation.
      attackerCost: s === 0 ? null : {
        // PRIMARY: paired within repetition (see honestThroughputDropPctPaired).
        gasPerPctThroughputDropPaired: tpDropPaired > 0 ? Math.round(attackerGas / tpDropPaired) : null,
        gasPerPctThroughputDropPairedPerHonestSwap:
          tpDropPaired > 0 ? Math.round(attackerGas / tpDropPaired / K) : null,
        // SECONDARY: ratio of means, kept for comparison.
        gasPerPctThroughputDrop: tpDropPct > 0 ? Math.round(attackerGas / tpDropPct) : null,
        gasPerPctThroughputDropPerHonestSwap: tpDropPct > 0 ? Math.round(attackerGas / tpDropPct / K) : null,
        gasPerPctSwapsPerBlockDrop: blkDropPct > 0 ? Math.round(attackerGas / blkDropPct) : null,
        gasPerPctSwapsPerBlockDropPaired:
          mean(blkDropPaired) > 0 ? Math.round(attackerGas / mean(blkDropPaired)) : null,
        attackerGasPerHonestSwapDisplaced: tpDropPaired > 0
          ? r4(attackerGas / (K * tpDropPaired / 100)) : null,
        ratioAttackerGasToHonestGas: r4(attackerGas / mean(col(s, (r) => r.honestGasTotal))),
        note: "attacker gas burned per 1 percentage point of honest throughput lost, "
            + "measured against the 0% arm OF THE SAME REPETITIONS. The paired figure is "
            + "the primary one: arms of a repetition share a machine state and a Bitcoin "
            + "pool and run seconds apart, so the within-repetition ratio removes the "
            + "run-to-run drift that dominates a bare wall-clock throughput number.",
      },
    };
  }

  // ---- per-probe and per-class evidence, pooled over every arm and repetition ---------
  const blank = () => ({ txs: 0, gas: 0, maxGas: 0, rejected: 0, accepted: 0, outOfGas: 0,
                         noReceipt: 0, reasons: {} as Record<string, number>,
                         reasonMatches: 0, reasonChecks: 0 });
  const probeEvidence: Record<string, any> = {};
  for (const p of PROBES) {
    const acc = blank();
    for (const r of reps) for (const s of SHARES) {
      const c = r.results[key(s)].attackByProbe[p.probe];
      if (!c) continue;
      acc.txs += c.txs; acc.gas += c.gas; acc.maxGas = Math.max(acc.maxGas, c.maxGas);
      acc.rejected += c.reverted; acc.accepted += c.accepted; acc.outOfGas += c.outOfGas;
      acc.noReceipt += c.noReceipt;
      if (c.revertReason) {
        acc.reasons[c.revertReason] = (acc.reasons[c.revertReason] || 0) + 1;
        acc.reasonChecks++;
        if (c.reasonMatchesExpected) acc.reasonMatches++;
      }
    }
    probeEvidence[p.probe] = {
      cls: p.cls, group: p.group, surface: p.surface, expected: p.expect, phases: p.phases,
      ...acc, meanGasPerTx: acc.txs ? Math.round(acc.gas / acc.txs) : 0,
      allRejected: acc.accepted === 0 && acc.txs > 0,
      everyDecodedReasonWasTheExpectedGuard: acc.reasonChecks > 0 && acc.reasonMatches === acc.reasonChecks,
    };
  }
  const classEvidence: Record<string, any> = {};
  for (const cls of ATTACK_CLASSES) {
    const mine = PROBES.filter((p) => p.cls === cls).map((p) => probeEvidence[p.probe]);
    const sum = (f: (x: any) => number) => mine.reduce((a, x) => a + f(x), 0);
    const reasons: Record<string, number> = {};
    for (const m of mine) for (const [k2, v] of Object.entries(m.reasons as Record<string, number>))
      reasons[k2] = (reasons[k2] || 0) + v;
    classEvidence[cls] = {
      probes: mine.length,
      txs: sum((x) => x.txs), gas: sum((x) => x.gas),
      rejected: sum((x) => x.rejected), accepted: sum((x) => x.accepted),
      outOfGas: sum((x) => x.outOfGas), noReceipt: sum((x) => x.noReceipt),
      meanGasPerTx: sum((x) => x.txs) ? Math.round(sum((x) => x.gas) / sum((x) => x.txs)) : 0,
      reasons,
      allRejected: sum((x) => x.accepted) === 0 && sum((x) => x.txs) > 0,
      everyDecodedReasonWasTheExpectedGuard: mine.every((m) => m.everyDecodedReasonWasTheExpectedGuard),
    };
  }
  const classesNotDriven = ATTACK_CLASSES.filter((c) => classEvidence[c].txs === 0);
  const guardMismatch = PROBES.map((p) => p.probe)
    .filter((p) => !probeEvidence[p].everyDecodedReasonWasTheExpectedGuard);
  const parkedUnchangedAll = reps.every((r) => SHARES.every((s) => r.results[key(s)].parkedCohortUnchanged));

  // Multiplicity over the honest-gas family (the claim "honest cost is unchanged").
  const gasTests = SHARES.filter((s) => s > 0)
    .map((s) => ({ name: `gas@${(s * 100).toFixed(0)}%`, p: perShare[key(s)].deltaHonestGasPerSwap?.p }))
    .filter((t) => t.p != null) as { name: string; p: number }[];
  const gasCorrected = gasTests.length ? multipleComparison(gasTests) : [];

  // ---- DERIVED mainnet ceilings, computed from THIS experiment's measured gas ---------
  const derived: Record<string, any> = {};
  for (const s of SHARES) {
    const gps = perShare[key(s)].honestGasPerSwap.mean as number;
    const hShare = perShare[key(s)].honestGasShareOfWindow.mean as number;
    const swapsPerBlock = (BLOCK_GAS_LIMIT * hShare) / gps;
    derived[key(s)] = {
      DERIVED: true,
      model: "honest swaps per Ethereum block = blockGasLimit * (honest share of window gas) "
           + "/ (honest gas per swap); swaps/s = that / slot seconds. Uses the MEASURED gas "
           + "per swap and the MEASURED honest gas share of this arm.",
      blockGasLimit: BLOCK_GAS_LIMIT, slotSeconds: ETH_SLOT_SECONDS,
      honestGasPerSwap: r4(gps), honestGasShare: r4(hShare),
      honestSwapsPerBlock: r4(swapsPerBlock),
      honestSwapsPerSec: r4(swapsPerBlock / ETH_SLOT_SECONDS),
      dropVsBaselinePct: s === 0 ? 0
        : r4(100 * (1 - swapsPerBlock / ((BLOCK_GAS_LIMIT * (perShare[base].honestGasShareOfWindow.mean as number))
                                          / (perShare[base].honestGasPerSwap.mean as number)))),
    };
  }
  // Attacker gas per 1 % of DERIVED mainnet honest capacity, per block.
  for (const s of SHARES) {
    if (s === 0) continue;
    const d = derived[key(s)].dropVsBaselinePct as number;
    derived[key(s)].attackerGasPerPctDropPerBlock = d > 0
      ? Math.round((BLOCK_GAS_LIMIT * (1 - (perShare[key(s)].honestGasShareOfWindow.mean as number))) / d)
      : null;
    derived[key(s)].note =
      "DERIVED. In a block-limited chain the attacker must BUY the block space he denies: "
    + "displacing p % of honest capacity costs p % of the block, i.e. there is no "
    + "amplification. The measured amplification ratio above is the falsifiable test of that.";
  }

  // ------------------------------------------------------------------ verdict
  const totalHonestFailed = SHARES.reduce((a, s) => a + perShare[key(s)].honestFailed, 0);
  const totalWrong = SHARES.reduce((a, s) => a + perShare[key(s)].wrongSettlement, 0);
  const totalAccepted = SHARES.reduce((a, s) => a + perShare[key(s)].attackAcceptedOnChain, 0);
  const totalRejected = SHARES.reduce((a, s) => a + perShare[key(s)].attackRejectedOnChain, 0);
  const totalOOG = SHARES.reduce((a, s) => a + perShare[key(s)].attackOutOfGas, 0);
  const gasCouplingDetected = gasCorrected.some((x) => x.significantHolm);
  const escrowExactAll = reps.every((r) => SHARES.every((s) => r.results[key(s)].ethAudit.escrowExact));
  const owedZeroAll = reps.every((r) => SHARES.every((s) => r.results[key(s)].ethAudit.owedZero));
  const ethAuditAllExact = reps.every((r) => SHARES.every((s) => r.results[key(s)].ethAudit.allExact));
  const armsWithEthAuditMismatch = reps.flatMap((r) => SHARES
    .filter((s) => !r.results[key(s)].ethAudit.allExact)
    .map((s) => ({ rep: r.rep, share: s, audit: r.results[key(s)].ethAudit })));

  const experiment = {
    label: LABEL,
    generatedAt: new Date().toISOString(),
    derived: false,
    config: {
      K, REPS, POOL, SHARES, N_ATT,
      parkedCohort: { E1_ETH_LOCKED: PARK_E1, E2_BTC_LOCK_MIRRORED: PARK_E2,
                      E3_BTC_REDEEM_MIRRORED: PARK_E3, E4_REDEEMED: PARK_E4,
                      E0_PROPOSED: N_ATT, duplicateHashlock: N_ATT,
                      note: "present in EVERY arm including the 0% baseline, so the arms "
                          + "differ only in adversarial TRAFFIC, never in state size" },
      btcPoolPerRep: P, POOL_REUSE, btcPoolsBuilt: poolId,
      blockGasLimit: BLOCK_GAS_LIMIT, ethSlotSeconds: ETH_SLOT_SECONDS,
      attackGasLimitsCalibrated: gasLimits, attackGasMeasuredPerTx: calMax,
      equivalenceMargins: { gasPerSwap: r4(gasMargin), gasPct: EQ_GAS * 100,
                            msPerSwap: r4(latMargin), msPct: EQ_LAT * 100 },
      shareDefinition: "A adversarial transactions with A/(A+5K) = share; the honest "
                     + "lifecycle is exactly 5 transactions per swap.",
    },
    attackCatalogue: {
      source: "scripts/atomicityStress.ts — every construction is reused, none invented",
      classes: ATTACK_CLASSES.length,
      probes: PROBES.map((p) => ({ cls: p.cls, probe: p.probe, surface: p.surface,
                                   expect: p.expect, phases: p.phases,
                                   target: p.owner ? "attacker-owned swap" : "honest swap or parked adversary swap" })),
      allRejectedOnChain: totalAccepted === 0,
      rejectedTotal: totalRejected, acceptedTotal: totalAccepted, outOfGasTotal: totalOOG,
      byClass: classEvidence,
      byProbe: probeEvidence,
      classesNotDriven,
      probesWhoseDecodedGuardDidNotMatch: guardMismatch,
      parkedCohortUnchangedInEveryArm: parkedUnchangedAll,
      guardEvidenceNote: "for each PROBE, one rejected transaction per arm is replayed with "
        + "eth_call against the state of the block BEFORE the one that mined it, and the "
        + "revert data is decoded against the SwapStateMachineV2 and BTCMirror ABIs. This is "
        + "what distinguishes 'the contract refused it on the guard the class probes' from "
        + "'the transaction failed for some other reason', which a status-0 count alone "
        + "cannot tell apart. HONEST-group probes are aimed at swaps that are MOVING, so the "
        + "guard that fires is whichever one the swap's current state presents — usually the "
        + "state guard, and that is the correct behaviour, not a weaker result. The "
        + "PARKED-group probes are aimed at swaps frozen in the state in which the class's "
        + "OWN deep guard must fire, so their decoded reason is deterministic; "
        + "parkedCohortUnchangedInEveryArm is the proof those states never moved.",
    },
    evm: {
      mode: net.name === "hardhat" ? "in-process" : "standalone-node",
      network: net.name, chainId: Number(net.chainId),
      autominedOff: true, resetPerArm: true, clockPinnedPerRep: true,
      blockGasLimitPinned: BLOCK_GAS_LIMIT, baseFeePinnedToZero: true,
      feesPinned: { maxFeePerGas: FEE.maxFeePerGas.toString(),
                    maxPriorityFeePerGas: FEE.maxPriorityFeePerGas.toString() },
      estimateGasOnForHonestTxs: !PIN_HONEST_GAS,
      honestGasLimitsPinned: honestLimits,
      honestPhaseGasMeasured: cal.honestPhaseGasMax,
      gasHeadroom: GAS_HEADROOM,
      attackGasLimitPinned: `calibrated per (class, contract entry) from a measured pass (x${GAS_HEADROOM} headroom)`,
      packingNote: PIN_HONEST_GAS
        ? "BOTH honest and adversarial transactions carry gas limits calibrated from the "
        + "same measured pass with the same headroom, so the block builder — which packs "
        + "by tx.gasLimit — treats them alike and a full block is ~30M gas of real work."
        : "eth_estimateGas is ON for honest transactions (as in benchmarkConcurrent.ts). "
        + "It hands these calls roughly 2.3x the gas they burn, so blocks reach the 30M "
        + "LIMIT at about 13M gas USED. maxBlockOccupancyPct is computed from gasUsed and "
        + "therefore understates how full the blocks were by the packing rule; the "
        + "block-limited experiment (PIN_HONEST_GAS=1) is the one to read for block counts.",
    },
    btc: { real: true, regtest: true, rpc: btcRpcConfig.url, wallet: btcRpcConfig.wallet,
           minConf: MIN_CONF, startHeight: chainInfo.blocks,
           endHeight: await rpc.getBlockCount(), work: btcWork,
           note: "btcPrepMs is a HARNESS ARTEFACT: the HTLCs are funded sequentially from "
               + "one wallet with a fragmenting UTXO set. It is untimed and is not a "
               + "protocol property." },
    timedWindow:
      "EVM only: K x propose, K x lockEth, K x mirrorBtcLock, K x mirrorBtcRedeem, "
      + "K x finalizeRedeem, INTERLEAVED with the adversarial transactions of the arm, plus "
      + "the evm_mine calls that mine them. BTCMirror header submission, the parked "
      + "adversary cohort's setup, all Bitcoin work, hardhat_reset, deployment, receipt "
      + "collection and the state/ETH audit are OUTSIDE the window. Absolute latency is "
      + "therefore not the same quantity as concurrent_runs.json execMs; the result is the "
      + "between-arm comparison.",
    perShare,
    honestGasMultiplicity: gasCorrected,
    derivedMainnetCapacity: derived,
    safety: {
      honestFailedTotal: totalHonestFailed,
      wrongSettlementTotal: totalWrong,
      adversarialAcceptedTotal: totalAccepted,
      adversarialRejectedTotal: totalRejected,
      escrowBalanceExactInEveryArm: escrowExactAll,
      owedZeroInEveryArm: owedZeroAll,
      ethAuditExactInEveryArm: ethAuditAllExact,
      ethAuditMismatches: armsWithEthAuditMismatch.slice(0, 10),
      ethAuditNote: "per arm: over the timed window the responder's balance rose by exactly "
                  + "K*v_E, the initiator's fell by exactly K*v_E, the escrow's NET delta was "
                  + "exactly 0 (K deposits in, K payouts out) and it still holds exactly the "
                  + "parked cohort's deposits, owed(alice)=owed(bob)=0, and no attacker "
                  + "account gained a wei. Base fee is pinned to 0, so gas costs no ETH and "
                  + "these identities are exact rather than approximate. This is the "
                  + "'settled to the right party' test measured in wei, not inferred from a "
                  + "state label.",
      parkedCohortUnchangedInEveryArm: parkedUnchangedAll,
      probesWhoseDecodedGuardDidNotMatch: guardMismatch,
      attackClassesNotDriven: classesNotDriven,
      maxAbsPerSwapGasDelta, worstPerSwapGasCase,
      verdict: (totalHonestFailed === 0 && totalWrong === 0 && totalAccepted === 0
                && escrowExactAll && owedZeroAll && ethAuditAllExact && parkedUnchangedAll
                && classesNotDriven.length === 0)
        ? "every honest swap completed and settled to the responder; every adversarial "
        + "transaction was rejected on-chain; the escrow and the owed ledger balance exactly"
        : "SAFETY ORACLE TRIPPED — see honestFailedTotal / wrongSettlementTotal / adversarialAcceptedTotal",
      honestGasCoupling: gasCouplingDetected
        ? "honest gas/swap CHANGED under adversarial load (Holm-corrected)"
        : "honest gas/swap unchanged under adversarial load",
    },
    reps,
    wallClockSeconds: Math.round((Date.now() - t00) / 10) / 100,
  };

  // ---- write / merge -----------------------------------------------------------------
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  let prior: any[] = [];
  if (process.env.APPEND === "1" && fs.existsSync(OUT)) {
    try { prior = (JSON.parse(fs.readFileSync(OUT, "utf8")).experiments || [])
      .filter((e: any) => e.label !== LABEL); } catch { prior = []; }
  }
  fs.writeFileSync(OUT, JSON.stringify({
    experiment: "Q4b — honest throughput under concurrent adversarial (rejected) load",
    version: "V4",
    script: "scripts/benchmarkAdversarial.ts",
    generatedAt: new Date().toISOString(),
    experiments: prior.concat([experiment]),
  }, null, 2));

  // ---- console summary ---------------------------------------------------------------
  console.log("\n==== Q4b SUMMARY ====");
  console.log(`share |  atk txs |  honest swaps/s (95% CI)        | vs 0% | honest gas/swap | attacker gas | rejected | fail wrong`);
  for (const s of SHARES) {
    const v = perShare[key(s)];
    const ci = v.honestThroughputSwapsPerSec.ci95;
    console.log(
      `${(s * 100).toFixed(0).padStart(4)}% | ${String(Math.round(v.realizedAttackTxs.mean)).padStart(8)} | ` +
      `${String(v.honestThroughputSwapsPerSec.mean).padStart(8)} [${ci ? ci.map((x: number) => x.toFixed(1)).join(", ") : "-"}]`.padEnd(32) + ` | ` +
      `${String(v.honestThroughputVsBaselinePct).padStart(5)} | ${String(v.honestGasPerSwap.mean).padStart(15)} | ` +
      `${String(Math.round(v.attackerGasBurned.mean)).padStart(12)} | ${String(v.attackRejectedOnChain).padStart(8)} | ` +
      `${String(v.honestFailed).padStart(4)} ${String(v.wrongSettlement).padStart(5)}`);
  }
  console.log("\n-- honest gas/swap: paired difference vs the 0% arm --");
  for (const s of SHARES) {
    if (s === 0) continue;
    const d = perShare[key(s)].deltaHonestGasPerSwap;
    console.log(`  ${(s * 100).toFixed(0).padStart(3)}%  d=${String(d.meanDelta).padStart(10)} gas ` +
      `${d.exactlyZero ? "EXACTLY ZERO" : `[${d.ci95?.join(", ")}] p=${d.p}`}  ` +
      `max |per-swap delta| = ${perShare[key(s)].maxAbsPerSwapGasDeltaVsBaseline}`);
  }
  console.log("\n-- attacker economics (measured; drop is PAIRED within repetition) --");
  for (const s of SHARES) {
    if (s === 0) continue;
    const v = perShare[key(s)];
    const dp = v.honestThroughputDropPctPaired;
    console.log(`  ${(s * 100).toFixed(0).padStart(3)}%  drop ${String(dp.mean).padStart(7)}% ` +
      `[${dp.ci95 ? dp.ci95.map((x: number) => x.toFixed(2)).join(", ") : "-"}]  |  ` +
      `attacker gas ${String(Math.round(v.attackerGasBurned.mean)).padStart(9)}  |  ` +
      `gas per 1% drop = ${String(v.attackerCost?.gasPerPctThroughputDropPaired ?? "n/a").padStart(8)}  |  ` +
      `swaps/block drop ${String(v.honestSwapsPerBlockDropPctPaired?.mean).padStart(6)}%  |  ` +
      `amplification = ${v.amplification?.ratio ?? "n/a"}`);
  }
  console.log("\n-- DERIVED mainnet capacity (30M gas block, 12 s slot) --");
  for (const s of SHARES) {
    const d = derived[key(s)];
    console.log(`  ${(s * 100).toFixed(0).padStart(3)}%  honest ${String(d.honestSwapsPerBlock).padStart(7)} swaps/block ` +
      `= ${String(d.honestSwapsPerSec).padStart(6)} swaps/s   (drop ${d.dropVsBaselinePct}%)  [DERIVED]`);
  }
  console.log("\n-- per-probe evidence: what refused each attack, decoded from the chain --");
  for (const p of PROBES) {
    const c = probeEvidence[p.probe];
    console.log(`  ${p.probe.padEnd(58)} n=${String(c.txs).padStart(5)}  rej=${String(c.rejected).padStart(5)}  ` +
      `acc=${String(c.accepted).padStart(3)}  gas=${String(c.meanGasPerTx).padStart(7)}  ` +
      `guard=${Object.keys(c.reasons).join(" / ") || "n/a"}${c.everyDecodedReasonWasTheExpectedGuard ? "" : "  *** UNEXPECTED"}`);
  }
  if (classesNotDriven.length) console.log(`  *** CLASSES NOT DRIVEN: ${classesNotDriven.join(", ")}`);
  console.log(`  parked adversary cohort unchanged in every arm: ${parkedUnchangedAll}`);
  console.log(`\n-- safety --\n  ${experiment.safety.verdict}`);
  console.log(`  honest failed: ${totalHonestFailed} | wrong settlements: ${totalWrong} | ` +
    `adversarial accepted: ${totalAccepted} / ${totalRejected + totalAccepted}`);
  console.log(`  max |per-swap gas delta| anywhere: ${maxAbsPerSwapGasDelta}`);
  console.log(`\nSaved -> ${OUT}`);
  console.log(`Real Bitcoin work: ${JSON.stringify(btcWork)}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
