/**
 * CONCURRENT THROUGHPUT BENCHMARK (V4) — REDEEM-MIRROR route, N = 50,100,...,500,
 * repeated RUNS times.  Port of Swap_Code_Version2/scripts/benchmarkConcurrent.ts to
 * the V4 contract API and to the REAL regtest testbed.
 *
 * ===========================================================================
 *  WHAT IS TIMED  (read this before quoting any swaps/second number)
 * ===========================================================================
 * The clock starts after ALL Bitcoin work for the level is finished and stops before
 * any receipt is fetched.  Inside the timed window there is nothing but Ethereum:
 *
 *   t0 = now
 *     1. N x  swap.propose(...)                       submitted concurrently, then mined
 *     2. N x  swap.lockEth(...)          [alice]      submitted concurrently, then mined
 *     3. 3 x  mirror.submitHeader(...)   [relay]      lock block + 2 burial headers
 *        N x  swap.mirrorBtcLock(...)                 submitted concurrently, then mined
 *     4. 1 x  mirror.submitHeader(...)   [relay]      final burial header for the redeem block
 *        N x  swap.mirrorBtcRedeem(...)               submitted concurrently, then mined
 *     5. N x  swap.finalizeRedeem(...)                submitted concurrently, then mined
 *   execMs = now - t0
 *
 * "Submitted concurrently, then mined" = auto-mine is OFF, the N transactions of a phase
 * are pushed into the node's pool by a POOL-wide worker pool with explicit sequential
 * nonces, and the phase ends with `drain()` — evm_mine in a loop until a block comes back
 * empty.  Block production is therefore INSIDE the timed window; receipt collection and
 * gas summation are OUTSIDE it (identical to V2).
 *
 * EXPLICITLY OUTSIDE THE TIMED WINDOW (all of it):
 *   - every Bitcoin operation.  The N P2WSH HTLCs are really funded by bitcoind, really
 *     confirmed in one block, really spent through the redeem leaf (Core validates
 *     OP_SHA256 <H> against the preimage), really confirmed in a second block, and the
 *     chain is really extended so both blocks are buried under minConf.  The Merkle
 *     proofs are read out of those real blocks.  None of that latency is counted.
 *   - contract deployment and the per-level `hardhat_reset`.
 *   - tx.wait() / gasUsed summation.
 *
 * So `throughputSwapsPerSec` is the rate at which the Ethereum side of the protocol can
 * absorb N concurrent swaps once the Bitcoin evidence already exists.  It is an EVM
 * execution-and-mining rate measured against a local Hardhat node with instant,
 * on-demand blocks.  It is NOT mainnet capacity: there is no gas market, no propagation,
 * no 12-second slot, and — above all — no Bitcoin confirmation latency, which in
 * practice dominates a cross-chain swap by minutes.  The figure's caption must say so.
 *
 * ===========================================================================
 *  DIFFERENCES FROM V2's METHOD  (each forced by V4, none discretionary)
 * ===========================================================================
 *  1. Bitcoin is REAL.  V2 prepped on the in-memory BtcSimNode; V4 talks to the live
 *     regtest bitcoind.  Only the untimed prep changes — the timed window is EVM-only in
 *     both, so the two throughput numbers remain comparable.
 *  2. BTCMirror now enforces minConf.  V2's relay had none, so V2 timed exactly ONE
 *     submitHeader per mirror phase.  V4 must additionally bury the proof block, so the
 *     timed window carries 4 header transactions per level instead of 2.  That is a
 *     constant, independent of N (2 extra txs out of 5N+4).
 *  3. mirrorBtcLock/mirrorBtcRedeem now take the raw transaction bytes instead of a
 *     txid, because V4 READS the hashlock, amount, CLTV height and spent outpoint out of
 *     the Bitcoin transaction rather than trusting the caller's assertions.  Calldata is
 *     larger and gas per swap is higher; that is a property of V4, not a measurement
 *     artefact.
 *  4. Constructors changed: BTCMirror(minConf), SwapStateMachineV2(mirror, minMargin,
 *     reorgWindow).
 *
 * Unchanged from V2: concurrency counts, POOL, RUNS, the five-phase redeem-mirror
 * lifecycle, the definition of the timed window, the worker-pool + explicit-nonce
 * submission model, the drain-to-empty mining loop, and the per-point record shape.
 *
 * ===========================================================================
 *  WHICH EVM TO RUN AGAINST  (measured, not assumed)
 * ===========================================================================
 * The script runs unmodified in both modes. They are NOT equivalent, and the difference
 * is in the harness, not the protocol. Same hardhat 2.28.6, same ethers 6.17.0, same
 * contracts, same live bitcoind, N = 50 / 100 / 150:
 *
 *              throughput (swaps/s)      submit-phase ms       mine-phase ms
 *   in-process   458.7 / 431.0 / 479.2    55 /  118 /  155     52 / 111 / 156
 *   --network    240.4 /  58.7 /  33.5   116 / 1587 / 4289     87 / 105 / 183
 *
 * Block production — the actual EVM execution of the swaps — costs the SAME in both and
 * scales linearly. What collapses is `eth_sendTransaction` into a standalone Hardhat
 * node while auto-mine is off: its per-call cost grows with the size of the pending
 * pool, so submission alone goes quadratic. (Pinning GAS_LIMIT to remove eth_estimateGas
 * changes nothing: 179 ms vs 176 ms at N=50, 1660 ms vs 1686 ms at N=100. It is the
 * node's own pending-pool handling.)
 *
 * V2's published figure was produced in-process, so the comparable V4 sweep is the
 * in-process one — and it lands in V2's range, which is the sanity check that the port
 * is faithful. Running against the shared node instead would publish a steeply declining
 * curve that measures Hardhat's JSON-RPC queue rather than SwapStateMachineV2. Either
 * way the Bitcoin side is 100% real: bitcoind is reached over its own RPC in BOTH modes.
 * The mode is recorded in the output as `evm.mode`, so no run can be mistaken for the
 * other.
 *
 * Out: Final_Result_For_Paper/Scalability/concurrent_runs.json
 * Run (comparable with V2 — in-process EVM, real bitcoind):
 *      npx hardhat run scripts/benchmarkConcurrent.ts
 * Run (against the shared standalone node; expect the submission artefact above):
 *      npx hardhat run scripts/benchmarkConcurrent.ts --network localhost
 * Smoke:
 *      COUNTS=50 RUNS=1 npx hardhat run scripts/benchmarkConcurrent.ts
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

// ------------------------------------------------------------------ knobs (V2 values)
const COUNTS = (process.env.COUNTS || "50,100,150,200,250,300,350,400,450,500")
  .split(",").map((x) => parseInt(x.trim(), 10));
const POOL = parseInt(process.env.POOL || "64", 10);   // max concurrent in-flight txs
const RUNS = parseInt(process.env.RUNS || "10", 10);   // repeat the whole sweep (=> R lines)
const RESET = process.env.RESET !== "0";               // hardhat_reset before each level
/**
 * Optional escape hatch. Ethers estimates gas for every transaction, and that estimate is
 * inside the timed window in V2 as well — so it is left ON by default to keep the two
 * measurements like-for-like. Setting GAS_LIMIT=<n> pins the limit instead and removes
 * the eth_estimateGas round trip; use it only if the deviation is declared.
 */
const GAS_LIMIT = process.env.GAS_LIMIT ? parseInt(process.env.GAS_LIMIT, 10) : 0;
const gasOpt = () => (GAS_LIMIT ? { gasLimit: GAS_LIMIT } : {});

const AMOUNT_BTC = 0.001;
const AMOUNT_SATS = Math.round(AMOUNT_BTC * 1e8);

/** Real Bitcoin work performed for this benchmark, reported in the output file. */
const btcWork = { p2wshFunded: 0, redeemLeafSpent: 0, blocksMined: 0, merkleProofs: 0 };

// ------------------------------------------------------------------ helpers

/** V2's worker pool, unchanged. */
async function mapPool<TItem, TRes>(
  items: TItem[], limit: number, fn: (it: TItem, i: number) => Promise<TRes>
): Promise<TRes[]> {
  const results = new Array<TRes>(items.length); let idx = 0;
  async function worker() { while (idx < items.length) { const i = idx++; results[i] = await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * buildMerkleProof re-reads the whole block for every proof. At N=500 that is 500
 * fetches of a 500-transaction block. Memoising the three read-only calls it makes turns
 * the prep from quadratic into linear without touching the Merkle logic itself, which
 * stays the single shared implementation in src/btc/merkle.ts.
 */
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
 * batch can be confirmed in one block — which is what lets a single relayed header cover
 * all N inclusion proofs, exactly as in V2.
 *
 * `minconf: 1` restricts coin selection to CONFIRMED outputs. Without it Core happily
 * spends the change of the previous funding, and a batch of 500 becomes one unconfirmed
 * cluster that trips the mempool cluster limit. realBtc.fundRealHtlc cannot be reused
 * here because it mines a block per HTLC (correct for the atomicity harness, fatal for
 * the shared-header batch this benchmark needs) and folds in an OP_RETURN that V2's
 * funding transaction did not carry.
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

/** Locate the HTLC output in a locally-held signed transaction (no RPC round trip). */
function voutOf(signedHex: string, scriptPubKey: Buffer): { vout: number; valueSats: number } {
  const tx = bitcoin.Transaction.fromHex(signedHex);
  for (let i = 0; i < tx.outs.length; i++) {
    if (Buffer.from(tx.outs[i].script).equals(scriptPubKey)) {
      return { vout: i, valueSats: Number(tx.outs[i].value) };
    }
  }
  throw new Error("HTLC output not found in funding tx");
}

// ------------------------------------------------------------------ deploy

async function deploy() {
  const btcMirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await btcMirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  return { swap, btcMirror };
}

// ------------------------------------------------------------------ one level

type Base = {
  secret: string; hashlock: string; swapId: string;
  aKey: ReturnType<typeof htlc.makeKeyPair>; bKey: ReturnType<typeof htlc.makeKeyPair>;
  script: Buffer; scriptHex: string; scriptPubKey: Buffer; address: string; cltv: number;
};
type Funded = Base & { fundTxid: string; fundRaw: string; vout: number; valueSats: number };
type Redeemed = Funded & { redeemTxid: string; redeemRaw: string };
type Prepped = Redeemed & { lockProof: MerkleProof; redeemProof: MerkleProof };

async function runConcurrent(N: number, mineAddr: string) {
  // Reset the EVM so each measurement starts from clean state (no cross-level or
  // cross-run accumulation that would degrade mining time). V2 did the same.
  if (RESET) await ethers.provider.send("hardhat_reset", []);
  const [deployer, alice, bob] = await ethers.getSigners();
  const { swap, btcMirror } = await deploy();
  const provider = ethers.provider;
  const cached = cachingRpc(rpc);

  const amountEth = ethers.parseEther("0.001");
  const vBsats = AMOUNT_SATS;
  const now = (await provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;   // margin 95000 s >= minMargin (3600 s)

  // ============ PREP (REAL bitcoind, NOT timed): HTLCs, funds, redeems, SPV proofs ====
  const tPrep = Date.now();

  const base: Base[] = [];
  const tip = await rpc.getBlockCount();
  for (let i = 0; i < N; i++) {
    const { secret, hashlock } = newSecret();
    const aKey = htlc.makeKeyPair(), bKey = htlc.makeKeyPair();
    const cltv = tip + 50;
    const script = buildScript(hashlock, cltv, aKey, bKey);
    const h = htlc.htlcFromScript(script);
    base.push({ secret, hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)),
                aKey, bKey, script, scriptHex: hx(script),
                scriptPubKey: h.scriptPubKey, address: h.address, cltv });
  }

  // all N fundings broadcast first, then ONE block -> one shared header covers them all
  const funded: Funded[] = [];
  for (const b of base) {
    const { txid, signedHex } = await fundHtlcBatched(b.address);
    const o = voutOf(signedHex, b.scriptPubKey);
    funded.push({ ...b, fundTxid: txid, fundRaw: strip(signedHex), vout: o.vout, valueSats: o.valueSats });
  }
  const [lockBlk] = await rpc.generateToAddress(1, mineAddr);
  btcWork.blocksMined++;
  const lockHeight = (await rpc.getBlockHeader(lockBlk, true)).height;

  // all N redeem-leaf spends broadcast, then ONE block
  const redeemed: Redeemed[] = [];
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

  // extend the real chain so BOTH blocks can reach minConf confirmations on the relay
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
  const btcPrepMs = Date.now() - tPrep;

  // headers the relay must carry, resolved BEFORE the clock starts (reading them from
  // bitcoind is Bitcoin work; submitting them to the relay is Ethereum work and is timed)
  const headerAt = new Map<number, string>();
  for (let h = lockHeight; h <= redeemHeight + MIN_CONF - 1; h++) {
    const bh = await rpc.getBlockHash(h);
    headerAt.set(h, "0x" + ((await rpc.getBlockHeader(bh, false)) as string));
  }

  // ================= TIMED: concurrent EVM execution of all N swaps =================
  await provider.send("evm_setAutomine", [false]);
  const drain = async () => {
    for (;;) { await provider.send("evm_mine", []);
      const blk = await provider.getBlock("latest");
      if (!blk || blk.transactions.length === 0) break; }
  };
  const resp: any[] = [];
  let nextHeader = lockHeight;
  /** Relay every header up to `target` — this is what buries a block for minConf. */
  const relayTo = async (target: number) => {
    for (; nextHeader <= target; nextHeader++) {
      resp.push(await btcMirror.submitHeader(headerAt.get(nextHeader), nextHeader, gasOpt()));
    }
  };

  // Per-phase split of the SAME timed window (Date.now() only — it costs nothing and it
  // is what shows whether a level is limited by submission or by block production).
  const phaseMs: Record<string, number> = {};
  let tPhase = 0;
  const mark = (k: string) => { const t = Date.now(); phaseMs[k] = t - tPhase; tPhase = t; };

  const t0 = Date.now();
  tPhase = t0;

  // propose (deployer)
  let nonce = await provider.getTransactionCount(deployer.address);
  resp.push(...await mapPool(swaps, POOL, (s, i) =>
    swap.propose(s.swapId, alice.address, bob.address, amountEth, vBsats, s.hashlock, T_E, T_B,
      { nonce: nonce + i, ...gasOpt() })));
  mark("proposeSubmit");
  await drain();
  mark("proposeMine");

  // lockEth (alice)
  nonce = await provider.getTransactionCount(alice.address);
  resp.push(...await mapPool(swaps, POOL, (s, i) =>
    swap.connect(alice).lockEth(s.swapId, { value: amountEth, nonce: nonce + i, ...gasOpt() })));
  mark("lockEthSubmit");
  await drain();
  mark("lockEthMine");

  // lock mirror: shared headers (lock block + burial), then N concurrent mirrorBtcLock
  await relayTo(lockHeight + MIN_CONF - 1);
  await drain();
  mark("lockHeaders");
  nonce = await provider.getTransactionCount(deployer.address);
  resp.push(...await mapPool(swaps, POOL, (s, i) =>
    swap.mirrorBtcLock(s.swapId, s.fundRaw, s.scriptHex, s.vout,
      s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index,
      { nonce: nonce + i, ...gasOpt() })));
  mark("mirrorLockSubmit");
  await drain();
  mark("mirrorLockMine");

  // redeem mirror: remaining burial header, then N concurrent mirrorBtcRedeem
  await relayTo(redeemHeight + MIN_CONF - 1);
  await drain();
  mark("redeemHeaders");
  nonce = await provider.getTransactionCount(deployer.address);
  resp.push(...await mapPool(swaps, POOL, (s, i) =>
    swap.mirrorBtcRedeem(s.swapId, s.secret, s.redeemRaw,
      s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index,
      { nonce: nonce + i, ...gasOpt() })));
  mark("mirrorRedeemSubmit");
  await drain();
  mark("mirrorRedeemMine");

  // finalize (deployer)
  nonce = await provider.getTransactionCount(deployer.address);
  resp.push(...await mapPool(swaps, POOL, (s, i) =>
    swap.finalizeRedeem(s.swapId, { nonce: nonce + i, ...gasOpt() })));
  mark("finalizeSubmit");
  await drain();
  mark("finalizeMine");

  const execMs = Date.now() - t0;
  await provider.send("evm_setAutomine", [true]);
  // ================================ END TIMED ======================================

  let totalGas = 0n, reverted = 0;
  for (const r of await Promise.all(resp.map((t: any) => t.wait()))) {
    totalGas += r.gasUsed;
    if (Number(r.status) !== 1) reverted++;
  }
  // A reverted transaction is a broken measurement, not a slow one: the level did not
  // actually execute N swaps. Fail loudly rather than publish the number.
  if (reverted) throw new Error(`N=${N}: ${reverted}/${resp.length} transactions reverted`);
  // Independent check that the swaps really completed: E4_REDEEMED == 4.
  const st = await swap.swaps(swaps[swaps.length - 1].swapId);
  if (Number(st.e) !== 4) throw new Error(`N=${N}: final swap ended in E=${st.e}, expected E4`);

  const tg = Number(totalGas);
  return {
    // ---- V2's record shape, unchanged (plot_throughput.py reads swaps + throughput) ----
    swaps: N,
    execMs,
    execSec: +(execMs / 1000).toFixed(3),
    execPerSwapMs: +(execMs / N).toFixed(2),
    throughputSwapsPerSec: +(N / (execMs / 1000)).toFixed(1),
    totalGas: tg,
    gasPerSwap: Math.round(tg / N),
    // ---- V4 additions: what the timed window actually contained, and what it did not --
    evmTxs: resp.length,
    headerTxs: MIN_CONF + 1,
    btcPrepMs,
    lockHeight,
    redeemHeight,
    phaseMs,
  };
}

// ------------------------------------------------------------------ sweep

async function main() {
  const net = await ethers.provider.getNetwork();
  const mineAddr = await rpc.getNewAddress();
  const btcTip = await rpc.getBlockCount();
  console.log(`V4 concurrent redeem-mirror benchmark (POOL=${POOL}, RUNS=${RUNS}): ${COUNTS.join(", ")}`);
  console.log(`  EVM chainId=${net.chainId}  |  bitcoind regtest tip=${btcTip}  |  minConf=${MIN_CONF}`);
  console.log(`  TIMED: EVM only (propose, lockEth, submitHeader, mirrorBtcLock, mirrorBtcRedeem, finalizeRedeem + mining)`);
  console.log(`  UNTIMED: all Bitcoin funding/spending/mining/proof construction, deploy, receipts\n`);

  const allRuns: any[][] = [];
  for (let run = 1; run <= RUNS; run++) {
    console.log(`\n=== RUN ${run}/${RUNS} ===`);
    const rows: any[] = [];
    for (const N of COUNTS) {
      const row = await runConcurrent(N, mineAddr);
      rows.push(row);
      console.log(`  [run ${run}] N=${String(N).padStart(3)} | exec=${String(row.execMs).padStart(6)}ms ` +
        `(${String(row.execPerSwapMs).padStart(6)} ms/swap) | throughput=${String(row.throughputSwapsPerSec).padStart(7)} swaps/s ` +
        `| gas/swap=${row.gasPerSwap} | btcPrep=${row.btcPrepMs}ms (untimed)`);
    }
    allRuns.push(rows);
  }

  const OUT = process.env.OUTJSON ||
    "Final_Result_For_Paper/Scalability/concurrent_runs.json";
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  // APPEND=1 merges this invocation's runs into the existing file, so a 10-run sweep can
  // be split across separate processes (each starts with a clean Node heap).
  let prior: any[] = [];
  if (process.env.APPEND === "1" && fs.existsSync(OUT)) {
    try { prior = (JSON.parse(fs.readFileSync(OUT, "utf8")).runs) || []; } catch { prior = []; }
  }
  const merged = prior.concat(allRuns);
  fs.writeFileSync(OUT, JSON.stringify({
    pool: POOL, counts: COUNTS, route: "redeem-mirror", runs: merged,
    version: "V4",
    evm: {
      // "in-process" is the mode V2's published figure used and the only one comparable
      // with it; "standalone-node" additionally measures Hardhat's JSON-RPC submission
      // queue, which goes quadratic in the pending-pool size. See the header comment.
      mode: net.name === "hardhat" ? "in-process" : "standalone-node",
      network: net.name, chainId: Number(net.chainId),
      autominedOff: true, gasLimitPinned: GAS_LIMIT || null,
    },
    btc: { real: true, regtest: true, minConf: MIN_CONF, work: btcWork },
    timedWindow: "EVM only: propose, lockEth, submitHeader x(minConf+1), mirrorBtcLock, " +
      "mirrorBtcRedeem, finalizeRedeem, plus the evm_mine calls that mine them. " +
      "ALL Bitcoin funding, spending, mining, burial and Merkle-proof construction is " +
      "outside the timed window, as is contract deployment and receipt collection. " +
      "No Bitcoin confirmation latency is included.",
  }, null, 2));
  console.log(`\nSaved -> ${OUT}  (this proc +${allRuns.length}, total ${merged.length} runs)`);
  console.log(`Real Bitcoin work: ${JSON.stringify(btcWork)}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
