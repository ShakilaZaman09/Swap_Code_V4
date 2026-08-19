/**
 * SYNCHRONIZATION performance matrix for the mirror mechanism (BTC -> ETH SPV path)
 * on a live Hardhat EVM + Bitcoin Core regtest. Everything here is REAL: real HTLC
 * funding txs land in real Bitcoin blocks padded to a target transaction count, real
 * Merkle inclusion proofs are built from those blocks, and the on-chain verify gas of
 * mirrorBtcLock is measured against the deployed BTCMirror.
 *
 * Produces the data for four panels:
 *   (b) SPV scaling law     — verify gas & proof size vs Bitcoin block occupancy
 *                             (proof depth = ceil(log2(#leaves))).
 *   (a) Sync-gas breakdown  — regress gas = fixed + perHash*depth  => state-write vs
 *                             SPV-verify overhead; header submit measured separately.
 *   (c) Header amortization — one submitHeader (93k) is shared by every swap whose tx
 *                             is in that block; verified by mirroring TWO swaps from a
 *                             single header, then per-swap sync = headerGas/S + mirror.
 *   (d) Directional table   — enforced SPV (gas) vs passive OP_RETURN (+43 vB).
 *
 * Out: Result/Syncronization/sync_matrix.json
 * Run: npx hardhat run scripts/measureSyncMatrix.ts --network localhost   (needs bitcoind)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount } from "../src/config";
import { loadDeployments, newSecret } from "./common";

const SIZES = (process.env.SIZES || "1,2,4,8,16,32,64,128,256,512,1024,2048").split(",").map((x) => parseInt(x, 10));
const KBUILD = parseInt(process.env.KBUILD || "6", 10);    // repeats for off-chain proof-build latency
const KVERIFY = parseInt(process.env.KVERIFY || "25", 10); // repeats for on-chain SPV verify latency
const hrms = () => Number(process.hrtime.bigint() / 1000n) / 1000;

async function main() {
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  const btcMirror: any = await ethers.getContractAt("BTCMirror", dep.btcMirror);
  const verifier: any = await ethers.getContractAt("EthLockVerifier", dep.ethLockVerifier);
  const [, alice, bob] = await ethers.getSigners();
  const rpc = new BtcRpc(btcRpcConfig);
  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const gasOf = async (p: Promise<any>) => Number((await (await p).wait()).gasUsed);
  const nowNode = async () => (await ethers.provider.getBlock("latest"))!.timestamp;
  const amount = ethers.parseEther("1.0");
  const vBsats = Math.round(btcSwapAmount * 1e8);

  // set up a swap to E1 (propose + lockEth) and return the funded HTLC handle
  async function lockedSwap() {
    const { hashlock } = newSecret();
    const swapId = ethers.hexlify(ethers.randomBytes(32));
    const T_B = (await nowNode()) + 5000, T_E = (await nowNode()) + 100000;
    const a = htlc.makeKeyPair(), b = htlc.makeKeyPair();
    const locktime = (await rpc.getBlockCount()) + 20;
    const script = htlc.buildHtlcScript({ hash: Buffer.from(hashlock.slice(2), "hex"),
      redeemerPub: Buffer.from(a.publicKey), refunderPub: Buffer.from(b.publicKey), locktime });
    const h = htlc.htlcFromScript(script);
    await (await swap.propose(swapId, alice.address, bob.address, amount, vBsats, hashlock, T_E, T_B)).wait();
    await (await swap.connect(alice).lockEth(swapId, { value: amount })).wait();
    return { swapId, hashlock, T_B, h };
  }

  // measure header submit gas once (paid once per Bitcoin block, amortized over swaps)
  let headerGas = 0;

  // ---------- (b) SPV scaling sweep ----------
  const sweep: any[] = [];
  const padAddr = await rpc.getNewAddress();
  // Pre-fund a large pool of INDEPENDENT, mature coinbase UTXOs so each padding tx spends
  // its own UTXO (mempool ancestor chain = 1). Chaining sendtoaddress hits bitcoind's
  // default 25-deep unconfirmed-chain limit, capping block size; independent inputs don't.
  const maxTarget = Math.max(...SIZES);
  const walletAddr = await rpc.getNewAddress();
  await rpc.generateToAddress(maxTarget + 130, walletAddr); // coinbases + 100-conf maturity headroom
  // fill the mempool with (K-1) independent 1-in/1-out padding txs
  async function padTo(K: number) {
    if (K <= 1) return;
    const utxos = (await rpc.call<any[]>("listunspent", [1, 9999999]))
      .filter((u) => u.spendable && u.amount > 0.0002);
    let used = 0;
    for (const u of utxos) {
      if (used >= K - 1) break;
      const raw = await rpc.call<string>("createrawtransaction",
        [[{ txid: u.txid, vout: u.vout }], [{ [padAddr]: +(u.amount - 0.00005).toFixed(8) }]], false);
      const signed = await rpc.call<any>("signrawtransactionwithwallet", [raw]);
      await rpc.sendRawTransaction(signed.hex);
      used++;
    }
    if (used < K - 1) throw new Error(`only ${used} independent pad UTXOs available, need ${K - 1}`);
  }
  for (const target of SIZES) {
    const s = await lockedSwap();
    // broadcast the HTLC funding tx FIRST, on a clean mempool (fundrawtransaction coin-selection
    // is brittle once thousands of padding txs are pending), then pad around it.
    const commit = await verifier.ethLockCommitment(s.swapId);
    const fundTxid = await htlc.fundHtlcWithOpReturn(rpc, s.h.address, btcSwapAmount, commit);
    // pad the mempool so the mined block carries ~`target` non-coinbase txs
    await padTo(target);
    await mine(1); // one block absorbs coinbase + padding + our funding tx
    const blk = await rpc.call<any>("getblock", [(await rpc.getTransaction(fundTxid)).blockhash, 1]);
    const nLeaves = blk.tx.length; // includes coinbase
    // OFF-CHAIN proof-build latency: fetch block + build the Merkle tree (O(N) in block size),
    // mean of KBUILD repeats to damp RPC noise.
    let tb = 0, lp: any;
    for (let k = 0; k < KBUILD; k++) { const t0 = hrms(); lp = await buildMerkleProof(rpc, blk.hash, fundTxid); tb += hrms() - t0; }
    const buildMs = tb / KBUILD;
    // ON-CHAIN latencies (tx broadcast -> receipt)
    const th = hrms(); const hg = await gasOf(btcMirror.submitHeader(lp.header, lp.height)); const headerMs = hrms() - th;
    if (!headerGas) headerGas = hg;
    // on-chain SPV VERIFY latency: repeated view calls to the pure Merkle verifier (root now
    // anchored by submitHeader), mean of KVERIFY samples -> clean, depth-honest measurement.
    let tv = 0;
    for (let k = 0; k < KVERIFY; k++) {
      const t0 = hrms();
      await btcMirror.verifyTx.staticCall(lp.blockHashLE, lp.txidLE, lp.proof, lp.index);
      tv += hrms() - t0;
    }
    const verifyMs = tv / KVERIFY;
    const tm = hrms();
    const gLock = await gasOf(swap.mirrorBtcLock(s.swapId, await htlc.strippedTxHex(rpc, fundTxid), "0x" + s.script.toString("hex"), (await htlc.findHtlcOutput(rpc, fundTxid, s.h.address)).vout,
      lp.blockHashLE, lp.proof, lp.index));
    const mirrorMs = hrms() - tm;
    sweep.push({ targetTxs: target, blockLeaves: nLeaves, proofDepth: lp.proof.length,
      proofBytes: lp.proof.length * 32, mirrorLockGas: gLock, headerGas: hg,
      buildMs, verifyMs, headerMs, mirrorMs });
    console.log(`  leaves=${String(nLeaves).padStart(4)} depth=${String(lp.proof.length).padStart(2)} ` +
      `gas=${gLock} | build=${buildMs.toFixed(2)}ms verify=${verifyMs.toFixed(3)}ms header=${headerMs.toFixed(1)}ms`);
  }

  // ---------- (c) header sharing: ONE header serves S swaps, measured for several S ----------
  // put S HTLC fundings in the SAME block, submit the header ONCE, mirror all S; the per-swap
  // synchronization cost is then sharedHeaderGas/S + (mean mirror gas).
  const SHARE = (process.env.SHARE || "2,4,6,8").split(",").map((x) => parseInt(x, 10));
  const headerSharing: any[] = [];
  for (const Sn of SHARE) {
    const sws = [];
    for (let i = 0; i < Sn; i++) sws.push(await lockedSwap());
    const funds: string[] = [];
    for (const ss of sws) {
      const cc = await verifier.ethLockCommitment(ss.swapId);
      funds.push(await htlc.fundHtlcWithOpReturn(rpc, ss.h.address, btcSwapAmount, cc));
    }
    await mine(1); // all S fundings + coinbase in one block
    const bhx = (await rpc.getTransaction(funds[0])).blockhash;
    const blkx = await rpc.call<any>("getblock", [bhx, 1]);
    const proofs = [];
    for (let i = 0; i < Sn; i++) proofs.push(await buildMerkleProof(rpc, blkx.hash, funds[i]));
    const shGas = await gasOf(btcMirror.submitHeader(proofs[0].header, proofs[0].height)); // ONE header
    const mg: number[] = [];
    for (let i = 0; i < Sn; i++) mg.push(await gasOf(swap.mirrorBtcLock(
      sws[i].swapId, await htlc.strippedTxHex(rpc, funds[i]), "0x" + sws[i].script.toString("hex"), (await htlc.findHtlcOutput(rpc, funds[i], sws[i].h.address)).vout,
      proofs[i].blockHashLE, proofs[i].proof, proofs[i].index)));
    const mMean = mg.reduce((a, b) => a + b, 0) / mg.length;
    const perSwap = shGas / Sn + mMean;
    headerSharing.push({ swaps: Sn, sharedHeaderGas: shGas, mirrorGasMean: mMean,
      blockLeaves: blkx.tx.length, perSwapSyncGas: perSwap });
    console.log(`  share S=${Sn}: 1 header (${shGas}) + ${Sn} mirrors (mean ${mMean.toFixed(0)}) ` +
      `in ${blkx.tx.length}-leaf block -> per-swap sync ${perSwap.toFixed(0)}`);
  }

  const out = {
    generatedAt: new Date().toISOString(),
    network: { evm: "hardhat localhost", btc: "bitcoin core regtest" },
    note: "Mirror = BTC->ETH SPV path. mirrorBtcLock verifies a real Merkle inclusion proof " +
          "on-chain; its gas is fixed state-write + perHash*proofDepth. submitHeader is paid once " +
          "per Bitcoin block and shared by every swap whose tx that block carries. ETH->BTC is a " +
          "passive 32-byte OP_RETURN commitment (+43 vB), not on-chain enforced.",
    headerGas, opReturnVbytes: 43,
    sweep,
    headerSharing,
  };
  fs.writeFileSync("Result/Syncronization/sync_matrix.json", JSON.stringify(out, null, 2));
  console.log(`\nwrote Result/Syncronization/sync_matrix.json  (header ${headerGas} gas, ${sweep.length} depths)`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
