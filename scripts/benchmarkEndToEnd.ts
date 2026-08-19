/**
 * END-TO-END CONCURRENT SWAP BENCHMARK (V4) — everything measured, nothing derived.
 *
 * =============================================================================
 *  WHY THIS EXISTS ALONGSIDE benchmarkConcurrent.ts
 * =============================================================================
 * benchmarkConcurrent answers "how fast can the EVM absorb N swaps once the Bitcoin
 * evidence already exists": it does ALL Bitcoin work first, untimed, then times an
 * EVM-only window. That is the right instrument for the cost-invariance claim and the
 * wrong one for an end-to-end claim, for two reasons a referee will find:
 *
 *   1. ORDER. Bob cannot fund the Bitcoin HTLC before Alice's ETH lock exists, because
 *      the funding transaction carries the ETH stateHash in an OP_RETURN. Doing all
 *      Bitcoin work first is not the protocol. This script runs the real interleaved
 *      order: propose -> lockEth -> read commitment -> fund BTC -> mirror -> redeem BTC
 *      -> mirror -> finalize.
 *   2. FOOTPRINT. benchmarkConcurrent funds without the OP_RETURN (153 vB instead of the
 *      protocol's 196 vB) as a batching simplification, declared in sweep_stats.json.
 *      A cost figure must use what a deployed swap actually costs, so the commitment is
 *      folded in here.
 *
 * =============================================================================
 *  WHAT IS TIMED, AND WHAT THE TIME IS AND IS NOT
 * =============================================================================
 * The clock covers the WHOLE lifecycle of N concurrent swaps, both chains, including
 * every Bitcoin RPC, both Bitcoin blocks, the burial blocks the relay needs, all 2N
 * Merkle proofs, and all 5N+headers Ethereum transactions. Nothing is excluded.
 *
 * What that number IS: the compute and I/O cost of driving N complete cross-chain swaps
 * through a real bitcoind and a real EVM. It is a protocol+implementation cost, and its
 * SHAPE in N is a property of the protocol.
 *
 * What it is NOT: deployment latency. Regtest mines on demand and Hardhat mines on
 * demand, so no real inter-block time is included. This script therefore also reports
 * BLOCKS CONSUMED on each chain, which is the protocol-determined quantity a deployment
 * would multiply by its own block interval. This file performs no such multiplication
 * and assumes no confirmation depth: minConf is whatever the deployed BTCMirror enforces,
 * it is reported as configuration, and it is never used to derive a latency.
 *
 * =============================================================================
 *  WHAT IS RECORDED PER LEVEL
 * =============================================================================
 *   endToEndMs                total wall clock, and per-swap
 *   phaseMs                   the 12 phases above, so the reader can separate protocol
 *                             work from harness artefacts (e.g. sequential wallet funding)
 *   btcBlocks / ethBlocks     blocks each chain actually produced
 *   gasTotal / gasPerSwap     summed from receipts, every tx status checked
 *   btcVbytes / btcFeeSats    real vsize and real fee of every funding and redeem tx
 *   correctness               all N swaps verified to reach E4 (redeemed) on-chain
 *
 * Run:
 *   COUNTS=50,100,...,1000 RUNS=1 npx hardhat run scripts/benchmarkEndToEnd.ts --network localhost
 * Smoke:
 *   COUNTS=50 RUNS=1 npx hardhat run scripts/benchmarkEndToEnd.ts --network localhost
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import * as bitcoin from "bitcoinjs-lib";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof, MerkleProof } from "../src/btc/merkle";
import {
  rpc, strip, hx, newSecret, buildScript,
  MIN_CONF, MIN_MARGIN, REORG_WINDOW, FEE_SATS,
} from "./realBtc";

const COUNTS = (process.env.COUNTS ||
  "50,100,150,200,250,300,350,400,450,500,550,600,650,700,750,800,850,900,950,1000")
  .split(",").map((x) => parseInt(x.trim(), 10));
const POOL = parseInt(process.env.POOL || "64", 10);
const RUNS = parseInt(process.env.RUNS || "1", 10);
const AMOUNT_BTC = 0.001;
const AMOUNT_SATS = Math.round(AMOUNT_BTC * 1e8);
const FEE_RATE = 5;                       // sat/vB requested of Core for the funding tx


/**
 * bitcoind drops a connection now and then under a long sequential campaign
 * (ECONNRESET). Retrying is the honest fix -- the RPC still performs the same work -- but
 * a retry does add wall-clock, so retries are COUNTED and reported per level rather than
 * hidden. A level with a non-zero retry count is declared in the output file.
 */
let rpcRetries = 0;
async function withRetry<T>(what: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
  let last: any;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (e: any) {
      last = e; rpcRetries++;
      if (i === attempts - 1) break;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw new Error(`${what} failed after ${attempts} attempts: ${last?.message ?? last}`);
}

async function mapPool<T, R>(items: T[], limit: number, fn: (it: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let idx = 0;
  const worker = async () => { while (idx < items.length) { const i = idx++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Merkle proofs re-read the block for every tx; cache the reads within a level. */
function cachingRpc(inner: any) {
  const blocks = new Map<string, any>();
  return new Proxy(inner, {
    get(t, p: string) {
      if (p !== "call") return (t as any)[p];
      return async (m: string, params: any[], w?: boolean) => {
        if (m === "getblock") {
          const k = JSON.stringify(params);
          if (!blocks.has(k)) blocks.set(k, await t.call(m, params, w));
          return blocks.get(k);
        }
        return t.call(m, params, w);
      };
    },
  });
}

/**
 * Fund one HTLC with the ETH-lock commitment folded into an OP_RETURN of the SAME
 * transaction — the deployed footprint. Returns the signed hex so vsize can be measured
 * locally, and Core's own fee figure, so no extra RPC round trip is needed at scale.
 *
 * lockUnspents stops a long campaign re-selecting an unconfirmed UTXO (Core rejects that
 * as an underpaying BIP125 replacement); minconf:1 keeps coin selection on confirmed
 * outputs so a batch of 1000 does not become one mempool cluster.
 */
async function fundWithCommitment(htlcAddress: string, commitment32: string) {
  const data = commitment32.startsWith("0x") ? commitment32.slice(2) : commitment32;
  const raw = await rpc.call<string>("createrawtransaction",
    [[], [{ [htlcAddress]: AMOUNT_BTC }, { data }]], false);
  const funded = await rpc.call<any>("fundrawtransaction",
    [raw, { lockUnspents: true, fee_rate: FEE_RATE, minconf: 1 }]);
  const signed = await rpc.call<any>("signrawtransactionwithwallet", [funded.hex]);
  const txid = await rpc.sendRawTransaction(signed.hex);
  const tx = bitcoin.Transaction.fromHex(signed.hex);
  return { txid, signedHex: signed.hex, vsize: tx.virtualSize(),
           feeSats: Math.round(Number(funded.fee) * 1e8) };
}

function voutOf(signedHex: string, scriptPubKey: Buffer) {
  const tx = bitcoin.Transaction.fromHex(signedHex);
  for (let i = 0; i < tx.outs.length; i++) {
    if (Buffer.from(tx.outs[i].script).equals(scriptPubKey)) {
      return { vout: i, valueSats: Number(tx.outs[i].value) };
    }
  }
  throw new Error("HTLC output not found in funding tx");
}

async function deploy() {
  const btcMirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await btcMirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  return { swap, btcMirror };
}

async function runLevel(N: number, mineAddr: string) {
  rpcRetries = 0;
  await ethers.provider.send("hardhat_reset", []);
  const [deployer, alice, bob] = await ethers.getSigners();
  const { swap, btcMirror } = await deploy();
  const provider = ethers.provider;
  const cached = cachingRpc(rpc);

  const amountEth = ethers.parseEther("0.001");
  const now = (await provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;

  await provider.send("evm_setAutomine", [false]);
  const ethBlock0 = await provider.getBlockNumber();
  const btcHeight0 = await rpc.getBlockCount();
  let btcBlocks = 0;

  const drain = async () => {
    for (;;) {
      await provider.send("evm_mine", []);
      const b = await provider.getBlock("latest");
      if (!b || b.transactions.length === 0) break;
    }
  };
  const resp: any[] = [];
  const phaseMs: Record<string, number> = {};
  const t0 = Date.now(); let tPhase = t0;
  const mark = (k: string) => { const t = Date.now(); phaseMs[k] = t - tPhase; tPhase = t; };

  // ---- P0 setup: secrets, key pairs, HTLC scripts (client-side work Bob really does)
  const tip = await rpc.getBlockCount();
  const S = Array.from({ length: N }, () => {
    const { secret, hashlock } = newSecret();
    const aKey = htlc.makeKeyPair(), bKey = htlc.makeKeyPair();
    const cltv = tip + 50;
    const script = buildScript(hashlock, cltv, aKey, bKey);
    const h = htlc.htlcFromScript(script);
    return { secret, hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)), aKey, bKey,
             script, scriptHex: hx(script), scriptPubKey: h.scriptPubKey, address: h.address,
             cltv } as any;
  });
  mark("setup");

  // ---- P1 propose ------------------------------------------------------------------
  let nonce = await provider.getTransactionCount(deployer.address);
  resp.push(...await mapPool(S, POOL, (s, i) =>
    swap.propose(s.swapId, alice.address, bob.address, amountEth, AMOUNT_SATS,
      s.hashlock, T_E, T_B, { nonce: nonce + i })));
  await drain();
  mark("evmPropose");

  // ---- P2 lockEth ------------------------------------------------------------------
  nonce = await provider.getTransactionCount(alice.address);
  resp.push(...await mapPool(S, POOL, (s, i) =>
    swap.connect(alice).lockEth(s.swapId, { value: amountEth, nonce: nonce + i })));
  await drain();
  mark("evmLockEth");

  // ---- P3 read the commitment Bob must publish (eth_call, no gas) -------------------
  await mapPool(S, POOL, async (s) => { s.commitment = await swap.stateHash(s.swapId); });
  mark("readCommitment");

  // ---- P4 fund N HTLCs on real Bitcoin, commitment in an OP_RETURN of the same tx ---
  let fundVbytes = 0, fundFeeSats = 0;
  for (const s of S) {
    const f = await withRetry("fundWithCommitment", () => fundWithCommitment(s.address, s.commitment));
    const o = voutOf(f.signedHex, s.scriptPubKey);
    s.fundTxid = f.txid; s.fundRaw = strip(f.signedHex); s.vout = o.vout; s.valueSats = o.valueSats;
    fundVbytes += f.vsize; fundFeeSats += f.feeSats;
  }
  mark("btcFund");

  // ---- P5 confirm the fundings, then bury to whatever the mirror requires -----------
  const [lockBlk] = await rpc.generateToAddress(1, mineAddr); btcBlocks++;
  const lockHeight = (await rpc.getBlockHeader(lockBlk, true)).height;
  {
    const need = lockHeight + MIN_CONF - 1 - (await rpc.getBlockCount());
    if (need > 0) { await rpc.generateToAddress(need, mineAddr); btcBlocks += need; }
  }
  mark("btcConfirmLock");

  // ---- P6 build the N lock inclusion proofs ----------------------------------------
  for (const s of S) s.lockProof = await withRetry("proof(lock)",
    () => buildMerkleProof(cached, lockBlk, s.fundTxid));
  mark("proofsLock");

  // ---- P7 relay headers + N mirrorBtcLock ------------------------------------------
  const headerHex = async (h: number) =>
    "0x" + ((await rpc.getBlockHeader(await rpc.getBlockHash(h), false)) as string);
  let nextHeader = lockHeight;
  const relayTo = async (target: number) => {
    for (; nextHeader <= target; nextHeader++) {
      resp.push(await btcMirror.submitHeader(await headerHex(nextHeader), nextHeader));
    }
  };
  await relayTo(lockHeight + MIN_CONF - 1);
  await drain();
  nonce = await provider.getTransactionCount(deployer.address);
  resp.push(...await mapPool(S, POOL, (s, i) =>
    swap.mirrorBtcLock(s.swapId, s.fundRaw, s.scriptHex, s.vout,
      s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index, { nonce: nonce + i })));
  await drain();
  mark("evmMirrorLock");

  // ---- P8 spend the redeem leaf on real Bitcoin ------------------------------------
  let spendVbytes = 0, spendFeeSats = 0;
  for (const s of S) {
    const hex = htlc.buildRedeemTx({
      prevTxid: s.fundTxid, prevVout: s.vout, prevValueSats: s.valueSats,
      redeemScript: s.script, secret: Buffer.from(s.secret.slice(2), "hex"),
      toAddress: mineAddr, feeSats: FEE_SATS, signer: s.aKey,
    });
    s.redeemTxid = await withRetry("sendRawTransaction(redeem)", () => rpc.sendRawTransaction(hex));
    s.redeemRaw = strip(hex);
    spendVbytes += bitcoin.Transaction.fromHex(hex).virtualSize();
    spendFeeSats += FEE_SATS;
  }
  mark("btcRedeem");

  // ---- P9 confirm the redeems and bury ---------------------------------------------
  const [redeemBlk] = await rpc.generateToAddress(1, mineAddr); btcBlocks++;
  const redeemHeight = (await rpc.getBlockHeader(redeemBlk, true)).height;
  {
    const need = redeemHeight + MIN_CONF - 1 - (await rpc.getBlockCount());
    if (need > 0) { await rpc.generateToAddress(need, mineAddr); btcBlocks += need; }
  }
  mark("btcConfirmRedeem");

  // ---- P10 build the N redeem inclusion proofs -------------------------------------
  for (const s of S) s.redeemProof = await withRetry("proof(redeem)",
    () => buildMerkleProof(cached, redeemBlk, s.redeemTxid));
  mark("proofsRedeem");

  // ---- P11 relay remaining headers + N mirrorBtcRedeem ------------------------------
  await relayTo(redeemHeight + MIN_CONF - 1);
  await drain();
  nonce = await provider.getTransactionCount(deployer.address);
  resp.push(...await mapPool(S, POOL, (s, i) =>
    swap.mirrorBtcRedeem(s.swapId, s.secret, s.redeemRaw,
      s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index, { nonce: nonce + i })));
  await drain();
  mark("evmMirrorRedeem");

  // ---- P12 finalize ----------------------------------------------------------------
  nonce = await provider.getTransactionCount(deployer.address);
  resp.push(...await mapPool(S, POOL, (s, i) =>
    swap.finalizeRedeem(s.swapId, { nonce: nonce + i })));
  await drain();
  mark("evmFinalize");

  const endToEndMs = Date.now() - t0;
  await provider.send("evm_setAutomine", [true]);

  // ---- correctness and cost, both read back off the chains -------------------------
  let gasTotal = 0n, reverted = 0;
  for (const r of await Promise.all(resp.map((t: any) => t.wait()))) {
    gasTotal += r.gasUsed;
    if (Number(r.status) !== 1) reverted++;
  }
  if (reverted) throw new Error(`N=${N}: ${reverted}/${resp.length} transactions reverted`);
  // every swap, not just the last one: a partial level is a broken measurement
  const states = await mapPool(S, POOL, (s) => swap.swaps(s.swapId));
  const notE4 = states.filter((st: any) => Number(st.e) !== 4).length;
  if (notE4) throw new Error(`N=${N}: ${notE4}/${N} swaps did not reach E4`);

  const ethBlocks = (await provider.getBlockNumber()) - ethBlock0;
  const btcVbytes = fundVbytes + spendVbytes;
  const btcFeeSats = fundFeeSats + spendFeeSats;

  return {
    N, endToEndMs, msPerSwap: +(endToEndMs / N).toFixed(3), phaseMs,
    ethBlocks, btcBlocks,
    btcHeightStart: btcHeight0, btcHeightEnd: await rpc.getBlockCount(),
    gasTotal: Number(gasTotal), gasPerSwap: Math.round(Number(gasTotal) / N),
    evmTxs: resp.length,
    btcTxs: 2 * N,
    fundVbytes, spendVbytes, btcVbytes,
    vbytesPerSwap: +(btcVbytes / N).toFixed(2),
    fundFeeSats, spendFeeSats, btcFeeSats,
    feeSatsPerSwap: +(btcFeeSats / N).toFixed(2),
    allReachedE4: true,
    btcRpcRetries: rpcRetries,
  };
}

async function main() {
  const mineAddr = await rpc.call<string>("getnewaddress", [], true);
  const rows: any[] = [];
  const OUT = process.env.OUTJSON || path.join(__dirname, "..",
    "Final_Result_For_Paper", "Scalability", "endtoend_v4.json");
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  // A sweep to N=1000 runs for many minutes; flush after EVERY level so a failure at one
  // level costs that level and not the whole campaign.
  const flush = () => fs.writeFileSync(OUT, JSON.stringify(manifest(rows), null, 2));
  for (let run = 1; run <= RUNS; run++) {
    for (const N of COUNTS) {
      const r = await runLevel(N, mineAddr);
      rows.push({ run, ...r });
      flush();
      console.log(
        `run ${run}  N=${String(N).padStart(4)}  end-to-end ${String(r.endToEndMs).padStart(7)} ms ` +
        `(${r.msPerSwap} ms/swap)  gas/swap ${r.gasPerSwap.toLocaleString()}  ` +
        `vB/swap ${r.vbytesPerSwap}  fee/swap ${r.feeSatsPerSwap} sat  ` +
        `blocks eth=${r.ethBlocks} btc=${r.btcBlocks}`);
    }
  }
  flush();
  console.log("wrote", OUT);
}

function manifest(rows: any[]) {
  return {
    generatedAt: new Date().toISOString(),
    version: "V4",
    script: "scripts/benchmarkEndToEnd.ts",
    question: "End-to-end cost of N concurrent swaps: wall clock, blocks, gas, Bitcoin bytes and fees.",
    timedWindow: "EVERYTHING: setup, all Ethereum phases, all Bitcoin RPC, both Bitcoin " +
      "blocks and their burial blocks, and all 2N Merkle proofs. Nothing is excluded.",
    notLatency: "Hardhat and regtest both mine on demand, so no real inter-block time is " +
      "included. Blocks consumed on each chain are reported instead; this file performs no " +
      "multiplication by any block interval and derives no confirmation latency.",
    protocolOrder: "propose -> lockEth -> read stateHash -> fund BTC HTLC with the " +
      "commitment in an OP_RETURN of the same transaction -> confirm+bury -> mirrorBtcLock " +
      "-> spend redeem leaf -> confirm+bury -> mirrorBtcRedeem -> finalizeRedeem",
    config: { COUNTS, POOL, RUNS, minConf: MIN_CONF, minMargin: MIN_MARGIN,
              reorgWindow: REORG_WINDOW, amountBtc: AMOUNT_BTC, fundFeeRateSatPerVb: FEE_RATE,
              redeemFeeSats: FEE_SATS },
    btc: { real: true, regtest: true, rpc: process.env.BTC_RPC_URL, wallet: process.env.BTC_WALLET },
    rows,
  };
}

main().catch((e) => { console.error(e); process.exit(1); });
