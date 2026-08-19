/**
 * CONCURRENT throughput under HEALTHY vs ADVERSARIAL (deadlock/recovery) load for
 * SwapStateMachineV2, N = 50..500, repeated RUNS times.  Same methodology as
 * benchmarkConcurrent.ts (fresh contracts per level via hardhat_reset, in-memory
 * BTC sim for untimed prep, only the EVM phases timed, N txs fired concurrently,
 * throughput = N / wall-seconds).
 *
 *   healthy   : propose -> lockEth -> mirrorBtcLock -> mirrorBtcRedeem -> finalizeRedeem   (E4/B2)
 *   deadlock  : propose -> lockEth -> mirrorBtcLock -> [counterparty abandons] ->
 *               R1 timelock refund -> mirrorBtcRefund                                       (E5/B3)
 *   (the deadlock/adversarial path is the recovery an attacker can force; we show it
 *    still settles all N and sustains throughput.)
 *
 * Out: Result/Scalability/concurrent_attack.json  (rows carry both scenarios)
 * Run: for p in 1..10: APPEND=1 RUNS=1 npx hardhat run scripts/benchmarkConcurrentAttack.ts
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcSimNode } from "../src/btc/simnode";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";

const COUNTS = (process.env.COUNTS || "50,100,150,200,250,300,350,400,450,500")
  .split(",").map((x) => parseInt(x.trim(), 10));
const POOL = parseInt(process.env.POOL || "64", 10);
const RUNS = parseInt(process.env.RUNS || "10", 10);
const OUT = process.env.OUTJSON || "Result/Scalability/concurrent_attack.json";
const GLIM = { propose: 320000n, lockEth: 140000n, mirrorBtcLock: 170000n,
               mirrorBtcRedeem: 180000n, finalizeRedeem: 130000n, refund: 130000n,
               mirrorBtcRefund: 150000n, submitHeader: 170000n };

async function mapPool<T, R>(items: T[], limit: number, fn: (it: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let idx = 0;
  async function w() { while (idx < items.length) { const i = idx++; out[i] = await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, w));
  return out;
}
async function deploy() {
  const btcMirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy();
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2")).deploy(await btcMirror.getAddress());
  return { swap, btcMirror };
}

async function prep(N: number, btc: BtcSimNode, withRedeem: boolean) {
  const amountBtc = 0.001;
  const S: any[] = [];
  for (let i = 0; i < N; i++) {
    const secret = ethers.hexlify(ethers.randomBytes(32));
    const hashlock = ethers.sha256(secret);
    const aliceBtc = htlc.makeKeyPair(), bobBtc = htlc.makeKeyPair();
    const locktime = (await btc.getBlockCount()) + 5;              // low CLTV so refund is spendable
    const script = htlc.buildHtlcScript({
      hash: Buffer.from(hashlock.slice(2), "hex"),
      redeemerPub: Buffer.from(aliceBtc.publicKey), refunderPub: Buffer.from(bobBtc.publicKey), locktime });
    S.push({ secret, hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)),
             h: htlc.htlcFromScript(script), script, aliceBtc, bobBtc, locktime });
  }
  for (const s of S) s.fundTxid = await btc.sendToAddress(s.h.address, amountBtc);
  await btc.generateToAddress(1, await btc.getNewAddress());
  const lockBlk = (await btc.getTransaction(S[0].fundTxid)).blockhash;
  for (const s of S) s.lockProof = await buildMerkleProof(btc, lockBlk, s.fundTxid);
  for (const s of S) { const o = await htlc.findHtlcOutput(btc, s.fundTxid, s.h.address); s.vout = o.vout; s.valueSats = o.valueSats;
    s.rawHex = await htlc.strippedTxHex(btc, s.fundTxid); s.scriptHex = "0x" + s.script.toString("hex"); }
  if (withRedeem) {
    for (const s of S) {
      const hex = htlc.buildRedeemTx({ prevTxid: s.fundTxid, prevVout: s.vout, prevValueSats: s.valueSats,
        redeemScript: s.script, secret: Buffer.from(s.secret.slice(2), "hex"),
        toAddress: await btc.getNewAddress(), feeSats: 2000, signer: s.aliceBtc });
      s.spendTxid = await btc.sendRawTransaction(hex);
    }
  } else {
    const need = S[0].locktime - (await btc.getBlockCount());
    if (need > 0) await btc.generateToAddress(need + 1, await btc.getNewAddress());
    for (const s of S) {
      const hex = htlc.buildRefundTx({ prevTxid: s.fundTxid, prevVout: s.vout, prevValueSats: s.valueSats,
        redeemScript: s.script, toAddress: await btc.getNewAddress(), feeSats: 2000, signer: s.bobBtc, locktime: s.locktime });
      s.spendTxid = await btc.sendRawTransaction(hex);
    }
  }
  await btc.generateToAddress(1, await btc.getNewAddress());
  const spendBlk = (await btc.getTransaction(S[0].spendTxid)).blockhash;
  for (const s of S) s.spendProof = await buildMerkleProof(btc, spendBlk, s.spendTxid);
  return S;
}

async function runScenario(N: number, healthy: boolean) {
  await ethers.provider.send("hardhat_reset", []);
  const [deployer, alice, bob] = await ethers.getSigners();
  const { swap, btcMirror } = await deploy();
  const btc = new BtcSimNode(N + 60);
  const amountEth = ethers.parseEther("0.001"); const vBsats = 100000;
  const provider = ethers.provider;
  const now = (await provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;
  const S = await prep(N, btc, healthy);

  await provider.send("evm_setAutomine", [false]);
  const drain = async () => { for (;;) { await provider.send("evm_mine", []);
    const b = await provider.getBlock("latest"); if (!b || b.transactions.length === 0) break; } };
  const fire = async (signer: any, gas: bigint, call: (i: number, nonce: number) => Promise<any>) => {
    const base = await provider.getTransactionCount(await signer.getAddress());
    const sent = await mapPool([...Array(N).keys()], POOL, (i) => call(i, base + i));
    await drain(); return sent;
  };
  const resp: any[] = [];
  const t0 = Date.now();

  resp.push(...await fire(deployer, GLIM.propose, (i, nonce) =>
    swap.propose(S[i].swapId, alice.address, bob.address, amountEth, vBsats, S[i].hashlock, T_E, T_B, { nonce, gasLimit: GLIM.propose })));
  resp.push(...await fire(alice, GLIM.lockEth, (i, nonce) =>
    swap.connect(alice).lockEth(S[i].swapId, { value: amountEth, nonce, gasLimit: GLIM.lockEth })));
  resp.push(await btcMirror.submitHeader(S[0].lockProof.header, S[0].lockProof.height)); await drain();
  resp.push(...await fire(deployer, GLIM.mirrorBtcLock, (i, nonce) =>
    swap.mirrorBtcLock(S[i].swapId, S[i].rawHex, S[i].scriptHex, S[i].vout, S[i].lockProof.blockHashLE, S[i].lockProof.proof, S[i].lockProof.index, { nonce, gasLimit: GLIM.mirrorBtcLock })));

  if (healthy) {
    resp.push(await btcMirror.submitHeader(S[0].spendProof.header, S[0].spendProof.height)); await drain();
    resp.push(...await fire(deployer, GLIM.mirrorBtcRedeem, (i, nonce) =>
      swap.mirrorBtcRedeem(S[i].swapId, S[i].secret, S[i].spendProof.blockHashLE, S[i].spendProof.txidLE, S[i].spendProof.proof, S[i].spendProof.index, { nonce, gasLimit: GLIM.mirrorBtcRedeem })));
    resp.push(...await fire(deployer, GLIM.finalizeRedeem, (i, nonce) =>
      swap.finalizeRedeem(S[i].swapId, { nonce, gasLimit: GLIM.finalizeRedeem })));
  } else {
    await provider.send("evm_increaseTime", [100001]);          // past T_E -> refund enabled
    resp.push(...await fire(deployer, GLIM.refund, (i, nonce) =>
      swap.refund(S[i].swapId, { nonce, gasLimit: GLIM.refund })));
    resp.push(await btcMirror.submitHeader(S[0].spendProof.header, S[0].spendProof.height)); await drain();
    resp.push(...await fire(deployer, GLIM.mirrorBtcRefund, (i, nonce) =>
      swap.mirrorBtcRefund(S[i].swapId, S[i].spendProof.blockHashLE, S[i].spendProof.txidLE, S[i].spendProof.proof, S[i].spendProof.index, { nonce, gasLimit: GLIM.mirrorBtcRefund })));
  }
  const execMs = Date.now() - t0;
  await provider.send("evm_setAutomine", [true]);
  let g = 0n; for (const r of await Promise.all(resp.map((t: any) => t.wait()))) g += r.gasUsed;
  // verify a sample reached the right terminal
  const s0 = await swap.getSwap(S[0].swapId);
  const okTerminal = healthy ? (Number(s0[7]) === 4 && Number(s0[8]) === 2) : (Number(s0[7]) === 5 && Number(s0[8]) === 3);
  return { execMs, throughput: +(N / (execMs / 1000)).toFixed(1), gasPerSwap: Math.round(Number(g) / N), okTerminal };
}

async function main() {
  console.log(`Healthy-vs-deadlock throughput (RUNS=${RUNS}): ${COUNTS.join(", ")}`);
  const allRuns: any[][] = [];
  for (let run = 1; run <= RUNS; run++) {
    const rows: any[] = [];
    for (const N of COUNTS) {
      const h = await runScenario(N, true);
      const d = await runScenario(N, false);
      rows.push({ swaps: N,
        healthyMs: h.execMs, healthyTp: h.throughput, healthyGas: h.gasPerSwap, healthyOk: h.okTerminal,
        deadlockMs: d.execMs, deadlockTp: d.throughput, deadlockGas: d.gasPerSwap, deadlockOk: d.okTerminal });
      console.log(`  [run ${run}] N=${String(N).padStart(3)} | healthy ${String(h.throughput).padStart(6)}/s (ok=${h.okTerminal}) | deadlock ${String(d.throughput).padStart(6)}/s (ok=${d.okTerminal})`);
    }
    allRuns.push(rows);
  }
  fs.mkdirSync("Result/Scalability", { recursive: true });
  let prior: any[] = [];
  if (process.env.APPEND === "1" && fs.existsSync(OUT)) { try { prior = JSON.parse(fs.readFileSync(OUT, "utf8")).runs || []; } catch {} }
  const merged = prior.concat(allRuns);
  fs.writeFileSync(OUT, JSON.stringify({ counts: COUNTS, route: "redeem-mirror", scenarios: ["healthy", "deadlock"], runs: merged }, null, 2));
  console.log(`\nSaved -> ${OUT}  (this proc +${allRuns.length}, total ${merged.length} runs)`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
