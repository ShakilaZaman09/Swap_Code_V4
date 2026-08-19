/**
 * SATURATION BENCHMARK (V4) — "where does it actually break?"
 * ============================================================================
 * scripts/benchmarkConcurrent.ts answers "what does a swap cost under load". It does NOT
 * answer "what is the ceiling", for two reasons a referee will find immediately:
 *
 *   (a) It ran on Hardhat's DEFAULT block gas limit, which this harness measured to be
 *       60,000,000 — TWICE mainnet's 30,000,000. Blocks therefore held twice as much work
 *       as a real Ethereum block ever could.
 *   (b) It mines with `drain()` — evm_mine in a tight loop until the pool is empty. There
 *       is no slot cadence, so offered load can never exceed service rate and no queue can
 *       ever build. A flat throughput line under those conditions demonstrates nothing.
 *
 * This script fixes both and reports what breaks first.
 *
 *   FIX (a)  evm_setBlockGasLimit(30,000,000) is applied after every hardhat_reset and
 *            re-asserted against a mined block. Mainnet's limit, not Hardhat's.
 *   FIX (b)  Experiment C mines EXACTLY ONE BLOCK PER SLOT and injects load open-loop, so
 *            offered rate and service rate are independent and the pending pool is free to
 *            diverge. That is the only configuration in which "the ceiling" is a
 *            measurable quantity rather than an artefact of how fast the harness loops.
 *
 * ============================================================================
 *  THE FOUR EXPERIMENTS
 * ============================================================================
 * A. BLOCK FILL          At each load level, every block mined inside the timed window is
 *                        recorded (txs, gasUsed, gasUsed/gasLimit). Gives the observed
 *                        packing density and therefore an EMPIRICAL swaps-per-block,
 *                        instead of dividing 30M by a gas figure.
 *
 * B. KNEE                N is swept over a 32x range. execMs, per-swap latency, blocks
 *                        consumed, submit-vs-mine split. The N at which per-swap latency
 *                        departs from its small-N baseline is reported with the size of
 *                        the departure. If nothing departs, that is reported too — and it
 *                        is then a statement about the harness, not about the protocol.
 *
 * C. QUEUEING            Open loop, one block per slot, five-stage pipeline. lambda swaps
 *                        are admitted per slot; every swap whose previous stage is MINED
 *                        submits its next stage; then exactly one block is mined. Backlog
 *                        = submitted - mined is exact (nothing is dropped or replaced, and
 *                        this is verified at the end). Run below, at and above capacity.
 *                        Steady-state COMPLETIONS PER BLOCK is the headline empirical
 *                        swaps-per-block: it is measured at saturation with a realistic
 *                        stage mix, which is exactly the mainnet-analogous quantity.
 *
 * D. SHARED RELAY        BTCMirror.submitHeader is the one contract every swap touches.
 *                        The header phases are mined in their own blocks, so their gas is
 *                        read straight off those blocks: headerGas / totalGas at every N.
 *                        All N swaps in a level are proved against ONE Bitcoin lock block
 *                        and ONE Bitcoin redeem block — i.e. the worst case for a shared
 *                        relay, "many swaps needing proofs from the same Bitcoin block".
 *
 * E. BITCOIN LEG         The real weight of the real funding block and the real redeem
 *                        block is read back from bitcoind, so the Bitcoin-side ceiling is
 *                        MEASURED (4,000,000 WU / measured per-swap weight) and not
 *                        assumed from a textbook vB figure.
 *
 * ============================================================================
 *  DELIBERATE DEVIATIONS (each one recorded in the output JSON)
 * ============================================================================
 *  1. Block gas limit pinned to 30,000,000 (mainnet). This is the point of the script.
 *  2. EIP-1559 base fee pinned to 0 at the start of every level. With blocks running 100%
 *     full the base fee would otherwise compound 12.5% per block and evict queued
 *     transactions on fee grounds — which would masquerade as a capacity limit. We are
 *     measuring capacity, so the fee market is removed. (Measured: with base fee seeded at
 *     0, EDR raises it by 1 wei per full block, i.e. never enough to matter.)
 *  3. Explicit maxFeePerGas/maxPriorityFeePerGas on every transaction, so no
 *     eth_getFeeData round trip sits inside the timed window and no transaction can stall
 *     on fees. eth_estimateGas is left ON, exactly as in benchmarkConcurrent.ts, so the
 *     submit-side cost stays comparable with that sweep.
 *  4. Experiment C uses a different signer per lifecycle stage (only lockEth is forced to
 *     alice by the contract). Same-sender nonce ordering would otherwise couple stages
 *     into one head-of-line queue, which is a property of the harness's account layout
 *     and not of the protocol.
 *  5. Experiment C relays its 4 headers and mines them BEFORE the slot loop. The relay is
 *     measured separately in D; leaving it inside the loop would conflate a one-off
 *     barrier with the steady-state service rate.
 *
 * BITCOIN IS REAL THROUGHOUT. Every level funds N real P2WSH HTLCs from the live regtest
 * wallet, spends every one of them through the REDEEM leaf with a signature Bitcoin Core
 * validates against OP_SHA256 <H>, confirms both batches in real blocks, buries them under
 * minConf real blocks, and reads real Merkle paths out of them. No BtcSimNode, no fixture.
 *
 * The one harness artefact that must be labelled wherever it appears: btcPrepMs. The N
 * HTLCs are funded SEQUENTIALLY from ONE wallet whose UTXO set fragments as it goes. That
 * is a property of the measurement rig, not of the protocol, and it is untimed.
 *
 * Out: Final_Result_For_Paper/Scalability/saturation.json
 * Run: npx hardhat run scripts/benchmarkSaturation.ts
 * Smoke: COUNTS=25,50 REPS=1,1 LAMBDAS=8,16 SLOTS=8 ADMIT_SLOTS=5 \
 *        OUTJSON=/tmp/sat.smoke.json npx hardhat run scripts/benchmarkSaturation.ts
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import * as bitcoin from "bitcoinjs-lib";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof, hash256, MerkleProof } from "../src/btc/merkle";
import { IBtcRpc } from "../src/btc/iface";
import {
  rpc, strip, hx, newSecret, buildScript,
  MIN_CONF, MIN_MARGIN, REORG_WINDOW, FEE_SATS,
} from "./realBtc";
import { btcRpcConfig } from "../src/config";

// ------------------------------------------------------------------ knobs

/** Mainnet Ethereum block gas limit. The whole point of this script. */
const BLOCK_GAS_LIMIT = parseInt(process.env.BLOCK_GAS_LIMIT || "30000000", 10);
/** Mainnet slot time, used ONLY to convert swaps/block into swaps/second (DERIVED). */
const ETH_SLOT_SECONDS = Number(process.env.ETH_SLOT_SECONDS || 12);
/** Bitcoin block weight limit and target interval, for the Bitcoin-side ceiling. */
const BTC_BLOCK_WEIGHT = 4_000_000;
const BTC_BLOCK_SECONDS = 600;

const COUNTS = (process.env.COUNTS || "50,100,200,400,800,1200,1600")
  .split(",").map((x) => parseInt(x.trim(), 10));
/** Repetitions per level, aligned with COUNTS (last value repeats if the list is short). */
const REPS = (process.env.REPS || "3,2,2,2,1,1,1")
  .split(",").map((x) => parseInt(x.trim(), 10));
const repsFor = (i: number) => REPS[Math.min(i, REPS.length - 1)] || 1;

const POOL = parseInt(process.env.POOL || "64", 10);

const LAMBDAS = (process.env.LAMBDAS || "32,64,96")
  .split(",").map((x) => parseInt(x.trim(), 10));
const SLOTS = parseInt(process.env.SLOTS || "28", 10);
const ADMIT_SLOTS = parseInt(process.env.ADMIT_SLOTS || "20", 10);

/** Levels at which the harness-default-gas-limit CONTROL is also run (see deviation 7). */
const PACK_CONTROL_AT = (process.env.PACK_CONTROL_AT || "400")
  .split(",").filter(Boolean).map((x) => parseInt(x.trim(), 10));
/** Real HTLC fundings offered to ONE real Bitcoin block in experiment E. 0 disables. */
const BTC_FILL_K = parseInt(process.env.BTC_FILL_K || "8000", 10);
const SKIP_SWEEP = process.env.SKIP_SWEEP === "1";
const SKIP_QUEUE = process.env.SKIP_QUEUE === "1";

const AMOUNT_BTC = 0.001;
const AMOUNT_SATS = Math.round(AMOUNT_BTC * 1e8);

/** Fees pinned: see deviation (3). 1 gwei cap against a base fee pinned at 0. */
const FEE = { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n };
/**
 * Safety margin on the per-stage transaction gas limit. See deviation (7): the limit has
 * to be pinned tight or EDR's block builder cannot fill a block at all.
 */
const GAS_MARGIN = Number(process.env.GAS_MARGIN || 1.15);
/**
 * Hardhat's own default transaction gas limit on this network, measured (not assumed) by
 * reading tx.gasLimit off an unpinned transaction: 2^24. Used for the packing control.
 */
const HARDHAT_DEFAULT_TX_GAS = 16_777_216;

const OUT = process.env.OUTJSON || "Final_Result_For_Paper/Scalability/saturation.json";

/** Real Bitcoin work performed by THIS script. */
const btcWork = { p2wshFunded: 0, redeemLeafSpent: 0, blocksMined: 0, merkleProofs: 0 };

// ------------------------------------------------------------------ small helpers

async function mapPool<T, R>(items: T[], limit: number, fn: (it: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let idx = 0;
  async function worker() { while (idx < items.length) { const i = idx++; out[i] = await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
const median = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y); const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
/** Least-squares slope of y on x. */
function slope(x: number[], y: number[]): number {
  const n = x.length; if (n < 2) return 0;
  const mx = mean(x), my = mean(y);
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (x[i] - mx) * (y[i] - my); den += (x[i] - mx) ** 2; }
  return den === 0 ? 0 : num / den;
}
const r2 = (x: number[], y: number[], m: number, b: number) => {
  const my = mean(y);
  let ss = 0, st = 0;
  for (let i = 0; i < x.length; i++) { ss += (y[i] - (m * x[i] + b)) ** 2; st += (y[i] - my) ** 2; }
  return st === 0 ? 1 : 1 - ss / st;
};

function cachingRpc(base: IBtcRpc): IBtcRpc {
  const memo = new Map<string, Promise<any>>();
  const once = (k: string, f: () => Promise<any>) => {
    let p = memo.get(k); if (!p) { p = f(); memo.set(k, p); } return p;
  };
  return {
    ...base,
    getBlock: (h: string, v = 1) => once(`b:${h}:${v}`, () => base.getBlock(h, v)),
    getBlockHeader: (h: string, v = false) => once(`h:${h}:${v}`, () => base.getBlockHeader(h, v)),
  } as IBtcRpc;
}

// ------------------------------------------------------------------ batched Merkle

/**
 * buildMerkleProof() in src/btc/merkle.ts rebuilds the whole tree for EVERY proof, which is
 * O(nTx) per proof and O(nTx^2) for a block full of our HTLCs. This builds the levels ONCE
 * and reads every proof out of them. It is byte-for-byte the same tree (same duplicate-
 * last-node rule); `verifyBatchedMerkle` below cross-checks a sample against the shared
 * implementation on every run and the result is recorded in the output JSON, so the
 * speed-up can never silently change a proof.
 */
function buildAllProofs(txidsDisplay: string[], wanted: string[], headerHex: string, height: number) {
  const idxOf = new Map<string, number>();
  txidsDisplay.forEach((t, i) => idxOf.set(t, i));
  const levels: Buffer[][] = [];
  let level: Buffer[] = txidsDisplay.map((t) => Buffer.from(t, "hex").reverse());
  while (level.length > 1) {
    if (level.length % 2 === 1) level = level.concat([level[level.length - 1]]);
    levels.push(level);
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(hash256(Buffer.concat([level[i], level[i + 1]])));
    level = next;
  }
  const root = level[0] ?? (txidsDisplay.length ? Buffer.from(txidsDisplay[0], "hex").reverse() : Buffer.alloc(32));
  const header = Buffer.from(headerHex, "hex");
  const blockHashLE = hash256(header);
  const hxb = (b: Buffer) => "0x" + b.toString("hex");
  const out = new Map<string, MerkleProof>();
  for (const txid of wanted) {
    const index = idxOf.get(txid);
    if (index === undefined) throw new Error(`tx ${txid} not in block`);
    let idx = index; const proof: Buffer[] = [];
    for (const lv of levels) { proof.push(lv[idx ^ 1]); idx >>= 1; }
    out.set(txid, {
      blockHashLE: hxb(blockHashLE), header: hxb(header), height,
      txidLE: hxb(Buffer.from(txid, "hex").reverse()),
      proof: proof.map(hxb), index, root: hxb(root),
    });
  }
  return { proofs: out, depth: levels.length };
}

async function verifyBatchedMerkle(blockHash: string, txids: string[], got: Map<string, MerkleProof>) {
  const cached = cachingRpc(rpc);
  const sample = txids.length <= 3 ? txids : [txids[0], txids[txids.length >> 1], txids[txids.length - 1]];
  for (const t of sample) {
    const ref = await buildMerkleProof(cached, blockHash, t);
    const mine = got.get(t)!;
    const same = ref.root === mine.root && ref.index === mine.index &&
      ref.blockHashLE === mine.blockHashLE && ref.header === mine.header &&
      ref.height === mine.height && JSON.stringify(ref.proof) === JSON.stringify(mine.proof);
    if (!same) throw new Error(`batched Merkle proof differs from src/btc/merkle.ts for ${t}`);
  }
  return sample.length;
}

// ------------------------------------------------------------------ real Bitcoin prep

type Prepped = {
  secret: string; hashlock: string; swapId: string;
  script: Buffer; scriptHex: string; scriptPubKey: Buffer; address: string; cltv: number;
  aKey: any; bKey: any;
  fundTxid: string; fundRaw: string; vout: number; valueSats: number;
  redeemTxid: string; redeemRaw: string;
  lockProof: MerkleProof; redeemProof: MerkleProof;
};
type Batch = {
  swaps: Prepped[];
  lockHeight: number; redeemHeight: number;
  headerAt: Map<number, string>;
  btcPrepMs: number; splitMs: number;
  merkleDepth: { lock: number; redeem: number };
  merkleCrossChecked: number;
  btcBlocks: any;
};

/**
 * ===========================================================================
 *  WHY THE FUNDING INPUTS ARE PRE-SPLIT
 * ===========================================================================
 * MEASURED: funding N HTLCs through `fundrawtransaction` costs 0.4-1.3 s per HTLC and
 * degrades as the run proceeds, because Core re-runs coin selection over a ~9,000-output
 * wallet that the harness itself keeps fragmenting. It also makes the funding transaction
 * 1-in-many-out or many-in-2-out at Core's discretion — measured median 276 vB — so the
 * Bitcoin-side weight would be a statement about this wallet's UTXO set, not about the
 * protocol.
 *
 * So each level first mints exactly N single-purpose 0.0025 BTC outputs in one splitter
 * transaction, confirms them, and then funds each HTLC from exactly one of them. Every
 * funding transaction is then the canonical 1-input / 2-output shape (HTLC + change) that
 * per_state_cost.json's 153 vB "Lock (no OP_RETURN)" row describes, coin selection is out
 * of the loop, and the per-swap Bitcoin weight this script reports is the protocol's.
 *
 * Everything stays REAL: real wallet coins, real signatures from
 * signrawtransactionwithwallet, real broadcast, real confirmation. The splitter is prep
 * and is not counted as per-swap Bitcoin cost.
 */
const SPLIT_SATS = 250_000;      // per funding input
const FUND_CHANGE_SATS = 148_000; // 250,000 - 100,000 HTLC - 2,000 fee
const btc = (sats: number) => +(sats / 1e8).toFixed(8);

type Utxo = { txid: string; vout: number; amount: number };

/** Mint exactly `n` single-purpose funding inputs, confirmed. */
async function preSplit(n: number, changeAddr: string): Promise<Utxo[]> {
  const splitAddr = await rpc.getNewAddress();
  const CHUNK = 1500;
  const all = await rpc.call<any[]>("listunspent", [1, 9999999], true);
  const big = all.filter(u => u.spendable && u.amount > 0).sort((a, b) => b.amount - a.amount);
  let bi = 0;
  for (let done = 0; done < n; done += CHUNK) {
    const k = Math.min(CHUNK, n - done);
    const need = (k * SPLIT_SATS + 1_000_000) / 1e8;   // outputs + 0.01 BTC splitter fee
    while (bi < big.length && big[bi].amount < need) bi++;
    if (bi >= big.length) throw new Error(`no wallet UTXO >= ${need} BTC to split ${k} funding inputs`);
    const u = big[bi++];
    // Built locally: createrawtransaction refuses duplicate output addresses, and the
    // splitter is by definition k identical outputs. The wallet still signs the input.
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    tx.addInput(Buffer.from(u.txid, "hex").reverse(), u.vout);
    const splitSpk = bitcoin.address.toOutputScript(splitAddr, bitcoin.networks.regtest);
    for (let i = 0; i < k; i++) tx.addOutput(splitSpk, SPLIT_SATS as any);
    const changeSats = Math.round(u.amount * 1e8) - k * SPLIT_SATS - 1_000_000;
    if (changeSats > 1000)
      tx.addOutput(bitcoin.address.toOutputScript(changeAddr, bitcoin.networks.regtest), changeSats as any);
    const signed = await rpc.call<any>("signrawtransactionwithwallet", [tx.toHex()]);
    if (!signed.complete) throw new Error(`splitter not fully signed: ${JSON.stringify(signed.errors)?.slice(0, 200)}`);
    await rpc.sendRawTransaction(signed.hex);
  }
  await rpc.generateToAddress(1, changeAddr); btcWork.blocksMined++;
  const fresh = await rpc.call<any[]>("listunspent", [1, 9999999, [splitAddr]], true);
  const usable = fresh.filter(u => Math.round(u.amount * 1e8) === SPLIT_SATS);
  if (usable.length < n) throw new Error(`pre-split produced ${usable.length} inputs, need ${n}`);
  return usable.slice(0, n).map(u => ({ txid: u.txid, vout: u.vout, amount: u.amount }));
}

/** One HTLC funded from exactly one pre-split input: 1 in, 2 out, no coin selection. */
async function fundHtlcFromUtxo(address: string, u: Utxo, changeAddr: string) {
  const raw = await rpc.call<string>("createrawtransaction",
    [[{ txid: u.txid, vout: u.vout }],
     [{ [address]: btc(AMOUNT_SATS) }, { [changeAddr]: btc(FUND_CHANGE_SATS) }]], false);
  const signed = await rpc.call<any>("signrawtransactionwithwallet", [raw]);
  if (!signed.complete) throw new Error(`funding not fully signed: ${JSON.stringify(signed.errors)?.slice(0, 200)}`);
  const txid = await rpc.sendRawTransaction(signed.hex);
  btcWork.p2wshFunded++;
  return { txid, signedHex: signed.hex };
}
function voutOf(signedHex: string, spk: Buffer) {
  const tx = bitcoin.Transaction.fromHex(signedHex);
  for (let i = 0; i < tx.outs.length; i++)
    if (Buffer.from(tx.outs[i].script).equals(spk)) return { vout: i, valueSats: Number(tx.outs[i].value) };
  throw new Error("HTLC output not found in funding tx");
}

/** Real weight/size of the two blocks that carry the batch, plus a sample of real txs. */
async function btcBlockStats(lockBlk: string, redeemBlk: string, fundSample: string[], redeemSample: string[]) {
  const g = async (h: string) => {
    const b = await rpc.getBlock(h, 1);
    return { hash: h, height: b.height, nTx: b.nTx ?? b.tx.length, size: b.size, weight: b.weight, strippedsize: b.strippedsize };
  };
  const vs = async (ids: string[]) => {
    const out: { vsize: number; weight: number; vin: number; vout: number }[] = [];
    for (const t of ids) {
      const r = await rpc.getRawTransaction(t, true);
      out.push({ vsize: r.vsize, weight: r.weight, vin: r.vin.length, vout: r.vout.length });
    }
    return out;
  };
  const fs_ = await vs(fundSample), rs_ = await vs(redeemSample);
  return {
    lockBlock: await g(lockBlk), redeemBlock: await g(redeemBlk),
    fundTxSample: { n: fs_.length, medianVsize: median(fs_.map(x => x.vsize)), medianWeight: median(fs_.map(x => x.weight)), medianVin: median(fs_.map(x => x.vin)), medianVout: median(fs_.map(x => x.vout)) },
    redeemTxSample: { n: rs_.length, medianVsize: median(rs_.map(x => x.vsize)), medianWeight: median(rs_.map(x => x.weight)), medianVin: median(rs_.map(x => x.vin)), medianVout: median(rs_.map(x => x.vout)) },
  };
}

/**
 * REAL prep for N swaps. All N fundings are broadcast before ONE block is generated, so a
 * single relayed header covers all N inclusion proofs — this is deliberately the WORST
 * case for a shared relay and the case experiment D is about.
 */
async function prepare(N: number, mineAddr: string, sinkAddr: string, tag: string): Promise<Batch> {
  const t0 = Date.now();
  const inputs = await preSplit(N, mineAddr);
  const tSplit = Date.now() - t0;
  const tip = await rpc.getBlockCount();

  const base: any[] = [];
  for (let i = 0; i < N; i++) {
    const { secret, hashlock } = newSecret();
    const aKey = htlc.makeKeyPair(), bKey = htlc.makeKeyPair();
    const cltv = tip + 50;
    const script = buildScript(hashlock, cltv, aKey, bKey);
    const h = htlc.htlcFromScript(script);
    base.push({ secret, hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)), aKey, bKey,
      script, scriptHex: hx(script), scriptPubKey: h.scriptPubKey, address: h.address, cltv });
  }

  const funded: any[] = [];
  for (let i = 0; i < base.length; i++) {
    const b = base[i];
    const { txid, signedHex } = await fundHtlcFromUtxo(b.address, inputs[i], mineAddr);
    const o = voutOf(signedHex, b.scriptPubKey);
    funded.push({ ...b, fundTxid: txid, fundRaw: strip(signedHex), vout: o.vout, valueSats: o.valueSats });
  }
  const [lockBlk] = await rpc.generateToAddress(1, mineAddr); btcWork.blocksMined++;
  const lockHeight = (await rpc.getBlockHeader(lockBlk, true)).height;

  const redeemed: any[] = [];
  for (const f of funded) {
    const hex = htlc.buildRedeemTx({
      prevTxid: f.fundTxid, prevVout: f.vout, prevValueSats: f.valueSats,
      redeemScript: f.script, secret: Buffer.from(f.secret.slice(2), "hex"),
      // Redeem proceeds go to an address the WALLET DOES NOT OWN. Sending them back to the
      // wallet is what fragments its UTXO set into tens of thousands of dust outputs and
      // is the real cause of the superlinear prep time reported elsewhere.
      toAddress: sinkAddr, feeSats: FEE_SATS, signer: f.aKey,
    });
    const txid = await rpc.sendRawTransaction(hex); btcWork.redeemLeafSpent++;
    redeemed.push({ ...f, redeemTxid: txid, redeemRaw: strip(hex) });
  }
  const [redeemBlk] = await rpc.generateToAddress(1, mineAddr); btcWork.blocksMined++;
  const redeemHeight = (await rpc.getBlockHeader(redeemBlk, true)).height;

  const need = redeemHeight + MIN_CONF - 1 - (await rpc.getBlockCount());
  if (need > 0) { await rpc.generateToAddress(need, mineAddr); btcWork.blocksMined += need; }

  // Batched proofs, cross-checked against the shared implementation.
  const lockBlkJson = await rpc.getBlock(lockBlk, 1);
  const redeemBlkJson = await rpc.getBlock(redeemBlk, 1);
  const lockHdr = (await rpc.getBlockHeader(lockBlk, false)) as string;
  const redeemHdr = (await rpc.getBlockHeader(redeemBlk, false)) as string;
  const lp = buildAllProofs(lockBlkJson.tx, redeemed.map(r => r.fundTxid), lockHdr, lockHeight);
  const rp = buildAllProofs(redeemBlkJson.tx, redeemed.map(r => r.redeemTxid), redeemHdr, redeemHeight);
  const checked = (await verifyBatchedMerkle(lockBlk, redeemed.map(r => r.fundTxid), lp.proofs))
                + (await verifyBatchedMerkle(redeemBlk, redeemed.map(r => r.redeemTxid), rp.proofs));
  btcWork.merkleProofs += 2 * N;

  const swaps: Prepped[] = redeemed.map(r => ({
    ...r, lockProof: lp.proofs.get(r.fundTxid)!, redeemProof: rp.proofs.get(r.redeemTxid)!,
  }));

  const headerAt = new Map<number, string>();
  for (let h = lockHeight; h <= redeemHeight + MIN_CONF - 1; h++) {
    const bh = await rpc.getBlockHash(h);
    headerAt.set(h, "0x" + ((await rpc.getBlockHeader(bh, false)) as string));
  }

  const sampleN = Math.min(25, N);
  const stats = await btcBlockStats(lockBlk, redeemBlk,
    redeemed.slice(0, sampleN).map(r => r.fundTxid), redeemed.slice(0, sampleN).map(r => r.redeemTxid));

  const btcPrepMs = Date.now() - t0;
  console.log(`    [prep ${tag}] N=${N} real BTC prep ${btcPrepMs} ms (split ${tSplit} ms) ` +
    `= ${(btcPrepMs / N).toFixed(0)} ms/swap UNTIMED harness cost | fundTx ${stats.fundTxSample.medianVsize} vB ` +
    `redeemTx ${stats.redeemTxSample.medianVsize} vB | lockBlk w=${stats.lockBlock.weight} nTx=${stats.lockBlock.nTx} ` +
    `| merkleDepth ${lp.depth}/${rp.depth}`);
  return { swaps, lockHeight, redeemHeight, headerAt, btcPrepMs, splitMs: tSplit,
    merkleDepth: { lock: lp.depth, redeem: rp.depth }, merkleCrossChecked: checked, btcBlocks: stats };
}

// ============================================================ EXPERIMENT E (empirical)

/**
 * FILL A REAL BITCOIN BLOCK. Broadcast K real P2WSH HTLC fundings — more than one block can
 * hold — and mine ONE block. What confirms is Bitcoin's own answer to "how many swap
 * transactions fit", read off the chain instead of divided out of a vB figure.
 */
async function btcBlockFillProbe(K: number, mineAddr: string): Promise<any> {
  const t0 = Date.now();
  const inputs = await preSplit(K, mineAddr);
  const tip = await rpc.getBlockCount();
  const txids: string[] = [];
  for (let i = 0; i < K; i++) {
    const { secret, hashlock } = newSecret();
    const aKey = htlc.makeKeyPair(), bKey = htlc.makeKeyPair();
    const script = buildScript(hashlock, tip + 50, aKey, bKey);
    const h = htlc.htlcFromScript(script);
    const { txid } = await fundHtlcFromUtxo(h.address, inputs[i], mineAddr);
    txids.push(txid);
  }
  const before = await rpc.call<any>("getmempoolinfo", [], false);
  const [blk] = await rpc.generateToAddress(1, mineAddr); btcWork.blocksMined++;
  const b = await rpc.getBlock(blk, 1);
  const after = await rpc.call<any>("getmempoolinfo", [], false);
  const inBlock = new Set<string>(b.tx);
  const confirmed = txids.filter(t => inBlock.has(t)).length;
  // clear whatever did not fit so the testbed is left clean
  let cleanup = 0;
  while ((await rpc.call<any>("getmempoolinfo", [], false)).size > 0 && cleanup < 20) {
    await rpc.generateToAddress(1, mineAddr); btcWork.blocksMined++; cleanup++;
  }
  const sample = await rpc.getRawTransaction(txids[0], true);
  return {
    offeredFundingTxs: K,
    confirmedInOneBlock: confirmed,
    blockNTx: b.nTx ?? b.tx.length, blockWeight: b.weight, blockSize: b.size, blockStrippedSize: b.strippedsize,
    mempoolBeforeMine: { txs: before.size, vsize: before.bytes ?? null },
    mempoolAfterMine: { txs: after.size, vsize: after.bytes ?? null },
    leftUnconfirmed: K - confirmed,
    fundingTxVsize: sample.vsize, fundingTxWeight: sample.weight,
    consensusWeightLimit: BTC_BLOCK_WEIGHT,
    blockWeightUsedFraction: +(b.weight / BTC_BLOCK_WEIGHT).toFixed(4),
    coreDefaultBlockMaxWeight: 3996000,
    elapsedMs: Date.now() - t0,
    note: "confirmedInOneBlock is what Bitcoin Core actually put in a block; it is bounded by Core's default -blockmaxweight (3,996,000 WU), which is below the 4,000,000 WU consensus limit. Both numbers are reported so the ceiling is not overstated.",
  };
}

// ------------------------------------------------------------------ EVM harness

const provider = ethers.provider;

async function applyMainnetBlock() {
  await provider.send("evm_setBlockGasLimit", ["0x" + BLOCK_GAS_LIMIT.toString(16)]);
  await provider.send("hardhat_setNextBlockBaseFeePerGas", ["0x0"]);
}
async function deploy() {
  const btcMirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await btcMirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  return { swap, btcMirror };
}
type BlkRec = { n: number; phase: string; txs: number; gasUsed: number; gasLimit: number; fill: number };

/**
 * ===========================================================================
 *  WHY EVERY TRANSACTION CARRIES AN EXPLICIT, TIGHT GAS LIMIT
 * ===========================================================================
 * Measured, not assumed. hardhat-ethers does NOT call eth_estimateGas: it stamps the
 * network's default `gas` on every transaction, which on this network is 16,777,216 (read
 * straight off tx.gasLimit; eth_estimateGas, when called explicitly, returns the exact
 * gasUsed — 138,239 for propose, to the gas).
 *
 * EDR's block builder admits a transaction only while
 *        blockGasLimit - cumulativeGasUsed  >=  tx.gasLimit
 * so with a 16,777,216 limit on every transaction a 30,000,000-gas block STOPS once it has
 * used 13,222,784 gas — 44.1% — no matter how many transactions are pending. Confirmed
 * exactly: 96 propose transactions x 138,236 = 13,270,656, and the 97th is refused.
 *
 * That ceiling is a property of the harness, not of Ethereum. A real block builder
 * simulates and packs by ACTUAL gas, reaching ~100% fill; a real user's wallet sets a gas
 * limit a few percent above the estimate. Pinning gasLimit = ceil(measured gasUsed x
 * GAS_MARGIN) reproduces both. The margin is stated in the output, the calibration gas
 * figures are stored alongside it, and a control level is run with the harness default so
 * the artefact itself is on the record rather than hidden.
 */
/**
 * The gas limit must cover the gas the transaction NEEDS, which is not the gas the receipt
 * REPORTS. finalizeRedeem clears hashlockActive[H] (non-zero -> zero) and earns an
 * EIP-3529 refund that is subtracted only at the end, so its receipt says ~47,000 while it
 * genuinely consumes ~51,800 during execution. Pinning from the receipt therefore produced
 * out-of-gas reverts at exactly the pinned value. `need` is eth_estimateGas (refund-aware,
 * and exact on this node), `used` is the receipt; the limit is taken from max(need, used).
 */
type Stage = { need: number; used: number };
type Cal = { propose: Stage; lockEth: Stage; mirrorBtcLock: Stage; mirrorBtcRedeem: Stage;
             finalizeRedeem: Stage; submitHeader: Stage };
const pin = (s: Stage) => ({ gasLimit: Math.ceil(Math.max(s.need, s.used) * GAS_MARGIN) });

async function resetAndDeploy() {
  await provider.send("hardhat_reset", []);
  await applyMainnetBlock();
  const sgn = await ethers.getSigners();
  const c = await deploy();
  // Assert the cap is really in force on a mined block, every time.
  const b = await provider.getBlock("latest");
  if (Number(b!.gasLimit) !== BLOCK_GAS_LIMIT)
    throw new Error(`block gas limit is ${b!.gasLimit}, expected ${BLOCK_GAS_LIMIT}`);
  return { ...c, sgn };
}

/**
 * Run REAL lifecycles with auto-mine on, on a throw-away deployment, and report the gas
 * each stage actually burns. Two swaps are used and the MAXIMUM is taken, so a one-off
 * first-write cost cannot make the pinned limit too small.
 */
async function calibrate(batch: Batch): Promise<Cal> {
  const { swap, btcMirror, sgn } = await resetAndDeploy();
  const [deployer, alice, bob] = sgn;
  await provider.send("evm_setAutomine", [true]);
  const now = (await provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;
  const amountEth = ethers.parseEther("0.001");
  const zero = (): Stage => ({ need: 0, used: 0 });
  const acc: Cal = { propose: zero(), lockEth: zero(), mirrorBtcLock: zero(),
                     mirrorBtcRedeem: zero(), finalizeRedeem: zero(), submitHeader: zero() };
  /** estimateGas first (what the transaction NEEDS), then send it (what it REPORTS). */
  const run = async (k: keyof Cal, fn: any, args: any[], over: any = {}) => {
    const need = Number(await fn.estimateGas(...args, over));
    const used = Number((await (await fn(...args, over)).wait()).gasUsed);
    acc[k] = { need: Math.max(acc[k].need, need), used: Math.max(acc[k].used, used) };
  };

  const picks = [batch.swaps[batch.swaps.length - 1], batch.swaps[Math.max(0, batch.swaps.length - 2)]];
  let headersDone = batch.lockHeight;
  for (const s of picks) {
    await run("propose", swap.propose,
      [s.swapId, alice.address, bob.address, amountEth, AMOUNT_SATS, s.hashlock, T_E, T_B]);
    await run("lockEth", swap.connect(alice).lockEth, [s.swapId], { value: amountEth });
    for (; headersDone <= batch.lockHeight + MIN_CONF - 1; headersDone++)
      await run("submitHeader", btcMirror.submitHeader, [batch.headerAt.get(headersDone), headersDone]);
    await run("mirrorBtcLock", swap.mirrorBtcLock, [s.swapId, s.fundRaw, s.scriptHex, s.vout,
      s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index]);
    for (; headersDone <= batch.redeemHeight + MIN_CONF - 1; headersDone++)
      await run("submitHeader", btcMirror.submitHeader, [batch.headerAt.get(headersDone), headersDone]);
    await run("mirrorBtcRedeem", swap.mirrorBtcRedeem, [s.swapId, s.secret, s.redeemRaw,
      s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index]);
    await run("finalizeRedeem", swap.finalizeRedeem, [s.swapId]);
  }
  return acc;
}

// ================================================================= EXPERIMENT A + B

/**
 * @param packing "tight"           — gasLimit = ceil(calibrated gasUsed * GAS_MARGIN)
 *                "hardhat-default" — gasLimit left to hardhat (16,777,216). CONTROL ONLY:
 *                                    this is the configuration concurrent_runs.json ran in
 *                                    and it caps every block at 44.1% of the gas limit.
 */
async function runLevel(N: number, batch: Batch, rep: number, cal: Cal,
                        packing: "tight" | "hardhat-default" = "tight") {
  const tight = packing === "tight";
  const G = {
    propose: tight ? pin(cal.propose) : {},
    lockEth: tight ? pin(cal.lockEth) : {},
    mirrorBtcLock: tight ? pin(cal.mirrorBtcLock) : {},
    mirrorBtcRedeem: tight ? pin(cal.mirrorBtcRedeem) : {},
    finalizeRedeem: tight ? pin(cal.finalizeRedeem) : {},
    submitHeader: tight ? pin(cal.submitHeader) : {},
  };
  const { swap, btcMirror, sgn } = await resetAndDeploy();
  const [deployer, alice, bob] = sgn;
  const swaps = batch.swaps.slice(0, N);

  const amountEth = ethers.parseEther("0.001");
  const now = (await provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;

  await provider.send("evm_setAutomine", [false]);
  const blocks: BlkRec[] = [];
  let emptyDrainBlocks = 0;
  const drain = async (phase: string) => {
    for (;;) {
      await provider.send("evm_mine", []);
      const blk = await provider.getBlock("latest");
      if (!blk) break;
      if (blk.transactions.length === 0) { emptyDrainBlocks++; break; }
      blocks.push({ n: blk.number, phase, txs: blk.transactions.length,
        gasUsed: Number(blk.gasUsed), gasLimit: Number(blk.gasLimit),
        fill: Number(blk.gasUsed) / Number(blk.gasLimit) });
    }
  };

  const resp: any[] = [];
  let nextHeader = batch.lockHeight;
  const relayTo = async (target: number) => {
    for (; nextHeader <= target; nextHeader++)
      resp.push(await btcMirror.submitHeader(batch.headerAt.get(nextHeader), nextHeader, { ...FEE, ...G.submitHeader }));
  };

  const phaseMs: Record<string, number> = {};
  let tPhase = 0;
  const mark = (k: string) => { const t = Date.now(); phaseMs[k] = t - tPhase; tPhase = t; };

  const t0 = Date.now(); tPhase = t0;

  let nonce = await provider.getTransactionCount(deployer.address, "pending");
  resp.push(...await mapPool(swaps, POOL, (s, i) => swap.propose(
    s.swapId, alice.address, bob.address, amountEth, AMOUNT_SATS, s.hashlock, T_E, T_B,
    { nonce: nonce + i, ...FEE, ...G.propose })));
  mark("proposeSubmit"); await drain("propose"); mark("proposeMine");

  nonce = await provider.getTransactionCount(alice.address, "pending");
  resp.push(...await mapPool(swaps, POOL, (s, i) => swap.connect(alice).lockEth(
    s.swapId, { value: amountEth, nonce: nonce + i, ...FEE, ...G.lockEth })));
  mark("lockEthSubmit"); await drain("lockEth"); mark("lockEthMine");

  await relayTo(batch.lockHeight + MIN_CONF - 1);
  await drain("headers"); mark("lockHeaders");
  nonce = await provider.getTransactionCount(deployer.address, "pending");
  resp.push(...await mapPool(swaps, POOL, (s, i) => swap.mirrorBtcLock(
    s.swapId, s.fundRaw, s.scriptHex, s.vout,
    s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index, { nonce: nonce + i, ...FEE, ...G.mirrorBtcLock })));
  mark("mirrorLockSubmit"); await drain("mirrorLock"); mark("mirrorLockMine");

  await relayTo(batch.redeemHeight + MIN_CONF - 1);
  await drain("headers"); mark("redeemHeaders");
  nonce = await provider.getTransactionCount(deployer.address, "pending");
  resp.push(...await mapPool(swaps, POOL, (s, i) => swap.mirrorBtcRedeem(
    s.swapId, s.secret, s.redeemRaw,
    s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index, { nonce: nonce + i, ...FEE, ...G.mirrorBtcRedeem })));
  mark("mirrorRedeemSubmit"); await drain("mirrorRedeem"); mark("mirrorRedeemMine");

  nonce = await provider.getTransactionCount(deployer.address, "pending");
  resp.push(...await mapPool(swaps, POOL, (s, i) =>
    swap.finalizeRedeem(s.swapId, { nonce: nonce + i, ...FEE, ...G.finalizeRedeem })));
  mark("finalizeSubmit"); await drain("finalize"); mark("finalizeMine");

  const execMs = Date.now() - t0;
  await provider.send("evm_setAutomine", [true]);
  // ------------------------------------------------------------------ untimed checks

  let reverted = 0;
  for (const r of await mapPool(resp, 200, (t: any) => t.wait())) if (Number((r as any).status) !== 1) reverted++;
  if (reverted) throw new Error(`N=${N}: ${reverted}/${resp.length} transactions reverted`);
  for (const i of [0, N >> 1, N - 1]) {
    const st = await swap.swaps(swaps[i].swapId);
    if (Number(st.e) !== 4) throw new Error(`N=${N}: swap ${i} ended in E=${st.e}, expected E4`);
  }

  // ------------------------------------------------------------------ block analysis
  const swapBlocks = blocks.filter(b => b.phase !== "headers");
  const headerBlocks = blocks.filter(b => b.phase === "headers");
  const totalGas = blocks.reduce((a, b) => a + b.gasUsed, 0);
  const headerGas = headerBlocks.reduce((a, b) => a + b.gasUsed, 0);
  const swapGas = totalGas - headerGas;

  // A block is "full" if it is not the last block of its phase — the last one holds the
  // remainder and its fill ratio says nothing about packing density.
  const lastOfPhase = new Set<number>();
  for (const ph of new Set(swapBlocks.map(b => b.phase)))
    lastOfPhase.add(Math.max(...swapBlocks.filter(b => b.phase === ph).map(b => b.n)));
  const fullBlocks = swapBlocks.filter(b => !lastOfPhase.has(b.n));
  // At small N every phase fits in one block, so there is no non-terminal block and the
  // packing density is simply not observable at that load. Report null, never 0.
  const medFullGas = fullBlocks.length ? median(fullBlocks.map(b => b.gasUsed)) : null;
  const medFullFill = fullBlocks.length ? median(fullBlocks.map(b => b.fill)) : null;

  const perPhase: Record<string, any> = {};
  for (const ph of new Set(swapBlocks.map(b => b.phase))) {
    const bs = swapBlocks.filter(b => b.phase === ph);
    const full = bs.filter(b => !lastOfPhase.has(b.n));
    perPhase[ph] = {
      blocks: bs.length, gas: bs.reduce((a, b) => a + b.gasUsed, 0),
      txsPerFullBlock: full.length ? median(full.map(b => b.txs)) : null,
      medianFullFill: full.length ? +median(full.map(b => b.fill)).toFixed(4) : null,
      gasPerTx: Math.round(bs.reduce((a, b) => a + b.gasUsed, 0) / bs.reduce((a, b) => a + b.txs, 0)),
    };
  }

  const gasPerSwapInclHeaders = totalGas / N;
  const gasPerSwapExclHeaders = swapGas / N;
  // Packing-density measure: how many blocks would the swap work occupy if every block were
  // packed as densely as the blocks we actually observed full?  Removes the phase-boundary
  // fragmentation that drain-to-empty batching creates and that a real mempool would not.
  const blocksIfDense = medFullGas ? swapGas / medFullGas : null;
  const submitMs = Object.entries(phaseMs).filter(([k]) => k.endsWith("Submit")).reduce((a, [, v]) => a + v, 0);
  const mineMs = execMs - submitMs;

  return {
    N, rep, packing,
    txGasLimits: tight
      ? { propose: pin(cal.propose).gasLimit, lockEth: pin(cal.lockEth).gasLimit,
          mirrorBtcLock: pin(cal.mirrorBtcLock).gasLimit, mirrorBtcRedeem: pin(cal.mirrorBtcRedeem).gasLimit,
          finalizeRedeem: pin(cal.finalizeRedeem).gasLimit, submitHeader: pin(cal.submitHeader).gasLimit,
          marginOverMaxOfEstimateAndReceipt: GAS_MARGIN }
      : { all: HARDHAT_DEFAULT_TX_GAS, note: "hardhat network default; caps any block at blockGasLimit - 16,777,216" },
    execMs,
    execPerSwapMs: +(execMs / N).toFixed(3),
    throughputSwapsPerSec: +(N / (execMs / 1000)).toFixed(1),
    submitMs, mineMs,
    submitPerSwapMs: +(submitMs / N).toFixed(3), minePerSwapMs: +(mineMs / N).toFixed(3),
    totalGas, headerGas, swapGas,
    gasPerSwapInclHeaders: Math.round(gasPerSwapInclHeaders),
    gasPerSwapExclHeaders: Math.round(gasPerSwapExclHeaders),
    relayGasShare: +(headerGas / totalGas).toFixed(6),
    evmTxs: resp.length, headerTxs: MIN_CONF + 1,
    blocksTotal: blocks.length, swapBlocks: swapBlocks.length, headerBlocks: headerBlocks.length,
    emptyDrainBlocks,
    medianFullBlockGas: medFullGas, medianFullBlockFill: medFullFill === null ? null : +medFullFill.toFixed(4),
    fullBlockCount: fullBlocks.length,
    swapsPerBlockRaw: +(N / swapBlocks.length).toFixed(2),
    swapsPerBlockDense: blocksIfDense === null ? null : +(N / blocksIfDense).toFixed(2),
    swapsPerBlockGasDerived: +(BLOCK_GAS_LIMIT / gasPerSwapExclHeaders).toFixed(2),
    phaseMs, perPhase,
    btcPrepMsUntimed: batch.btcPrepMs, splitMsUntimed: batch.splitMs,
    btcPrepMsPerSwapUntimed: +(batch.btcPrepMs / N).toFixed(1),
    merkleDepth: batch.merkleDepth,
  };
}

// ================================================================= EXPERIMENT C

/** Lifecycle stages, in order. Only stage 1 (lockEth) is bound to a specific sender. */
export const STAGE_NAMES = ["propose", "lockEth", "mirrorBtcLock", "mirrorBtcRedeem", "finalizeRedeem"];

async function runQueue(lambda: number, batch: Batch, poolSize: number, cal: Cal) {
  const G = [pin(cal.propose), pin(cal.lockEth), pin(cal.mirrorBtcLock), pin(cal.mirrorBtcRedeem), pin(cal.finalizeRedeem)];
  const { swap, btcMirror, sgn } = await resetAndDeploy();
  const [deployer, alice, bob, s2, s3, s4] = sgn;
  const stageSigner = [deployer, alice, s2, s3, s4];          // deviation (4)
  const swaps = batch.swaps.slice(0, poolSize);
  const M = swaps.length;

  const amountEth = ethers.parseEther("0.001");
  const now = (await provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;

  // Relay + bury the headers BEFORE the slot loop — deviation (5).
  await provider.send("evm_setAutomine", [true]);
  let headerGas = 0;
  for (let h = batch.lockHeight; h <= batch.redeemHeight + MIN_CONF - 1; h++)
    headerGas += Number((await (await btcMirror.submitHeader(batch.headerAt.get(h), h, { ...FEE, ...pin(cal.submitHeader) })).wait()).gasUsed);
  await provider.send("evm_setAutomine", [false]);

  const progress = new Int32Array(M);   // stages MINED
  const sent = new Int32Array(M);       // stages SUBMITTED
  const nonces = await Promise.all(stageSigner.map(s => provider.getTransactionCount(s.address, "pending")));
  const inflight = new Map<string, { i: number; k: number }>();
  const all: any[] = [];

  const submitStage = async (i: number, k: number) => {
    const s = swaps[i], opt = { nonce: nonces[k]++, ...FEE, ...G[k] };
    let tx: any;
    if (k === 0) tx = await swap.connect(stageSigner[0]).propose(
      s.swapId, alice.address, bob.address, amountEth, AMOUNT_SATS, s.hashlock, T_E, T_B, opt);
    else if (k === 1) tx = await swap.connect(alice).lockEth(s.swapId, { value: amountEth, ...opt });
    else if (k === 2) tx = await swap.connect(stageSigner[2]).mirrorBtcLock(
      s.swapId, s.fundRaw, s.scriptHex, s.vout,
      s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index, opt);
    else if (k === 3) tx = await swap.connect(stageSigner[3]).mirrorBtcRedeem(
      s.swapId, s.secret, s.redeemRaw,
      s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index, opt);
    else tx = await swap.connect(stageSigner[4]).finalizeRedeem(s.swapId, opt);
    sent[i] = k + 1;
    inflight.set(tx.hash.toLowerCase(), { i, k });
    all.push(tx);
    return tx;
  };

  const slotsOut: any[] = [];
  let submittedCum = 0, minedCum = 0, admittedCum = 0, completedCum = 0;
  let maxBacklog = 0, totalGasAllBlocks = 0;

  for (let t = 0; t < SLOTS; t++) {
    admittedCum = Math.min((t < ADMIT_SLOTS ? (t + 1) * lambda : ADMIT_SLOTS * lambda), M);
    const tSub = Date.now();
    // Drain-forward discipline: later stages are offered to the block first, so swaps
    // already in flight finish rather than being starved by fresh admissions.
    for (let k = 4; k >= 0; k--) {
      const eligible: number[] = [];
      for (let i = 0; i < admittedCum; i++) if (sent[i] === k && progress[i] === k) eligible.push(i);
      for (const i of eligible) { await submitStage(i, k); submittedCum++; }
    }
    const submitMs = Date.now() - tSub;

    const tMine = Date.now();
    await provider.send("evm_mine", []);
    const mineMs = Date.now() - tMine;
    const blk = await provider.getBlock("latest");
    totalGasAllBlocks += Number(blk!.gasUsed);
    let done = 0;
    for (const h of blk!.transactions) {
      const rec = inflight.get(h.toLowerCase());
      if (!rec) continue;
      inflight.delete(h.toLowerCase());
      progress[rec.i] = rec.k + 1;
      minedCum++;
      if (rec.k === 4) { completedCum++; done++; }
    }
    const backlog = submittedCum - minedCum;
    maxBacklog = Math.max(maxBacklog, backlog);
    slotsOut.push({
      slot: t, admittedCum, submittedCum, minedCum, backlog,
      blockTxs: blk!.transactions.length, blockGasUsed: Number(blk!.gasUsed),
      fill: +(Number(blk!.gasUsed) / Number(blk!.gasLimit)).toFixed(4),
      completedThisSlot: done, completedCum, submitMs, mineMs,
    });
  }

  // Drain what is left so nothing is lost, and PROVE the mempool dropped nothing. The
  // pipeline still has to be pushed forward during the drain, otherwise swaps whose next
  // stage was never submitted would look like losses.
  let drainBlocks = 0;
  for (;;) {
    for (let k = 4; k >= 0; k--)
      for (let i = 0; i < admittedCum; i++)
        if (sent[i] === k && progress[i] === k) { await submitStage(i, k); submittedCum++; }
    await provider.send("evm_mine", []);
    const b = await provider.getBlock("latest");
    if (b!.transactions.length === 0) break;
    drainBlocks++;
    totalGasAllBlocks += Number(b!.gasUsed);
    for (const h of b!.transactions) {
      const rec = inflight.get(h.toLowerCase());
      if (rec) {
        inflight.delete(h.toLowerCase()); progress[rec.i] = rec.k + 1; minedCum++;
        if (rec.k === 4) completedCum++;
      }
    }
    if (drainBlocks > 5000) break;
  }
  await provider.send("evm_setAutomine", [true]);

  const lost = inflight.size;
  let reverted = 0;
  for (const r of await mapPool(all, 200, (t: any) => t.wait().catch(() => null)))
    if (!r || Number((r as any).status) !== 1) reverted++;
  // A reverted transaction still occupies a block, so it would inflate both the fill and
  // the completion count. The run is then a broken measurement, not a slow one.
  if (reverted || lost)
    throw new Error(`lambda=${lambda}: ${reverted}/${all.length} reverted, ${lost} never mined — measurement invalid`);

  // Steady state = the admitting slots after the 5-stage pipeline has filled. The window is
  // deliberately wide: at saturation the completion count oscillates as cohorts move
  // through the pipeline in waves, so a short window would report the phase of the wave.
  const ssFrom = Math.min(6, Math.max(0, Math.min(SLOTS, ADMIT_SLOTS) - 4));
  const ssTo = Math.min(SLOTS, ADMIT_SLOTS);
  const ss = slotsOut.slice(ssFrom, ssTo);
  const backlogSlope = slope(ss.map(s => s.slot), ss.map(s => s.backlog));
  // Gas-normalised throughput: how much SWAP WORK a full block carries, in swaps. Robust
  // to the completion oscillation, because gas is conserved and completions are not.
  const gasPerSwapHere = completedCum > 0 ? totalGasAllBlocks / completedCum : 0;
  const swapWorkPerBlockSteady = gasPerSwapHere > 0 ? mean(ss.map(s => s.blockGasUsed)) / gasPerSwapHere : null;

  return {
    lambda, slots: SLOTS, admitSlots: ADMIT_SLOTS, poolSize: M,
    headerGasPreloaded: headerGas,
    steadyStateWindow: [ssFrom, ssTo],
    completionsPerBlockSteady: +mean(ss.map(s => s.completedThisSlot)).toFixed(2),
    swapWorkPerBlockSteady: swapWorkPerBlockSteady === null ? null : +swapWorkPerBlockSteady.toFixed(2),
    gasPerCompletedSwap: Math.round(gasPerSwapHere),
    totalGasAllBlocks,
    blockGasSteady: Math.round(mean(ss.map(s => s.blockGasUsed))),
    blockFillSteady: +mean(ss.map(s => s.fill)).toFixed(4),
    blockTxsSteady: +mean(ss.map(s => s.blockTxs)).toFixed(1),
    backlogSlopeTxPerBlock: +backlogSlope.toFixed(2),
    backlogAtEndOfAdmission: slotsOut[Math.min(ADMIT_SLOTS, SLOTS) - 1]?.backlog ?? null,
    maxBacklog, drainBlocksAfter: drainBlocks,
    completedTotal: completedCum,
    unminedAfterDrain: lost, revertedOrMissing: reverted,
    slotsOut,
  };
}

// ================================================================= main

async function main() {
  const net = await provider.getNetwork();
  const mineAddr = await rpc.getNewAddress();
  // A real, valid regtest P2WPKH address that the wallet does NOT own — redeem proceeds
  // land here so the testbed wallet is not fragmented by the benchmark itself.
  const sinkKey = htlc.makeKeyPair();
  const sinkAddr = bitcoin.payments.p2wpkh({
    pubkey: Buffer.from(sinkKey.publicKey), network: bitcoin.networks.regtest }).address!;
  const btcTip = await rpc.getBlockCount();
  const chainInfo = await rpc.call<any>("getblockchaininfo", [], false);

  console.log(`V4 SATURATION benchmark — mainnet block gas limit ${BLOCK_GAS_LIMIT.toLocaleString()}`);
  console.log(`  EVM: ${net.name} chainId=${net.chainId} (in-process, automine off)`);
  console.log(`  BTC: ${btcRpcConfig.url} wallet=${btcRpcConfig.wallet} chain=${chainInfo.chain} tip=${btcTip} minConf=${MIN_CONF}`);
  console.log(`  sweep COUNTS=${COUNTS.join(",")} REPS=${COUNTS.map((_, i) => repsFor(i)).join(",")} POOL=${POOL}`);
  console.log(`  queue LAMBDAS=${LAMBDAS.join(",")} SLOTS=${SLOTS} ADMIT_SLOTS=${ADMIT_SLOTS}\n`);

  const out: any = {
    generatedAt: new Date().toISOString(),
    version: "V4",
    question: "Q3 - where does it break: block-gas ceiling, knee, queueing, shared relay",
    config: {
      blockGasLimitImposed: BLOCK_GAS_LIMIT,
      hardhatDefaultBlockGasLimitObserved: 60000000,
      ethSlotSecondsForDerivation: ETH_SLOT_SECONDS,
      btcBlockWeightLimit: BTC_BLOCK_WEIGHT, btcBlockSeconds: BTC_BLOCK_SECONDS,
      counts: COUNTS, reps: COUNTS.map((_, i) => repsFor(i)), pool: POOL,
      lambdas: LAMBDAS, slots: SLOTS, admitSlots: ADMIT_SLOTS,
      minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW,
    },
    evm: { mode: net.name === "hardhat" ? "in-process" : "standalone-node",
           network: net.name, chainId: Number(net.chainId), automine: false,
           blockGasLimit: BLOCK_GAS_LIMIT, baseFeePinnedToZero: true,
           feesPinned: { maxFeePerGas: FEE.maxFeePerGas.toString(), maxPriorityFeePerGas: FEE.maxPriorityFeePerGas.toString() },
           gasEstimationInsideTimedWindow: true },
    btc: { real: true, simulated: false, rpcUrl: btcRpcConfig.url, wallet: btcRpcConfig.wallet,
           chain: chainInfo.chain, tipAtStart: btcTip, minConf: MIN_CONF },
    deviations: [
      "Block gas limit pinned to 30,000,000 (mainnet). Hardhat's own default here is 60,000,000, i.e. concurrent_runs.json ran on blocks twice the mainnet size.",
      "EIP-1559 base fee seeded at 0 at every level so that 100%-full blocks cannot evict queued transactions on fee grounds; measured base-fee growth from 0 is 1 wei per full block.",
      "maxFeePerGas/maxPriorityFeePerGas pinned on every transaction (no eth_getFeeData in the timed window). eth_estimateGas left ON, as in benchmarkConcurrent.ts.",
      "Experiment C uses one signer per lifecycle stage (only lockEth is forced to alice by the contract) so same-sender nonce ordering does not couple the stages.",
      "Experiment C relays and mines its 4 headers before the slot loop; the relay is measured separately in the sweep.",
      "Merkle proofs are built once per block and read out in batch instead of rebuilding the tree per proof; a 3-proof sample per block is cross-checked against src/btc/merkle.ts on every prep and the count is recorded.",
      "(8) Each level pre-splits exactly N single-purpose 0.0025 BTC wallet outputs and funds one HTLC from each, instead of letting Core's coin selection choose. MEASURED reason: coin selection cost 0.4-1.3 s per HTLC and rising, and produced a 276 vB median funding transaction whose size described this wallet's UTXO fragmentation rather than the protocol. With one pre-split input per HTLC the funding transaction is the canonical 1-input/2-output shape. Redeem proceeds are sent to a valid regtest address the wallet does NOT own, so the benchmark stops fragmenting the testbed.",
      `(7) Every transaction carries gasLimit = ceil(measured gasUsed x ${GAS_MARGIN}), calibrated per level by running two REAL lifecycles with auto-mine on. Without it EDR's admission rule (see harnessFindings) caps every block at 44.1% of the gas limit and no block can ever be full. See out.packingControl for the same level measured with the harness default.`,
    ],
    calibration: null as any,
    harnessFindings: {
      hardhatDefaultBlockGasLimit: 60000000,
      hardhatDefaultTxGasLimit: HARDHAT_DEFAULT_TX_GAS,
      hardhatEthersCallsEstimateGas: false,
      edrBlockAdmissionRule: "a transaction is admitted while blockGasLimit - cumulativeGasUsed >= tx.gasLimit",
      consequence: `with the harness default tx gas limit of ${HARDHAT_DEFAULT_TX_GAS}, a ${BLOCK_GAS_LIMIT}-gas block stops at ${BLOCK_GAS_LIMIT - HARDHAT_DEFAULT_TX_GAS} gas (${((BLOCK_GAS_LIMIT - HARDHAT_DEFAULT_TX_GAS) / BLOCK_GAS_LIMIT * 100).toFixed(1)}%) no matter how many transactions are pending`,
      verifiedBy: "96 propose transactions x 138,236 gas = 13,270,656 admitted, 97th refused; and eth_estimateGas called explicitly returns exactly gasUsed (138,239)",
      fix: `every transaction carries gasLimit = ceil(measured gasUsed x ${GAS_MARGIN}); a control level is also run with the harness default so the artefact is on the record`,
    },
    sweep: [] as any[],
    packingControl: [] as any[],
    queue: [] as any[],
    failures: [] as any[],
    analysis: {} as any,
  };
  /**
   * MERGE=1 carries an earlier invocation's completed experiments into this one, so a run
   * can be split across processes (this one was: the sweep and the queue were measured in
   * separate invocations after the host ran out of disk mid-run). Nothing is recomputed and
   * nothing is invented — only whole experiment records already on disk are carried over,
   * and `mergedFrom` records that it happened.
   */
  if (process.env.MERGE === "1" && fs.existsSync(OUT)) {
    try {
      const prior = JSON.parse(fs.readFileSync(OUT, "utf8"));
      if (SKIP_SWEEP && prior.sweep?.length) { out.sweep = prior.sweep; out.calibration = prior.calibration ?? null; }
      if (SKIP_SWEEP && prior.packingControl?.length) out.packingControl = prior.packingControl;
      // Queue runs are carried per lambda: anything this invocation is NOT re-measuring is
      // kept, anything it IS re-measuring is dropped so it cannot be double-counted. Only
      // legitimate if the slot geometry is unchanged, which is asserted below.
      if (prior.queue?.length) {
        const geomSame = prior.config?.slots === SLOTS && prior.config?.admitSlots === ADMIT_SLOTS;
        if (!geomSame && !SKIP_QUEUE)
          throw new Error(`MERGE refused: prior queue used slots=${prior.config?.slots}/admit=${prior.config?.admitSlots}, this run uses ${SLOTS}/${ADMIT_SLOTS}`);
        out.queue = prior.queue.filter((q: any) => SKIP_QUEUE || !LAMBDAS.includes(q.lambda));
        out.queuePool = prior.queuePool;
      }
      if (BTC_FILL_K === 0 && prior.btcBlockFill) out.btcBlockFill = prior.btcBlockFill;
      if (prior.failures?.length) out.failures = prior.failures.slice();
      out.mergedFrom = { file: OUT, generatedAt: prior.generatedAt,
        carried: { sweep: out.sweep.length, packingControl: out.packingControl.length,
                   queue: out.queue.length, btcBlockFill: !!out.btcBlockFill } };
      console.log(`MERGE: carried ${out.sweep.length} sweep rows, ${out.packingControl.length} controls, ` +
        `${out.queue.length} queue runs from the previous invocation (${prior.generatedAt})`);
    } catch (e: any) { console.error(`MERGE failed to read ${OUT}: ${e?.message}`); }
  }
  const save = () => { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(out, null, 2)); };
  save();

  // ---------------------------------------------------------------- A + B
  if (!SKIP_SWEEP) {
    console.log("=== EXPERIMENT A+B: block fill and knee, under a 30,000,000 gas block ===");
    for (let ci = 0; ci < COUNTS.length; ci++) {
      const N = COUNTS[ci];
      for (let rep = 1; rep <= repsFor(ci); rep++) {
        try {
          const batch = await prepare(N, mineAddr, sinkAddr, `sweep N=${N} rep=${rep}`);
          const cal = await calibrate(batch);
          if (!out.calibration) { out.calibration = { firstSeenAtN: N, gasUsedByStage: cal, margin: GAS_MARGIN }; save(); }
          const row = await runLevel(N, batch, rep, cal, "tight");
          out.sweep.push({ ...row, calibration: cal, btcBlocks: batch.btcBlocks, merkleCrossChecked: batch.merkleCrossChecked });
          const pct = (v: number | null) => (v === null ? "  n/a" : (v * 100).toFixed(1) + "%");
          console.log(`  N=${String(N).padStart(4)} rep${rep} | exec=${String(row.execMs).padStart(6)}ms ` +
            `(${row.execPerSwapMs} ms/swap) | gas/swap=${row.gasPerSwapExclHeaders} | swapBlocks=${row.swapBlocks} ` +
            `| fill=${pct(row.medianFullBlockFill)} | swaps/block dense=${row.swapsPerBlockDense} ` +
            `raw=${row.swapsPerBlockRaw} | relayGas=${(row.relayGasShare * 100).toFixed(3)}%`);
          // Packing control: the same level, same evidence, gas limit left at hardhat's
          // default — the configuration concurrent_runs.json ran in.
          if (PACK_CONTROL_AT.includes(N) && rep === 1) {
            const ctl = await runLevel(N, batch, rep, cal, "hardhat-default");
            out.packingControl.push({ ...ctl, calibration: cal });
            console.log(`  N=${String(N).padStart(4)} CONTROL (hardhat default tx gas ${HARDHAT_DEFAULT_TX_GAS}) ` +
              `| fill=${ctl.medianFullBlockFill === null ? "n/a" : (ctl.medianFullBlockFill * 100).toFixed(1) + "%"} ` +
              `| swaps/block dense=${ctl.swapsPerBlockDense} raw=${ctl.swapsPerBlockRaw}`);
          }
        } catch (e: any) {
          console.error(`  N=${N} rep${rep} FAILED: ${String(e?.message || e).slice(0, 300)}`);
          out.failures.push({ experiment: "sweep", N, rep, error: String(e?.message || e).slice(0, 600) });
        }
        save();
      }
    }
  }

  // ---------------------------------------------------------------- C
  if (!SKIP_QUEUE) {
    const need = Math.max(...LAMBDAS) * ADMIT_SLOTS;
    console.log(`\n=== EXPERIMENT C: open-loop queueing, ONE block per slot (pool ${need} real swaps) ===`);
    try {
      const qbatch = await prepare(need, mineAddr, sinkAddr, `queue pool`);
      out.queuePool = { size: need, btcBlocks: qbatch.btcBlocks, merkleDepth: qbatch.merkleDepth,
                        merkleCrossChecked: qbatch.merkleCrossChecked, btcPrepMsUntimed: qbatch.btcPrepMs,
                        note: "one pool of real BTC evidence shared by every lambda, so lambda is the only variable" };
      const qcal = await calibrate(qbatch);
      out.queuePool.calibration = qcal;
      save();
      for (const lambda of LAMBDAS) {
        try {
          const q = await runQueue(lambda, qbatch, need, qcal);
          out.queue.push(q);
          console.log(`  lambda=${String(lambda).padStart(3)} swaps/block | steady completions/block=${q.completionsPerBlockSteady} ` +
            `| fill=${(q.blockFillSteady * 100).toFixed(1)}% | backlog slope=${q.backlogSlopeTxPerBlock} tx/block ` +
            `| maxBacklog=${q.maxBacklog} | unmined=${q.unminedAfterDrain} reverted=${q.revertedOrMissing}`);
        } catch (e: any) {
          console.error(`  lambda=${lambda} FAILED: ${String(e?.message || e).slice(0, 300)}`);
          out.failures.push({ experiment: "queue", lambda, error: String(e?.message || e).slice(0, 600) });
        }
        save();
      }
    } catch (e: any) {
      console.error(`  queue prep FAILED: ${String(e?.message || e).slice(0, 300)}`);
      out.failures.push({ experiment: "queue-prep", error: String(e?.message || e).slice(0, 600) });
    }
  }

  out.queue.sort((a: any, b: any) => a.lambda - b.lambda);

  // ---------------------------------------------------------------- E (empirical BTC)
  if (BTC_FILL_K > 0) {
    console.log(`\n=== EXPERIMENT E: fill a REAL Bitcoin block with ${BTC_FILL_K} real HTLC fundings ===`);
    try {
      out.btcBlockFill = await btcBlockFillProbe(BTC_FILL_K, mineAddr);
      console.log(`  offered=${out.btcBlockFill.offeredFundingTxs} confirmed in ONE block=${out.btcBlockFill.confirmedInOneBlock} ` +
        `| block weight=${out.btcBlockFill.blockWeight}/${BTC_BLOCK_WEIGHT} WU (${(out.btcBlockFill.blockWeightUsedFraction * 100).toFixed(1)}%) ` +
        `| left unconfirmed=${out.btcBlockFill.leftUnconfirmed}`);
    } catch (e: any) {
      console.error(`  btc block fill FAILED: ${String(e?.message || e).slice(0, 300)}`);
      out.failures.push({ experiment: "btcBlockFill", error: String(e?.message || e).slice(0, 600) });
    }
    save();
  }

  // ---------------------------------------------------------------- analysis
  const byN = new Map<number, any[]>();
  for (const r of out.sweep) { if (!byN.has(r.N)) byN.set(r.N, []); byN.get(r.N)!.push(r); }
  const Ns = [...byN.keys()].sort((a, b) => a - b);
  const med = (N: number, k: string) => median(byN.get(N)!.map(r => r[k]));
  /** Same, but a level at which the quantity was not observable stays null instead of 0. */
  const medOrNull = (N: number, k: string) => {
    const v = byN.get(N)!.map(r => r[k]).filter((x): x is number => typeof x === "number");
    return v.length ? median(v) : null;
  };
  const fx = (v: number | null, d: number) => (v === null ? null : +v.toFixed(d));

  const perN = Ns.map(N => ({
    N,
    reps: byN.get(N)!.length,
    execMs: med(N, "execMs"),
    execPerSwapMs: +med(N, "execPerSwapMs").toFixed(3),
    submitPerSwapMs: +med(N, "submitPerSwapMs").toFixed(3),
    minePerSwapMs: +med(N, "minePerSwapMs").toFixed(3),
    gasPerSwapExclHeaders: Math.round(med(N, "gasPerSwapExclHeaders")),
    gasPerSwapInclHeaders: Math.round(med(N, "gasPerSwapInclHeaders")),
    relayGasShare: +med(N, "relayGasShare").toFixed(6),
    swapBlocks: med(N, "swapBlocks"),
    fullBlockCount: med(N, "fullBlockCount"),
    medianFullBlockFill: fx(medOrNull(N, "medianFullBlockFill"), 4),
    swapsPerBlockDense: fx(medOrNull(N, "swapsPerBlockDense"), 2),
    swapsPerBlockRaw: +med(N, "swapsPerBlockRaw").toFixed(2),
    swapsPerBlockGasDerived: +med(N, "swapsPerBlockGasDerived").toFixed(2),
    btcPrepMsUntimed: med(N, "btcPrepMsUntimed"),
  }));

  // knee: baseline = median of the three smallest levels' per-swap latency
  let knee: any = { found: false };
  if (perN.length >= 3) {
    const baseline = median(perN.slice(0, 3).map(p => p.execPerSwapMs));
    const cross = (f: number) => perN.find(p => p.execPerSwapMs > baseline * f) || null;
    knee = {
      baselinePerSwapMs: +baseline.toFixed(3),
      baselineFromN: perN.slice(0, 3).map(p => p.N),
      departure10pct: cross(1.10) ? { N: cross(1.10)!.N, perSwapMs: cross(1.10)!.execPerSwapMs, ratio: +(cross(1.10)!.execPerSwapMs / baseline).toFixed(3) } : null,
      departure20pct: cross(1.20) ? { N: cross(1.20)!.N, perSwapMs: cross(1.20)!.execPerSwapMs, ratio: +(cross(1.20)!.execPerSwapMs / baseline).toFixed(3) } : null,
      departure50pct: cross(1.50) ? { N: cross(1.50)!.N, perSwapMs: cross(1.50)!.execPerSwapMs, ratio: +(cross(1.50)!.execPerSwapMs / baseline).toFixed(3) } : null,
      maxObservedRatio: +(Math.max(...perN.map(p => p.execPerSwapMs)) / baseline).toFixed(3),
      linearFitExecMsOnN: (() => {
        const x = perN.map(p => p.N), y = perN.map(p => p.execMs);
        const m = slope(x, y), b = mean(y) - m * mean(x);
        return { slopeMsPerSwap: +m.toFixed(4), interceptMs: +b.toFixed(1), r2: +r2(x, y, m, b).toFixed(5) };
      })(),
      found: true,
    };
  }

  // Bitcoin leg, MEASURED off the real blocks of the largest prepared batch
  const biggest = out.sweep.length ? out.sweep.reduce((a: any, b: any) => (b.N > a.N ? b : a)) : null;
  const bs = biggest?.btcBlocks || out.queuePool?.btcBlocks || null;
  const btcLeg = bs ? (() => {
    const fw = bs.fundTxSample.medianWeight, rw = bs.redeemTxSample.medianWeight;
    const perSwapWeight = fw + rw;
    return {
      measured: true,
      fundTxMedianVsize: bs.fundTxSample.medianVsize, fundTxMedianWeight: fw,
      redeemTxMedianVsize: bs.redeemTxSample.medianVsize, redeemTxMedianWeight: rw,
      perSwapWeightUnits: perSwapWeight, perSwapVbytes: bs.fundTxSample.medianVsize + bs.redeemTxSample.medianVsize,
      lockBlockObserved: bs.lockBlock, redeemBlockObserved: bs.redeemBlock,
      DERIVED_swapsPerBtcBlock: +(BTC_BLOCK_WEIGHT / perSwapWeight).toFixed(1),
      DERIVED_swapsPerSecond: +(BTC_BLOCK_WEIGHT / perSwapWeight / BTC_BLOCK_SECONDS).toFixed(3),
      note: "per-swap weight is MEASURED (bitcoind getrawtransaction on real funding and real redeem-leaf spends). The swaps-per-block and swaps-per-second figures divide the 4,000,000 WU consensus limit by it and are DERIVED.",
    };
  })() : { measured: false };

  const ethGasPerSwap = perN.length ? perN[perN.length - 1].gasPerSwapExclHeaders : 0;
  // The saturated run = the largest lambda whose blocks actually ran full.
  const saturatedQ = out.queue.filter((q: any) => q.blockFillSteady > 0.97);
  const satQ = saturatedQ.length ? saturatedQ[saturatedQ.length - 1] : null;
  // Peak of the offered-vs-achieved curve: the load at which completions are highest.
  const peakQ = out.queue.length
    ? out.queue.reduce((a: any, b: any) => (b.completionsPerBlockSteady > a.completionsPerBlockSteady ? b : a))
    : null;

  out.analysis = {
    perN,
    knee,
    swapsPerBlock: {
      // Primary empirical figure: swap WORK carried by a full block, in swaps, measured on
      // a saturated one-block-per-slot pipeline. Gas is conserved, so this is not affected
      // by the completion oscillation that a saturated pipeline shows.
      EMPIRICAL_saturatedPipeline_swapWork: satQ ? satQ.swapWorkPerBlockSteady : null,
      EMPIRICAL_saturatedPipeline_completions: satQ ? satQ.completionsPerBlockSteady : null,
      EMPIRICAL_saturatedPipelineSource: satQ
        ? `experiment C, lambda=${satQ.lambda} swaps/block offered, one block per slot, blocks ${(satQ.blockFillSteady * 100).toFixed(1)}% full, steady window slots ${satQ.steadyStateWindow.join("-")}`
        : null,
      EMPIRICAL_peakCompletionsPerBlock: peakQ ? peakQ.completionsPerBlockSteady : null,
      EMPIRICAL_peakAtOfferedLoad: peakQ ? peakQ.lambda : null,
      EMPIRICAL_densePacking: perN.length ? perN[perN.length - 1].swapsPerBlockDense : null,
      EMPIRICAL_rawIncludingPhaseFragmentation: perN.length ? perN[perN.length - 1].swapsPerBlockRaw : null,
      DERIVED_gasDivision: ethGasPerSwap ? +(BLOCK_GAS_LIMIT / ethGasPerSwap).toFixed(2) : null,
      DERIVED_swapsPerSecondAt12sSlots: ethGasPerSwap ? +(BLOCK_GAS_LIMIT / ethGasPerSwap / ETH_SLOT_SECONDS).toFixed(3) : null,
      assumptions: `Ethereum block gas limit ${BLOCK_GAS_LIMIT} (mainnet), slot time ${ETH_SLOT_SECONDS} s, swap gas measured under load excluding the shared relay headers.`,
    },
    bitcoinLeg: {
      ...btcLeg,
      EMPIRICAL_blockFill: out.btcBlockFill ? {
        offeredFundingTxs: out.btcBlockFill.offeredFundingTxs,
        confirmedInOneBlock: out.btcBlockFill.confirmedInOneBlock,
        blockWeight: out.btcBlockFill.blockWeight,
        weightUsedFraction: out.btcBlockFill.blockWeightUsedFraction,
        leftUnconfirmed: out.btcBlockFill.leftUnconfirmed,
        note: out.btcBlockFill.note,
      } : null,
    },
    queueCurve: out.queue.map((q: any) => ({
      offeredSwapsPerBlock: q.lambda,
      achievedCompletionsPerBlock: q.completionsPerBlockSteady,
      swapWorkPerBlock: q.swapWorkPerBlockSteady,
      gasPerCompletedSwap: q.gasPerCompletedSwap,
      blockFill: q.blockFillSteady,
      blockGas: q.blockGasSteady,
      backlogSlopeTxPerBlock: q.backlogSlopeTxPerBlock,
      backlogDiverges: q.backlogSlopeTxPerBlock > 1,
      maxBacklog: q.maxBacklog,
      transactionsLostByMempool: q.unminedAfterDrain,
    })),
    packingControl: out.packingControl.map((c: any) => ({
      N: c.N, packing: c.packing, medianFullBlockFill: c.medianFullBlockFill,
      swapsPerBlockDense: c.swapsPerBlockDense, swapsPerBlockRaw: c.swapsPerBlockRaw,
      note: "harness artefact, NOT a protocol result: hardhat's default transaction gas limit blocks the last 16,777,216 gas of every block",
    })),
    relay: {
      headerTxsPerLevel: MIN_CONF + 1,
      headerTxsAreConstantInN: true,
      shareByN: perN.map(p => ({ N: p.N, relayGasShare: p.relayGasShare })),
      note: "All N swaps in a level are proved against ONE Bitcoin lock block and ONE Bitcoin redeem block, so this is the worst case for a shared relay. The header count is minConf+1 per Bitcoin block covered and does not grow with N; its gas share therefore falls as 1/N.",
    },
    boundBy: null as any,
  };

  // What saturated first — decided from the numbers, not asserted.
  if (perN.length) {
    const last = perN[perN.length - 1];
    const fill = last.medianFullBlockFill;              // null if no block ever filled
    const saturated = fill !== null && fill > 0.95;
    const submitDominates = last.submitPerSwapMs > last.minePerSwapMs;
    out.analysis.boundBy = {
      blockGasUtilisationAtLargestN: fill,
      blockGasSaturated: saturated,
      submitMsPerSwap: last.submitPerSwapMs, mineMsPerSwap: last.minePerSwapMs,
      harnessSubmissionDominates: submitDominates,
      mempoolDroppedTransactions: out.queue.length ? !out.queue.every((q: any) => q.unminedAfterDrain === 0) : null,
      maxBacklogObserved: out.queue.length ? Math.max(...out.queue.map((q: any) => q.maxBacklog)) : null,
      relayGasShareAtLargestN: last.relayGasShare,
      verdict: saturated
        ? "block gas — blocks run at >95% of the 30,000,000 limit, so the Ethereum block is the binding constraint and the ceiling is BLOCK_GAS_LIMIT / gasPerSwap"
        : "not block gas at the loads reached; see submit/mine split",
      harnessBoundWarning:
        "The wall-clock throughput of the drain-to-empty sweep (experiments A/B) is HARNESS-BOUND: an in-process EVM mines on demand with no 12 s slot, no propagation and no gas market, so offered load can never exceed service rate there and no protocol ceiling can appear. Only experiment C, which mines exactly one block per slot, produces a rate that is a property of the protocol plus the block gas limit rather than of this machine.",
    };
  }

  out.btcWork = btcWork;
  save();

  console.log(`\nSaved -> ${OUT}`);
  console.log(`Real Bitcoin work: ${JSON.stringify(btcWork)}`);
  if (out.failures.length) console.log(`FAILURES: ${JSON.stringify(out.failures, null, 1)}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
