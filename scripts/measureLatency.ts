/**
 * REAL per-state wall-clock latency of the V4 protocol, averaged over N coupled swaps
 * on a live Hardhat EVM + Bitcoin Core regtest. Every ETH transition is a real tx
 * (timed to receipt); every BTC state is a real P2WSH HTLC funded/spent on regtest and
 * mined (timed to a 1-block confirmation) + its SPV proof built and relayed.
 *
 * NOTE: regtest mines on demand, so this is real EXECUTION/RPC latency of the testbed —
 * NOT mainnet block-confirmation time (ETH ~12 s; BTC ~10 min × k confirmations).
 *
 * METHOD — identical to the v2 script wherever V4's API allowed:
 *   * per-state = protocol ON-CHAIN latency: tx broadcast + 1-block confirmation for a
 *     Bitcoin state, tx submission + receipt for an Ethereum one;
 *   * the funder's wallet coin-selection (createrawtransaction + fundrawtransaction +
 *     sign) is NOT the protocol and not on-chain. It is timed separately as
 *     offPathFundWallet and EXCLUDED from every per-state figure and from the total;
 *   * the state keys are v2's, so the figure's panels line up.
 *
 * WHAT V4 FORCED TO CHANGE
 *   1. Constructors: BTCMirror(minConf), SwapStateMachineV2(mirror, minMargin,
 *      reorgWindow). The script deploys its own trio; deployments.json points at a
 *      pre-restart node with no code.
 *   2. BTCMirror.verifyTx now demands a CANONICAL block buried under minConf, so
 *      (a) each Bitcoin fact needs minConf headers relayed rather than one — that
 *          relay is inside the corresponding mirror* state, exactly where v2 put its
 *          single submitHeader, and is ALSO reported alone as testbed.hdrSync*;
 *      (b) minConf-1 extra regtest blocks must be generated to bury the tx. Generating
 *          blocks on demand is a testbed artifact, not protocol latency (on mainnet
 *          this is k × 10 min of waiting, not work), so it is timed as
 *          testbed.burial* and EXCLUDED, and btcLock/btcRedeem/btcRefund keep v2's
 *          exact one-block-confirmation semantics.
 *   3. C9: `refund` has no exit at b == B1, so the abort path runs
 *      btcRefund -> mirrorBtcRefund -> ethRefund. v2 ran ethRefund on a bare timeout
 *      and needed no mirrorBtcRefund at all; that key is new and is a real V4 state.
 *
 * Out: Final_Result_For_Paper/Scalability/latency_states.json  (all runs + mean/min/max/std)
 * Run: N=50 npx hardhat run scripts/measureLatency.ts --network localhost   (needs bitcoind)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount } from "../src/config";
import { newSecret } from "./common";

// The constants every V4 harness uses.
const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
const OUT_DIR = "Final_Result_For_Paper/Scalability";

const N = parseInt(process.env.N || "10", 10);
/** Happy-path on-chain states — v2's keys, in v2's order. Their sum is the total. */
const KEYS = ["propose", "lockEth", "btcLock", "mirrorBtcLock", "btcRedeem", "mirrorBtcRedeem", "finalizeRedeem"];
/** Abort path (separate swap). mirrorBtcRefund is the V4-only C9 evidence step. */
const REFUND = ["btcRefund", "mirrorBtcRefund", "ethRefund"];
/** Testbed artifacts + a diagnostic breakdown. NOT protocol states, never summed. */
const TESTBED = ["burialLock", "burialRedeem", "burialRefund", "hdrSyncLock", "hdrSyncRedeem", "hdrSyncRefund"];

const hrms = () => Number(process.hrtime.bigint() / 1000n) / 1000;
async function time<T>(fn: () => Promise<T>): Promise<[T, number]> { const t0 = hrms(); const r = await fn(); return [r, hrms() - t0]; }

async function main() {
  const net = await ethers.provider.getNetwork();
  const [, alice, bob] = await ethers.getSigners();
  const rpc = new BtcRpc(btcRpcConfig);
  console.log(`chainId=${net.chainId}  btc=${btcRpcConfig.url}/${btcRpcConfig.wallet}  N=${N}`);

  // ---- deploy the V4 trio ----------------------------------------------------
  const btcMirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  await btcMirror.waitForDeployment();
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await btcMirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  await swap.waitForDeployment();
  const verifier: any = await (await ethers.getContractFactory("EthLockVerifier"))
    .deploy(await swap.getAddress());
  await verifier.waitForDeployment();

  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const wait = async (p: Promise<any>) => (await (await p).wait());
  const nowNode = async () => (await ethers.provider.getBlock("latest"))!.timestamp;
  const amount = ethers.parseEther("1.0");
  const vBsats = Math.round(btcSwapAmount * 1e8);

  // One relay cursor for the whole campaign, as a real relayer would keep: headers are
  // fed once, in order. Each mirrored fact needs its block plus minConf-1 successors.
  let synced = 0;
  const syncHeaders = async (from: number, to: number) => {
    let n = 0;
    for (let h = Math.max(from, synced + 1); h <= to; h++) {
      const hash = await rpc.call<string>("getblockhash", [h], false);
      const header = await rpc.call<string>("getblockheader", [hash, false], false);
      await wait(btcMirror.submitHeader("0x" + header, h));
      n++;
    }
    if (to > synced) synced = to;
    return n;
  };

  async function runOnce(): Promise<Record<string, number>> {
    const lat: Record<string, number> = {};
    const { secret, hashlock } = newSecret();
    const swapId = ethers.hexlify(ethers.randomBytes(32));
    const T_B = (await nowNode()) + 5000, T_E = (await nowNode()) + 100000;
    const a = htlc.makeKeyPair(), b = htlc.makeKeyPair();
    const locktime = (await rpc.getBlockCount()) + 10;
    const script = htlc.buildHtlcScript({ hash: Buffer.from(hashlock.slice(2), "hex"),
      redeemerPub: Buffer.from(a.publicKey), refunderPub: Buffer.from(b.publicKey), locktime });
    const h = htlc.htlcFromScript(script);

    [, lat.propose] = await time(() => wait(swap.propose(swapId, alice.address, bob.address, amount, vBsats, hashlock, T_E, T_B)));
    [, lat.lockEth] = await time(() => wait(swap.connect(alice).lockEth(swapId, { value: amount })));
    const commitment = await verifier.ethLockCommitment(swapId);
    // OFF-PATH (funder client wallet): createrawtransaction + fundrawtransaction (UTXO
    // coin-selection) + sign. Not the protocol, not on-chain — a wallet step, so it is
    // timed separately and kept OUT of the per-state on-chain latency (matches how the
    // throughput benchmark preps the Bitcoin leg off the timed path).
    const data = commitment.startsWith("0x") ? commitment.slice(2) : commitment;
    let signedHex = "";
    [, lat.btcFundWallet] = await time(async () => {
      const raw = await rpc.call<string>("createrawtransaction", [[], [{ [h.address]: btcSwapAmount }, { data }]], false);
      const funded = await rpc.call<any>("fundrawtransaction", [raw]);
      signedHex = (await rpc.call<any>("signrawtransactionwithwallet", [funded.hex])).hex;
    });
    // ON-PATH (protocol): broadcast the funding tx + confirm 1 block. Same as v2.
    let fundTxid = "";
    [, lat.btcLock] = await time(async () => { fundTxid = await rpc.sendRawTransaction(signedHex); await mine(1); });
    // TESTBED: bury it to minConf so V4's mirror will admit it. Excluded (see header).
    [, lat.burialLock] = await time(() => mine(MIN_CONF - 1));
    const o = await htlc.findHtlcOutput(rpc, fundTxid, h.address);
    const lp = await buildMerkleProof(rpc, (await rpc.getTransaction(fundTxid)).blockhash, fundTxid);
    const rawLock = await htlc.strippedTxHex(rpc, fundTxid);
    [, lat.mirrorBtcLock] = await time(async () => {
      [lat.nHdrLock, lat.hdrSyncLock] = await time(() => syncHeaders(lp.height, lp.height + MIN_CONF - 1));
      await wait(swap.mirrorBtcLock(swapId, rawLock, "0x" + script.toString("hex"),
        o.vout, lp.blockHashLE, lp.proof, lp.index));
    });

    let redeemTxid = "";
    [, lat.btcRedeem] = await time(async () => {
      const hex = htlc.buildRedeemTx({ prevTxid: fundTxid, prevVout: o.vout, prevValueSats: o.valueSats,
        redeemScript: script, secret: Buffer.from(secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: a });
      redeemTxid = await rpc.sendRawTransaction(hex); await mine(1);
    });
    [, lat.burialRedeem] = await time(() => mine(MIN_CONF - 1));
    const rp = await buildMerkleProof(rpc, (await rpc.getTransaction(redeemTxid)).blockhash, redeemTxid);
    const rawRedeem = await htlc.strippedTxHex(rpc, redeemTxid);
    [, lat.mirrorBtcRedeem] = await time(async () => {
      [lat.nHdrRedeem, lat.hdrSyncRedeem] = await time(() => syncHeaders(rp.height, rp.height + MIN_CONF - 1));
      await wait(swap.mirrorBtcRedeem(swapId, secret, rawRedeem, rp.blockHashLE, rp.proof, rp.index));
    });
    [, lat.finalizeRedeem] = await time(() => wait(swap.finalizeRedeem(swapId)));
    {
      const st = await swap.getSwap(swapId);
      if (Number(st[7]) !== 4 || Number(st[8]) !== 2) throw new Error("happy swap did not reach (E4,B2)");
    }

    // ---- abort path (fresh swap to E2/B1): BTC CLTV refund, mirrored, then ETH refund.
    // C9 forces this order: at b == B1 the escrow has no exit, so the evidence comes first.
    const { hashlock: H2 } = newSecret();
    const id2 = ethers.hexlify(ethers.randomBytes(32));
    const nb = await nowNode();
    const T_B2 = nb + 5000, T_E2 = nb + 100000;
    const a2 = htlc.makeKeyPair(), b2 = htlc.makeKeyPair();
    const lt2 = (await rpc.getBlockCount()) + 3;
    const sc2 = htlc.buildHtlcScript({ hash: Buffer.from(H2.slice(2), "hex"),
      redeemerPub: Buffer.from(a2.publicKey), refunderPub: Buffer.from(b2.publicKey), locktime: lt2 });
    const h2 = htlc.htlcFromScript(sc2);
    await wait(swap.propose(id2, alice.address, bob.address, amount, vBsats, H2, T_E2, T_B2));
    await wait(swap.connect(alice).lockEth(id2, { value: amount }));
    const fund2 = await htlc.fundHtlcWithOpReturn(rpc, h2.address, btcSwapAmount, await verifier.ethLockCommitment(id2));
    await mine(MIN_CONF);
    const o2 = await htlc.findHtlcOutput(rpc, fund2, h2.address);
    const lp2 = await buildMerkleProof(rpc, (await rpc.getTransaction(fund2)).blockhash, fund2);
    await syncHeaders(lp2.height, lp2.height + MIN_CONF - 1);
    await wait(swap.mirrorBtcLock(id2, await htlc.strippedTxHex(rpc, fund2),
      "0x" + sc2.toString("hex"), o2.vout, lp2.blockHashLE, lp2.proof, lp2.index)); // E2/B1

    // BTC CLTV refund (needs height >= lt2 before bitcoind will accept it)
    const need = lt2 - (await rpc.getBlockCount()); if (need > 0) await mine(need + 1);
    let refundTxid = "";
    [, lat.btcRefund] = await time(async () => {
      const hex = htlc.buildRefundTx({ prevTxid: fund2, prevVout: o2.vout, prevValueSats: o2.valueSats,
        redeemScript: sc2, toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: b2, locktime: lt2 });
      refundTxid = await rpc.sendRawTransaction(hex); await mine(1);
    });
    [, lat.burialRefund] = await time(() => mine(MIN_CONF - 1));
    const fp = await buildMerkleProof(rpc, (await rpc.getTransaction(refundTxid)).blockhash, refundTxid);
    const rawRefund = await htlc.strippedTxHex(rpc, refundTxid);
    [, lat.mirrorBtcRefund] = await time(async () => {                              // B1 -> B3
      [lat.nHdrRefund, lat.hdrSyncRefund] = await time(() => syncHeaders(fp.height, fp.height + MIN_CONF - 1));
      await wait(swap.mirrorBtcRefund(id2, rawRefund, fp.blockHashLE, fp.proof, fp.index));
    });
    [, lat.ethRefund] = await time(() => wait(swap.refund(id2)));                    // E2 -> E5
    {
      const st = await swap.getSwap(id2);
      if (Number(st[7]) !== 5 || Number(st[8]) !== 3) throw new Error("abort swap did not reach (E5,B3)");
    }
    return lat;
  }

  const runs: Record<string, number>[] = [];
  for (let i = 0; i < N; i++) { const r = await runOnce(); runs.push(r); console.log(`run ${i + 1}/${N}  total=${KEYS.reduce((s, k) => s + r[k], 0).toFixed(0)}ms`); }

  const stat = (k: string) => { const v = runs.map((r) => r[k]); const m = v.reduce((a, b) => a + b, 0) / v.length;
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length);
    return { mean: m, min: Math.min(...v), max: Math.max(...v), std: sd }; };
  const stats: Record<string, any> = {}; for (const k of [...KEYS, ...REFUND]) stats[k] = stat(k);
  const testbed: Record<string, any> = {}; for (const k of TESTBED) testbed[k] = stat(k);
  const walletStat = stat("btcFundWallet");   // OFF-PATH funder wallet (excluded from state latency)
  // Guard against silent relay drift: every mirrored fact must cost minConf headers.
  const headersPerSwap: Record<string, any> = {};
  for (const k of ["nHdrLock", "nHdrRedeem", "nHdrRefund"]) {
    const s = stat(k); headersPerSwap[k] = s;
    if (s.min !== MIN_CONF || s.max !== MIN_CONF)
      throw new Error(`${k}: expected exactly ${MIN_CONF} headers per mirrored fact, saw ${s.min}..${s.max}`);
  }
  const totals = runs.map((r) => KEYS.reduce((s, k) => s + r[k], 0));
  const meanTotal = totals.reduce((a, b) => a + b, 0) / totals.length;

  const out = { generatedAt: new Date().toISOString(), runs: N,
    network: { evm: `hardhat localhost (chainId ${net.chainId})`, btc: "bitcoin core regtest (mines on demand)" },
    contracts: {
      BTCMirror: await btcMirror.getAddress(),
      SwapStateMachineV2: await swap.getAddress(),
      EthLockVerifier: await verifier.getAddress(),
    },
    params: { minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW },
    note: "Per-state = protocol ON-CHAIN latency (tx broadcast+confirm / EVM tx). The funder's " +
          "wallet coin-selection (fundrawtransaction) is timed as offPathFundWallet and EXCLUDED from " +
          "the per-state total. Regtest mines on demand, so this is execution latency, not mainnet block time.",
    v4Note: `V4's mirror admits a fact only from a canonical block buried under minConf=${MIN_CONF}. ` +
          "testbed.burial* is the on-demand generation of those extra regtest blocks — a testbed " +
          "artifact, not protocol work, and EXCLUDED from every state and from the total. " +
          "testbed.hdrSync* is the header relay, which IS on-path and is already INCLUDED inside the " +
          "corresponding mirrorBtc* state (v2 included its single submitHeader the same way); it is " +
          "reported alone only as a breakdown and must not be added again. " +
          "mirrorBtcRefund is a new V4 state: under C9 the ETH refund needs proven B3 evidence.",
    happyPathKeys: KEYS, refundPathKeys: REFUND, headersPerMirroredFact: MIN_CONF,
    stats, testbed, headersPerSwap, offPathFundWallet: walletStat, meanTotalMs: meanTotal, allRuns: runs };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(`${OUT_DIR}/latency_states.json`, JSON.stringify(out, null, 2));
  console.log("\nper-state mean (ms):");
  for (const k of [...KEYS, ...REFUND]) console.log(`  ${k.padEnd(16)} ${stats[k].mean.toFixed(1)}  (min ${stats[k].min.toFixed(0)}, max ${stats[k].max.toFixed(0)}, sd ${stats[k].std.toFixed(1)})`);
  console.log("\nexcluded / breakdown (ms):");
  console.log(`  ${"offPathFundWallet".padEnd(16)} ${walletStat.mean.toFixed(1)}`);
  for (const k of TESTBED) console.log(`  ${k.padEnd(16)} ${testbed[k].mean.toFixed(1)}`);
  console.log(`\nmean happy-path total: ${meanTotal.toFixed(1)} ms  (N=${N})`);
  console.log(`wrote ${OUT_DIR}/latency_states.json`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
