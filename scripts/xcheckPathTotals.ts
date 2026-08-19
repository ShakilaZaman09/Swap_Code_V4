/**
 * CROSS-CHECK: why does Scalability's per-state gas exceed the completion/abort path
 * totals quoted elsewhere for V4 (430,201 / 425,559 in newpaper/tab_direction_cost.tex,
 * ~430,189 / ~425,291 in earlier runs of the same harness)?
 *
 * HYPOTHESIS. The two families of numbers come from the SAME contract but from two
 * different sources of Bitcoin data:
 *
 *   SYNTHETIC  test/btcFixtures.ts builds minimal stripped transactions — one input,
 *              one output, no change, no OP_RETURN. This is what measureV4Gas.ts (and
 *              hence the paper table) mirrors.
 *   REAL       scripts/perStateCost.ts mirrors what bitcoind actually produced on
 *              regtest: a wallet-funded lock carrying however many inputs coin
 *              selection chose, an HTLC output and the folded OP_RETURN commitment
 *              output, plus real signed redeem/refund spends.
 *
 * mirrorBtcLock / mirrorBtcRedeem / mirrorBtcRefund all take the raw transaction as
 * calldata, hash it (hash256(rawTx) == txid) and PARSE it on-chain, and they hand the
 * SPV proof to BTCMirror.verifyTx. So gas rises with (i) the raw tx length — real
 * wallet inputs are 41 B of outpoint each — and (ii) the Merkle proof depth, which on
 * regtest is >= 1 because a real block also holds a coinbase, while a synthetic
 * single-leaf block yields an EMPTY proof. propose / lockEth / finalizeRedeem / refund
 * take no raw transaction and no proof, so they should agree to the gas across regimes.
 *
 * This script tests that by running BOTH regimes against the SAME freshly-deployed
 * current bytecode, in one process, and reporting gas AND raw-transaction byte length
 * side by side. Nothing is estimated: both halves are real mined transactions, the
 * synthetic half on a real Hardhat EVM with SPV proofs the real BTCMirror verifies, the
 * real half additionally against a real bitcoind regtest node.
 *
 * Out: Final_Result_For_Paper/Scalability/xcheck_path_totals.json
 * Run: npx hardhat run scripts/xcheckPathTotals.ts --network localhost
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount } from "../src/config";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "../test/btcFixtures";

const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
const OUT_DIR = "Final_Result_For_Paper/Scalability";
const VE = ethers.parseEther("1");

const gasOf = async (p: Promise<any>) => Number((await (await p).wait()).gasUsed);
const rnd = () => ethers.hexlify(ethers.randomBytes(32));
/** byte length of a 0x-prefixed hex string */
const nbytes = (h: string) => (h.startsWith("0x") ? h.length - 2 : h.length) / 2;

async function deployPair() {
  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  await mirror.waitForDeployment();
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  await swap.waitForDeployment();
  return { mirror, swap };
}

// ============================================================ SYNTHETIC regime ==
// Minimal stripped transactions from test/btcFixtures.ts — the regime measureV4Gas.ts
// (and therefore the paper's cost table) measures.
async function synthetic() {
  const [, alice, bob] = await ethers.getSigners();
  const { mirror, swap } = await deployPair();
  const chain = new BtcChain(100);
  const g: Record<string, number> = {}, sz: Record<string, number> = {};
  const VB = 1_000_000n;

  const sync = async () => {
    for (const b of chain.blocks.slice(1)) {
      if (!(await mirror.known(hex(b.hash)))) g.submitHeader = await gasOf(mirror.submitHeader(hex(b.header), b.height));
    }
  };
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const TE = now + 100_000, TB = now + 5_000;

  // ---------------- happy path ----------------
  const secret = rnd(), H = ethers.sha256(secret), id = rnd();
  const cltv = chain.anchor.height + 20;
  g.propose = await gasOf(swap.propose(id, alice.address, bob.address, VE, VB, H, TE, TB));
  g.lockEth = await gasOf(swap.connect(alice).lockEth(id, { value: VE }));

  const script = htlcScript(H, cltv);
  const lockRaw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
  const lockId = txid(lockRaw);
  const lockBlk = chain.add([lockId]);
  chain.confirm(MIN_CONF);
  await sync();
  let p = chain.proofFor(lockBlk, 0);
  sz.lockRawTx = nbytes(hex(lockRaw));
  sz.lockProofLen = p.proof.length;
  g.mirrorBtcLock = await gasOf(
    swap.mirrorBtcLock(id, hex(lockRaw), hex(script), 0, p.blockHashLE, p.proof, p.index));

  const rdRaw = buildTx([{ txid: lockId, vout: 0 }],
    [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x33)) }]);
  const rdBlk = chain.add([txid(rdRaw)]);
  chain.confirm(MIN_CONF);
  await sync();
  p = chain.proofFor(rdBlk, 0);
  sz.redeemRawTx = nbytes(hex(rdRaw));
  sz.redeemProofLen = p.proof.length;
  g.mirrorBtcRedeem = await gasOf(
    swap.mirrorBtcRedeem(id, secret, hex(rdRaw), p.blockHashLE, p.proof, p.index));
  g.finalizeRedeem = await gasOf(swap.finalizeRedeem(id));
  const st = await swap.getSwap(id);
  const happyOk = Number(st[7]) === 4 && Number(st[8]) === 2;

  // ---------------- abort path (second swap, same contract) ----------------
  const id2 = rnd(), H2 = ethers.sha256(rnd());
  const cltv2 = chain.tip.height + 4;
  await (await swap.propose(id2, alice.address, bob.address, VE, VB, H2, TE, TB)).wait();
  await (await swap.connect(alice).lockEth(id2, { value: VE })).wait();
  const sc2 = htlcScript(H2, cltv2);
  const lock2Raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(sc2) }]);
  const lock2Id = txid(lock2Raw);
  const lock2Blk = chain.add([lock2Id]);
  chain.confirm(MIN_CONF);
  await sync();
  p = chain.proofFor(lock2Blk, 0);
  await (await swap.mirrorBtcLock(id2, hex(lock2Raw), hex(sc2), 0, p.blockHashLE, p.proof, p.index)).wait();

  // the CLTV refund must sit in a block at height >= cltv2 and name locktime >= cltv2
  while (chain.tip.height < cltv2) chain.add();
  const rfRaw = buildTx([{ txid: lock2Id, vout: 0 }],
    [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x44)) }], cltv2);
  const rfBlk = chain.add([txid(rfRaw)]);
  chain.confirm(MIN_CONF);
  await sync();
  p = chain.proofFor(rfBlk, 0);
  sz.refundRawTx = nbytes(hex(rfRaw));
  sz.refundProofLen = p.proof.length;
  g.mirrorBtcRefund = await gasOf(
    swap.mirrorBtcRefund(id2, hex(rfRaw), p.blockHashLE, p.proof, p.index));
  const a0 = await ethers.provider.getBalance(alice.address);
  g.refund = await gasOf(swap.refund(id2));
  const a1 = await ethers.provider.getBalance(alice.address);
  const st2 = await swap.getSwap(id2);
  const abortOk = Number(st2[7]) === 5 && Number(st2[8]) === 3 && a1 - a0 === VE;

  return { g, sz, happyOk, abortOk };
}

// ================================================================ REAL regime ==
// Exactly what scripts/perStateCost.ts mirrors: transactions bitcoind produced.
async function real() {
  const [, alice, bob] = await ethers.getSigners();
  const { mirror, swap } = await deployPair();
  const verifier: any = await (await ethers.getContractFactory("EthLockVerifier"))
    .deploy(await swap.getAddress());
  await verifier.waitForDeployment();
  const rpc = new BtcRpc(btcRpcConfig);
  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const nowNode = async () => (await ethers.provider.getBlock("latest"))!.timestamp;
  const g: Record<string, number> = {}, sz: Record<string, number> = {};
  const vBsats = Math.round(btcSwapAmount * 1e8);

  let synced = 0;
  const syncHeaders = async (from: number, to: number) => {
    for (let h = Math.max(from, synced + 1); h <= to; h++) {
      const hash = await rpc.call<string>("getblockhash", [h], false);
      const header = await rpc.call<string>("getblockheader", [hash, false], false);
      g.submitHeader = await gasOf(mirror.submitHeader("0x" + header, h));
    }
    if (to > synced) synced = to;
  };

  // ---------------- happy path ----------------
  const secret = rnd(), H = ethers.sha256(secret), id = rnd();
  const TB = (await nowNode()) + 5000, TE = (await nowNode()) + 100000;
  const aKey = htlc.makeKeyPair(), bKey = htlc.makeKeyPair();
  const lt = (await rpc.getBlockCount()) + 10;
  const script = htlc.buildHtlcScript({ hash: Buffer.from(H.slice(2), "hex"),
    redeemerPub: Buffer.from(aKey.publicKey), refunderPub: Buffer.from(bKey.publicKey), locktime: lt });
  const h = htlc.htlcFromScript(script);

  g.propose = await gasOf(swap.propose(id, alice.address, bob.address, VE, vBsats, H, TE, TB));
  g.lockEth = await gasOf(swap.connect(alice).lockEth(id, { value: VE }));

  const fund = await htlc.fundHtlcWithOpReturn(rpc, h.address, btcSwapAmount, await verifier.ethLockCommitment(id));
  await mine(MIN_CONF);
  const o = await htlc.findHtlcOutput(rpc, fund, h.address);
  const lp = await buildMerkleProof(rpc, (await rpc.getTransaction(fund)).blockhash, fund);
  await syncHeaders(lp.height, lp.height + MIN_CONF - 1);
  const rawLock = await htlc.strippedTxHex(rpc, fund);
  sz.lockRawTx = nbytes(rawLock);
  sz.lockProofLen = lp.proof.length;
  sz.lockNumOutputs = (await rpc.decodeRawTransaction(await rpc.getRawTransaction(fund, false) as any)).vout.length;
  g.mirrorBtcLock = await gasOf(swap.mirrorBtcLock(
    id, rawLock, "0x" + script.toString("hex"), o.vout, lp.blockHashLE, lp.proof, lp.index));

  const redeemHex = htlc.buildRedeemTx({ prevTxid: fund, prevVout: o.vout, prevValueSats: o.valueSats,
    redeemScript: script, secret: Buffer.from(secret.slice(2), "hex"),
    toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: aKey });
  const rtx = await rpc.sendRawTransaction(redeemHex);
  await mine(MIN_CONF);
  const rp = await buildMerkleProof(rpc, (await rpc.getTransaction(rtx)).blockhash, rtx);
  await syncHeaders(rp.height, rp.height + MIN_CONF - 1);
  const rawRedeem = await htlc.strippedTxHex(rpc, rtx);
  sz.redeemRawTx = nbytes(rawRedeem);
  sz.redeemProofLen = rp.proof.length;
  g.mirrorBtcRedeem = await gasOf(swap.mirrorBtcRedeem(id, secret, rawRedeem, rp.blockHashLE, rp.proof, rp.index));
  g.finalizeRedeem = await gasOf(swap.finalizeRedeem(id));
  const st = await swap.getSwap(id);
  const happyOk = Number(st[7]) === 4 && Number(st[8]) === 2;

  // ---------------- abort path (second swap, same contract) ----------------
  const id2 = rnd(), H2 = ethers.sha256(rnd());
  const TB2 = (await nowNode()) + 5000, TE2 = (await nowNode()) + 100000;
  const a2 = htlc.makeKeyPair(), b2 = htlc.makeKeyPair();
  const lt2 = (await rpc.getBlockCount()) + 6;
  const sc2 = htlc.buildHtlcScript({ hash: Buffer.from(H2.slice(2), "hex"),
    redeemerPub: Buffer.from(a2.publicKey), refunderPub: Buffer.from(b2.publicKey), locktime: lt2 });
  const h2 = htlc.htlcFromScript(sc2);
  await (await swap.propose(id2, alice.address, bob.address, VE, vBsats, H2, TE2, TB2)).wait();
  await (await swap.connect(alice).lockEth(id2, { value: VE })).wait();
  const fund2 = await htlc.fundHtlcWithOpReturn(rpc, h2.address, btcSwapAmount, await verifier.ethLockCommitment(id2));
  await mine(MIN_CONF);
  const o2 = await htlc.findHtlcOutput(rpc, fund2, h2.address);
  const lp2 = await buildMerkleProof(rpc, (await rpc.getTransaction(fund2)).blockhash, fund2);
  await syncHeaders(lp2.height, lp2.height + MIN_CONF - 1);
  await (await swap.mirrorBtcLock(id2, await htlc.strippedTxHex(rpc, fund2),
    "0x" + sc2.toString("hex"), o2.vout, lp2.blockHashLE, lp2.proof, lp2.index)).wait();

  const need = lt2 - (await rpc.getBlockCount()); if (need > 0) await mine(need + 1);
  const refundHex = htlc.buildRefundTx({ prevTxid: fund2, prevVout: o2.vout, prevValueSats: o2.valueSats,
    redeemScript: sc2, toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: b2, locktime: lt2 });
  const ftx = await rpc.sendRawTransaction(refundHex);
  await mine(MIN_CONF);
  const fp = await buildMerkleProof(rpc, (await rpc.getTransaction(ftx)).blockhash, ftx);
  await syncHeaders(fp.height, fp.height + MIN_CONF - 1);
  const rawRefund = await htlc.strippedTxHex(rpc, ftx);
  sz.refundRawTx = nbytes(rawRefund);
  sz.refundProofLen = fp.proof.length;
  g.mirrorBtcRefund = await gasOf(swap.mirrorBtcRefund(id2, rawRefund, fp.blockHashLE, fp.proof, fp.index));
  const a0 = await ethers.provider.getBalance(alice.address);
  g.refund = await gasOf(swap.refund(id2));
  const a1 = await ethers.provider.getBalance(alice.address);
  const st2 = await swap.getSwap(id2);
  const abortOk = Number(st2[7]) === 5 && Number(st2[8]) === 3 && a1 - a0 === VE;

  return { g, sz, happyOk, abortOk };
}

const completion = (g: Record<string, number>) =>
  g.propose + g.lockEth + g.mirrorBtcLock + g.mirrorBtcRedeem + g.finalizeRedeem;
const abort = (g: Record<string, number>) =>
  g.propose + g.lockEth + g.mirrorBtcLock + g.mirrorBtcRefund + g.refund;

async function main() {
  const net = await ethers.provider.getNetwork();
  console.log(`chainId=${net.chainId}  btc=${btcRpcConfig.url}/${btcRpcConfig.wallet}`);
  console.log("\nSYNTHETIC regime (test/btcFixtures.ts minimal txs) ...");
  const S = await synthetic();
  console.log("REAL regime (bitcoind regtest wallet txs) ...");
  const R = await real();

  for (const [n, v] of [["synthetic", S], ["real", R]] as const)
    if (!v.happyOk || !v.abortOk) throw new Error(`${n}: did not settle — refusing to write`);

  const keys = ["propose", "lockEth", "mirrorBtcLock", "mirrorBtcRedeem",
                "finalizeRedeem", "mirrorBtcRefund", "refund", "submitHeader"];
  const pad = (s: any, n: number) => String(s).padStart(n);
  console.log("\n" + "state".padEnd(18) + pad("synthetic", 11) + pad("real", 10) + pad("diff", 9));
  console.log("-".repeat(48));
  const diff: Record<string, number> = {};
  for (const k of keys) {
    diff[k] = R.g[k] - S.g[k];
    console.log(k.padEnd(18) + pad(S.g[k], 11) + pad(R.g[k], 10) + pad(diff[k] >= 0 ? "+" + diff[k] : diff[k], 9));
  }
  console.log("-".repeat(48));
  console.log("completion path".padEnd(18) + pad(completion(S.g), 11) + pad(completion(R.g), 10) +
    pad("+" + (completion(R.g) - completion(S.g)), 9));
  console.log("abort path".padEnd(18) + pad(abort(S.g), 11) + pad(abort(R.g), 10) +
    pad("+" + (abort(R.g) - abort(S.g)), 9));
  console.log("\nraw tx bytes fed to the mirror* calls:");
  for (const k of ["lockRawTx", "redeemRawTx", "refundRawTx"])
    console.log(`  ${k.padEnd(14)} synthetic ${pad(S.sz[k], 4)} B   real ${pad(R.sz[k], 4)} B   (+${R.sz[k] - S.sz[k]} B)`);
  console.log("merkle proof depth (32-byte siblings) fed to verifyTx:");
  for (const k of ["lockProofLen", "redeemProofLen", "refundProofLen"])
    console.log(`  ${k.padEnd(14)} synthetic ${pad(S.sz[k], 4)}     real ${pad(R.sz[k], 4)}`);

  const mirrorDiff = diff.mirrorBtcLock + diff.mirrorBtcRedeem;
  const nonMirrorDiff = diff.propose + diff.lockEth + diff.finalizeRedeem + diff.refund;
  const out = {
    generatedAt: new Date().toISOString(),
    purpose: "Attribute the gap between Scalability's per-state gas (real bitcoind txs) " +
             "and the completion/abort path totals quoted from measureV4Gas.ts / " +
             "newpaper/tab_direction_cost.tex (synthetic minimal txs). Same contract " +
             "bytecode, same process, two Bitcoin-data regimes.",
    network: { evm: `chainId ${net.chainId}`, btc: "bitcoin core regtest" },
    contract: "SwapStateMachineV2",
    params: { minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW },
    solc: "0.8.24", optimizer: { enabled: true, runs: 200, viaIR: true }, evmVersion: "cancun",
    correctness: { synthetic: { happy: S.happyOk, abort: S.abortOk }, real: { happy: R.happyOk, abort: R.abortOk } },
    syntheticGas: S.g, realGas: R.g, diff,
    rawTxBytes: { synthetic: S.sz, real: R.sz },
    paths: {
      synthetic: { completion: completion(S.g), abort: abort(S.g) },
      real: { completion: completion(R.g), abort: abort(R.g) },
      completionGap: completion(R.g) - completion(S.g),
      abortGap: abort(R.g) - abort(S.g),
    },
    attribution: {
      gapInMirrorCallsHappy: mirrorDiff,
      gapInNonMirrorCalls: nonMirrorDiff,
      note: "propose / lockEth / finalizeRedeem / refund take no raw Bitcoin transaction, " +
            "so they should agree to the gas across regimes; the whole gap should sit in " +
            "mirrorBtcLock / mirrorBtcRedeem / mirrorBtcRefund, which take the raw tx as " +
            "calldata, hash it and parse its outputs on-chain.",
    },
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(`${OUT_DIR}/xcheck_path_totals.json`, JSON.stringify(out, null, 2));
  console.log(`\ngap in mirror* calls (happy) = ${mirrorDiff};  gap in non-mirror calls = ${nonMirrorDiff}`);
  console.log(`wrote ${OUT_DIR}/xcheck_path_totals.json`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
