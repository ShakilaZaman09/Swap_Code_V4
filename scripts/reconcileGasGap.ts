/**
 * GAS-GAP RECONCILIATION (V4).
 *
 * WHY THIS EXISTS
 * ---------------
 * Two gas-per-swap figures appear in the Scalability section and they disagree:
 *
 *   base_vs_full.json    happyTotalInclPropose.full = 435,478   (ONE swap)
 *   concurrent_runs.json gasPerSwap                 ~ 465k-470k (N concurrent swaps)
 *
 * Publishing both without an exact account of the difference is a referee magnet.
 * This script measures — it does not model — every candidate term, by running the
 * SAME real pipeline benchmarkConcurrent.ts runs (real P2WSH HTLCs funded by the live
 * regtest bitcoind, real redeem-leaf spends Core accepts, real blocks, real Merkle
 * proofs read out of those blocks) at a ladder of small N, and reporting per-phase gas
 * plus an exact calldata/execution split for every transaction.
 *
 * WHAT IT ISOLATES
 * ----------------
 *  1. AMORTISED RELAY.  A level submits minConf+1 = 4 submitHeader transactions no
 *     matter how many swaps ride on them; base_vs_full's per-swap total excludes them.
 *     Measured here per header, so the per-swap share 4*G/N is exact.
 *  2. MERKLE PROOF DEPTH.  mirrorBtcLock and mirrorBtcRedeem each carry a bytes32[]
 *     branch. With one swap the proving block holds 2 transactions => branch length 1.
 *     With N swaps sharing a block it is ceil(log2(N+1)). The ladder N = 1,2,4,...,64
 *     walks branch length 1..7 so the marginal gas of one sibling is measured directly
 *     for each function instead of being inferred from the sweep's aggregate.
 *  3. FUNDING-TRANSACTION SHAPE.  base_vs_full funds with `sendToAddress`;
 *     benchmarkConcurrent funds with `createrawtransaction`+`fundrawtransaction`
 *     (minconf:1) so the batch can share one block. Different input/output counts mean
 *     different raw-tx calldata. Both funding routes are run at N=1 so the term is
 *     measured, not assumed.
 *
 * Every transaction's calldata is counted byte-by-byte and priced at the Cancun
 * intrinsic rates (21,000 + 16/nonzero + 4/zero), so "calldata" and "execution" are
 * separated exactly rather than estimated.
 *
 * DOES NOT TOUCH contracts/. DOES NOT WRITE concurrent_runs.json.
 * Out: Final_Result_For_Paper/Scalability/gas_gap_reconciliation.json
 * Run: npx hardhat run scripts/reconcileGasGap.ts        (in-process EVM + live bitcoind)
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

const LADDER = (process.env.LADDER || "1,2,4,8,16,32,64").split(",").map((x) => parseInt(x, 10));
const AMOUNT_BTC = 0.001;
const AMOUNT_SATS = Math.round(AMOUNT_BTC * 1e8);

const btcWork = { p2wshFunded: 0, redeemLeafSpent: 0, blocksMined: 0, merkleProofs: 0 };

/** Exact Cancun intrinsic cost of a call's calldata: 21000 + 16/nonzero + 4/zero. */
function calldataGas(dataHex: string) {
  const b = Buffer.from(dataHex.replace(/^0x/, ""), "hex");
  let zero = 0;
  for (const x of b) if (x === 0) zero++;
  const nonzero = b.length - zero;
  return { bytes: b.length, zeroBytes: zero, nonzeroBytes: nonzero,
           intrinsicGas: 21000 + 16 * nonzero + 4 * zero };
}

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;

/** benchmarkConcurrent's funding route: batched, shares one block, minconf:1. */
async function fundBatched(addr: string) {
  const raw = await rpc.call<string>("createrawtransaction", [[], [{ [addr]: AMOUNT_BTC }]], false);
  const funded = await rpc.call<any>("fundrawtransaction",
    [raw, { lockUnspents: false, fee_rate: 5, minconf: 1 }]);
  const signed = await rpc.call<any>("signrawtransactionwithwallet", [funded.hex]);
  const txid = await rpc.sendRawTransaction(signed.hex);
  btcWork.p2wshFunded++;
  return { txid, signedHex: signed.hex };
}

/** base_vs_full / per_state_cost funding route, for the shape comparison. */
async function fundSendToAddress(addr: string) {
  const txid = await rpc.sendToAddress(addr, AMOUNT_BTC);
  const signedHex = await rpc.getRawTransaction(txid, false) as unknown as string;
  btcWork.p2wshFunded++;
  return { txid, signedHex };
}

function voutOf(signedHex: string, spk: Buffer) {
  const tx = bitcoin.Transaction.fromHex(signedHex);
  for (let i = 0; i < tx.outs.length; i++)
    if (Buffer.from(tx.outs[i].script).equals(spk))
      return { vout: i, valueSats: Number(tx.outs[i].value) };
  throw new Error("HTLC output not found");
}

function txShape(signedHex: string) {
  const tx = bitcoin.Transaction.fromHex(signedHex);
  return { inputs: tx.ins.length, outputs: tx.outs.length,
           strippedBytes: Buffer.from(strip(signedHex).slice(2), "hex").length };
}

async function deploy() {
  const btcMirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await btcMirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  return { swap, btcMirror };
}

async function level(N: number, fundRoute: "fundraw" | "sendtoaddress", mineAddr: string) {
  await ethers.provider.send("hardhat_reset", []);
  const [deployer, alice, bob] = await ethers.getSigners();
  const { swap, btcMirror } = await deploy();
  const provider = ethers.provider;

  const amountEth = ethers.parseEther("0.001");
  const now = (await provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;

  // ---- REAL Bitcoin prep (identical in kind to benchmarkConcurrent) ----------
  const tip = await rpc.getBlockCount();
  const base: any[] = [];
  for (let i = 0; i < N; i++) {
    const { secret, hashlock } = newSecret();
    const aKey = htlc.makeKeyPair(), bKey = htlc.makeKeyPair();
    const script = buildScript(hashlock, tip + 50, aKey, bKey);
    const h = htlc.htlcFromScript(script);
    base.push({ secret, hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)), aKey,
                script, scriptHex: hx(script), scriptPubKey: h.scriptPubKey, address: h.address });
  }
  const funded: any[] = [];
  for (const b of base) {
    const { txid, signedHex } = fundRoute === "fundraw"
      ? await fundBatched(b.address) : await fundSendToAddress(b.address);
    const o = voutOf(signedHex, b.scriptPubKey);
    funded.push({ ...b, fundTxid: txid, fundRaw: strip(signedHex), ...o,
                  fundShape: txShape(signedHex) });
  }
  const [lockBlk] = await rpc.generateToAddress(1, mineAddr); btcWork.blocksMined++;
  const lockHeight = (await rpc.getBlockHeader(lockBlk, true)).height;
  const lockBlkTxs = (await rpc.getBlock(lockBlk, 1)).tx.length;

  const redeemed: any[] = [];
  for (const f of funded) {
    const hex = htlc.buildRedeemTx({
      prevTxid: f.fundTxid, prevVout: f.vout, prevValueSats: f.valueSats,
      redeemScript: f.script, secret: Buffer.from(f.secret.slice(2), "hex"),
      toAddress: mineAddr, feeSats: FEE_SATS, signer: f.aKey });
    const txid = await rpc.sendRawTransaction(hex); btcWork.redeemLeafSpent++;
    redeemed.push({ ...f, redeemTxid: txid, redeemRaw: strip(hex), redeemShape: txShape(hex) });
  }
  const [redeemBlk] = await rpc.generateToAddress(1, mineAddr); btcWork.blocksMined++;
  const redeemHeight = (await rpc.getBlockHeader(redeemBlk, true)).height;
  const redeemBlkTxs = (await rpc.getBlock(redeemBlk, 1)).tx.length;
  const need = redeemHeight + MIN_CONF - 1 - (await rpc.getBlockCount());
  if (need > 0) { await rpc.generateToAddress(need, mineAddr); btcWork.blocksMined += need; }

  const swaps: any[] = [];
  for (const r of redeemed) {
    swaps.push({ ...r,
      lockProof: await buildMerkleProof(rpc, lockBlk, r.fundTxid),
      redeemProof: await buildMerkleProof(rpc, redeemBlk, r.redeemTxid) });
    btcWork.merkleProofs += 2;
  }

  // ---- EVM: same five phases, but every receipt attributed to its phase -------
  const g: Record<string, number[]> = { propose: [], lockEth: [], submitHeader: [],
    mirrorBtcLock: [], mirrorBtcRedeem: [], finalizeRedeem: [] };
  const cd: Record<string, any[]> = { propose: [], lockEth: [], submitHeader: [],
    mirrorBtcLock: [], mirrorBtcRedeem: [], finalizeRedeem: [] };
  const fire = async (phase: string, p: Promise<any>) => {
    const t = await p;
    const rc = await t.wait();
    if (Number(rc.status) !== 1) throw new Error(`${phase} reverted`);
    g[phase].push(Number(rc.gasUsed));
    cd[phase].push(calldataGas(t.data));
    return rc;
  };

  for (const s of swaps) await fire("propose", swap.propose(
    s.swapId, alice.address, bob.address, amountEth, AMOUNT_SATS, s.hashlock, T_E, T_B));
  for (const s of swaps) await fire("lockEth", swap.connect(alice).lockEth(s.swapId, { value: amountEth }));

  for (let h = lockHeight; h <= lockHeight + MIN_CONF - 1; h++) {
    const bh = await rpc.getBlockHash(h);
    await fire("submitHeader", btcMirror.submitHeader("0x" + (await rpc.getBlockHeader(bh, false)), h));
  }
  for (const s of swaps) await fire("mirrorBtcLock", swap.mirrorBtcLock(
    s.swapId, s.fundRaw, s.scriptHex, s.vout,
    s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index));

  for (let h = lockHeight + MIN_CONF; h <= redeemHeight + MIN_CONF - 1; h++) {
    const bh = await rpc.getBlockHash(h);
    await fire("submitHeader", btcMirror.submitHeader("0x" + (await rpc.getBlockHeader(bh, false)), h));
  }
  for (const s of swaps) await fire("mirrorBtcRedeem", swap.mirrorBtcRedeem(
    s.swapId, s.secret, s.redeemRaw,
    s.redeemProof.blockHashLE, s.redeemProof.proof, s.redeemProof.index));
  for (const s of swaps) await fire("finalizeRedeem", swap.finalizeRedeem(s.swapId));

  const st = await swap.swaps(swaps[swaps.length - 1].swapId);
  if (Number(st.e) !== 4) throw new Error(`N=${N}: ended in E=${st.e}, expected E4`);

  const phase = (k: string) => ({
    n: g[k].length, mean: mean(g[k]), min: Math.min(...g[k]), max: Math.max(...g[k]),
    calldataBytes: mean(cd[k].map((c) => c.bytes)),
    intrinsicGas: mean(cd[k].map((c) => c.intrinsicGas)),
    executionGas: mean(g[k]) - mean(cd[k].map((c) => c.intrinsicGas)),
  });
  const perSwapPhases = ["propose", "lockEth", "mirrorBtcLock", "mirrorBtcRedeem", "finalizeRedeem"];
  const perSwapGas = perSwapPhases.reduce((s, k) => s + mean(g[k]), 0);
  const headerGasTotal = g.submitHeader.reduce((s, x) => s + x, 0);

  return {
    N, fundRoute,
    lockBlockTxCount: lockBlkTxs, redeemBlockTxCount: redeemBlkTxs,
    lockProofLen: swaps[0].lockProof.proof.length,
    redeemProofLen: swaps[0].redeemProof.proof.length,
    merkleSiblingsPerSwap: swaps[0].lockProof.proof.length + swaps[0].redeemProof.proof.length,
    fundTxShape: swaps[0].fundShape,
    fundTxStrippedBytesMean: mean(swaps.map((s) => s.fundShape.strippedBytes)),
    fundTxInputsMean: mean(swaps.map((s) => s.fundShape.inputs)),
    redeemTxStrippedBytes: swaps[0].redeemShape.strippedBytes,
    gasByPhase: Object.fromEntries(Object.keys(g).map((k) => [k, phase(k)])),
    headerTxCount: g.submitHeader.length,
    headerGasTotal,
    perSwapGas_fiveTxOnly: perSwapGas,
    perSwapGas_withAmortisedHeaders: perSwapGas + headerGasTotal / N,
    totalGas: perSwapGas * N + headerGasTotal,
  };
}

async function main() {
  const net = await ethers.provider.getNetwork();
  const mineAddr = await rpc.getNewAddress();
  console.log(`gas-gap reconciliation | EVM chainId=${net.chainId} | btc tip=${await rpc.getBlockCount()}`);

  const rows: any[] = [];
  rows.push(await level(1, "sendtoaddress", mineAddr));
  for (const N of LADDER) rows.push(await level(N, "fundraw", mineAddr));
  for (const r of rows)
    console.log(`  N=${String(r.N).padStart(3)} ${r.fundRoute.padEnd(13)} ` +
      `proofLen=${r.lockProofLen}/${r.redeemProofLen} fundBytes=${r.fundTxStrippedBytesMean.toFixed(0)} ` +
      `| 5-tx per swap=${r.perSwapGas_fiveTxOnly.toFixed(0)} ` +
      `| +headers/N=${r.perSwapGas_withAmortisedHeaders.toFixed(0)}`);

  const OUT = process.env.OUTJSON ||
    "Final_Result_For_Paper/Scalability/gas_gap_reconciliation.json";
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({
    generatedAt: new Date().toISOString(),
    purpose: "Exact, measured account of the difference between base_vs_full.json's " +
      "single-swap completion path (435,478 gas) and concurrent_runs.json's ~467k gas/swap.",
    method: "Same real pipeline as benchmarkConcurrent.ts (real P2WSH HTLCs, real redeem-leaf " +
      "spends, real blocks, real Merkle proofs), run at a ladder of small N so Merkle branch " +
      "length walks 1..7, with every transaction's gas attributed to its phase and split into " +
      "Cancun intrinsic calldata cost (21000 + 16/nonzero + 4/zero) and execution gas.",
    evm: { mode: net.name === "hardhat" ? "in-process" : "standalone-node",
           network: net.name, chainId: Number(net.chainId) },
    btc: { real: true, regtest: true, minConf: MIN_CONF, work: btcWork },
    params: { minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW },
    ladder: LADDER, levels: rows,
  }, null, 2));
  console.log(`\nSaved -> ${OUT}`);
  console.log(`Real Bitcoin work: ${JSON.stringify(btcWork)}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
