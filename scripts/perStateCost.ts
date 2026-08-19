/**
 * Per-state cost profile of the V4 SwapStateMachineV2 lifecycle on a live Hardhat EVM
 * + real Bitcoin Core (regtest): the real Ethereum gas of every transition and the
 * real Bitcoin transaction vsize of every Bitcoin state, measuring the BTC lock
 * (funding) tx BOTH with the folded OP_RETURN commitment and without it.
 *
 * Method is v2's, unchanged where V4's API allowed:
 *   * every gas figure is the gasUsed of a real transaction mined on the live node;
 *   * every vbyte figure is the vsize Bitcoin Core itself reports for a real, fully
 *     signed transaction — decoderawtransaction for the two lock variants (they are
 *     alternatives built from the SAME input, so only one of them is ever broadcast)
 *     and getrawtransaction on the confirmed tx for the redeem and the refund.
 *     Nothing here is an estimate.
 *   * the two lock variants are built from the SAME UTXO and the SAME outputs so the
 *     vsize delta isolates the OP_RETURN output and nothing else.
 *
 * WHAT V4 FORCED TO CHANGE vs the v2 script
 *   1. Constructors: BTCMirror(minConf) and SwapStateMachineV2(mirror, minMargin,
 *      reorgWindow). The script deploys its own trio rather than reading
 *      deployments.json, which on V4 points at a pre-restart node with no code.
 *   2. BTCMirror.verifyTx now requires the proving block to be CANONICAL and buried
 *      under minConf, so each mirrored fact needs `minConf` headers relayed, not one.
 *      submitHeader gas is reported per header and the count is reported with it.
 *   3. mirrorBtcLock / mirrorBtcRedeem / mirrorBtcRefund take the raw transaction
 *      bytes (bound to the proof by hash256(rawTx) == txid) instead of a caller-
 *      asserted txid + terms. Their gas therefore includes real calldata.
 *   4. C9: `refund` is no longer reachable at b == B1. The refund row is measured on
 *      V4's actual abort path, AFTER mirrorBtcRefund has put the swap at b == B3.
 *      v2 measured it on a timeout with b == B1. The b == B0 / t >= T_E exit — the
 *      route directly comparable to v2's — is measured too, as `refundNoBtcLock`.
 *
 * Out: Final_Result_For_Paper/Scalability/per_state_cost.json
 * Run: npx hardhat run scripts/perStateCost.ts --network localhost   (needs bitcoind regtest)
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

async function main() {
  const net = await ethers.provider.getNetwork();
  const [, alice, bob] = await ethers.getSigners();
  const rpc = new BtcRpc(btcRpcConfig);
  console.log(`chainId=${net.chainId}  btc=${btcRpcConfig.url}/${btcRpcConfig.wallet}`);

  // ---- deploy the V4 trio (constructors differ from v2's) --------------------
  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  await mirror.waitForDeployment();
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  await swap.waitForDeployment();
  const verifier: any = await (await ethers.getContractFactory("EthLockVerifier"))
    .deploy(await swap.getAddress());
  await verifier.waitForDeployment();

  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const gasOf = async (p: Promise<any>) => Number((await (await p).wait()).gasUsed);
  const nowNode = async () => (await ethers.provider.getBlock("latest"))!.timestamp;
  const vsizeOf = async (txid: string) => (await rpc.getRawTransaction(txid, true)).vsize as number;
  const amount = ethers.parseEther("1.0");
  const vBsats = Math.round(btcSwapAmount * 1e8);

  const ethGas: Record<string, number> = {};
  const btcVb: Record<string, number> = {};

  // The relay cursor. verifyTx admits a tx only from a canonical block buried under
  // minConf, so proving a tx in block H needs headers H .. H+minConf-1 on the mirror.
  let synced = 0;
  const syncHeaders = async (from: number, to: number) => {
    for (let h = Math.max(from, synced + 1); h <= to; h++) {
      const hash = await rpc.call<string>("getblockhash", [h], false);
      const header = await rpc.call<string>("getblockheader", [hash, false], false);
      ethGas.submitHeader = await gasOf(mirror.submitHeader("0x" + header, h));
    }
    if (to > synced) synced = to;
  };

  // ---- build a real HTLC, and fund it BOTH ways to compare OP_RETURN overhead ----
  const { secret, hashlock } = newSecret();
  const swapId = ethers.hexlify(ethers.randomBytes(32));
  const T_B = (await nowNode()) + 5000, T_E = (await nowNode()) + 100000;
  const aliceBtc = htlc.makeKeyPair(), bobBtc = htlc.makeKeyPair();
  const btcLocktime = (await rpc.getBlockCount()) + 10;
  const script = htlc.buildHtlcScript({
    hash: Buffer.from(hashlock.slice(2), "hex"),
    redeemerPub: Buffer.from(aliceBtc.publicKey), refunderPub: Buffer.from(bobBtc.publicKey),
    locktime: btcLocktime });
  const h = htlc.htlcFromScript(script);

  // (E0) propose  (E1) lockEth
  ethGas.propose = await gasOf(swap.propose(swapId, alice.address, bob.address, amount, vBsats, hashlock, T_E, T_B));
  ethGas.lockEth = await gasOf(swap.connect(alice).lockEth(swapId, { value: amount }));

  // ---- BTC Lock: fund the SAME htlc output from the SAME input, with vs without the
  //      folded OP_RETURN commitment, so the vsize delta isolates ONLY the OP_RETURN
  //      output cost (not coin-selection differences) ----
  const commitment = await verifier.ethLockCommitment(swapId);
  const data = commitment.startsWith("0x") ? commitment.slice(2) : commitment;
  const utxos = await rpc.call<any[]>("listunspent", [1, 9999999]);
  const u = utxos.find((x) => x.amount > btcSwapAmount + 0.01 && x.spendable);
  if (!u) throw new Error("no spendable utxo");
  const changeAddr = await rpc.getNewAddress();
  const change = +(u.amount - btcSwapAmount - 0.00005).toFixed(8);
  const inp = [{ txid: u.txid, vout: u.vout }];
  const rawNo = await rpc.call<string>("createrawtransaction", [inp, [{ [h.address]: btcSwapAmount }, { [changeAddr]: change }]], false);
  const signedNo = await rpc.call<any>("signrawtransactionwithwallet", [rawNo]);
  if (!signedNo.complete) throw new Error("lock (no OP_RETURN) did not sign");
  btcVb["Lock (no OP_RETURN)"] = (await rpc.decodeRawTransaction(signedNo.hex)).vsize;
  const rawYes = await rpc.call<string>("createrawtransaction", [inp, [{ [h.address]: btcSwapAmount }, { data }, { [changeAddr]: change }]], false);
  const signedYes = await rpc.call<any>("signrawtransactionwithwallet", [rawYes]);
  if (!signedYes.complete) throw new Error("lock (+OP_RETURN) did not sign");
  btcVb["Lock (+OP_RETURN)"] = (await rpc.decodeRawTransaction(signedYes.hex)).vsize;
  const fundTxid = await rpc.sendRawTransaction(signedYes.hex);   // broadcast the folded (design) tx
  await mine(MIN_CONF);
  const { vout, valueSats } = await htlc.findHtlcOutput(rpc, fundTxid, h.address);

  // (E2) header relay + mirrorBtcLock
  const lp = await buildMerkleProof(rpc, (await rpc.getTransaction(fundTxid)).blockhash, fundTxid);
  await syncHeaders(lp.height, lp.height + MIN_CONF - 1);
  ethGas.mirrorBtcLock = await gasOf(swap.mirrorBtcLock(
    swapId, await htlc.strippedTxHex(rpc, fundTxid), "0x" + script.toString("hex"),
    vout, lp.blockHashLE, lp.proof, lp.index));

  // ---- BTC Redeem: Alice spends the redeem leaf (reveals secret) ----
  const redeemHex = htlc.buildRedeemTx({ prevTxid: fundTxid, prevVout: vout, prevValueSats: valueSats,
    redeemScript: script, secret: Buffer.from(secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: aliceBtc });
  const redeemTxid = await rpc.sendRawTransaction(redeemHex); await mine(MIN_CONF);
  btcVb["Redeem"] = await vsizeOf(redeemTxid);

  // (E3) mirrorBtcRedeem  (E4) finalizeRedeem
  const rp = await buildMerkleProof(rpc, (await rpc.getTransaction(redeemTxid)).blockhash, redeemTxid);
  await syncHeaders(rp.height, rp.height + MIN_CONF - 1);
  ethGas.mirrorBtcRedeem = await gasOf(swap.mirrorBtcRedeem(
    swapId, secret, await htlc.strippedTxHex(rpc, redeemTxid), rp.blockHashLE, rp.proof, rp.index));
  ethGas.finalizeRedeem = await gasOf(swap.finalizeRedeem(swapId));
  {
    const st = await swap.getSwap(swapId);
    if (Number(st[7]) !== 4 || Number(st[8]) !== 2) throw new Error("happy path did not reach (E4,B2)");
  }

  // ======== ABORT path (separate swap): BTC refund vsize + mirrorBtcRefund + refund ====
  // C9: at b == B1 the escrow has NO exit, so the CLTV refund must be mirrored first.
  // The order here is therefore mirrorBtcRefund -> refund, the reverse of v2's script.
  {
    const { hashlock: H2 } = newSecret();
    const id2 = ethers.hexlify(ethers.randomBytes(32));
    const tB = (await nowNode()) + 5000, tE = (await nowNode()) + 100000;
    const a2 = htlc.makeKeyPair(), b2 = htlc.makeKeyPair();
    const lt2 = (await rpc.getBlockCount()) + 6;
    const sc2 = htlc.buildHtlcScript({ hash: Buffer.from(H2.slice(2), "hex"),
      redeemerPub: Buffer.from(a2.publicKey), refunderPub: Buffer.from(b2.publicKey), locktime: lt2 });
    const h2 = htlc.htlcFromScript(sc2);
    await (await swap.propose(id2, alice.address, bob.address, amount, vBsats, H2, tE, tB)).wait();
    await (await swap.connect(alice).lockEth(id2, { value: amount })).wait();
    const commit2 = await verifier.ethLockCommitment(id2);
    const fund2 = await htlc.fundHtlcWithOpReturn(rpc, h2.address, btcSwapAmount, commit2);
    await mine(MIN_CONF);
    const o2 = await htlc.findHtlcOutput(rpc, fund2, h2.address);
    const lp2 = await buildMerkleProof(rpc, (await rpc.getTransaction(fund2)).blockhash, fund2);
    await syncHeaders(lp2.height, lp2.height + MIN_CONF - 1);
    await (await swap.mirrorBtcLock(id2, await htlc.strippedTxHex(rpc, fund2),
      "0x" + sc2.toString("hex"), o2.vout, lp2.blockHashLE, lp2.proof, lp2.index)).wait();

    // BTC CLTV refund — bitcoind refuses the tx until the height it names has passed.
    const need = lt2 - (await rpc.getBlockCount()); if (need > 0) await mine(need + 1);
    const refundHex = htlc.buildRefundTx({ prevTxid: fund2, prevVout: o2.vout, prevValueSats: o2.valueSats,
      redeemScript: sc2, toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: b2, locktime: lt2 });
    const refundTxid = await rpc.sendRawTransaction(refundHex); await mine(MIN_CONF);
    btcVb["Refund"] = await vsizeOf(refundTxid);

    // (B1 -> B3) mirrorBtcRefund, then (E2 -> E5) refund on that evidence
    const fp = await buildMerkleProof(rpc, (await rpc.getTransaction(refundTxid)).blockhash, refundTxid);
    await syncHeaders(fp.height, fp.height + MIN_CONF - 1);
    ethGas.mirrorBtcRefund = await gasOf(swap.mirrorBtcRefund(
      id2, await htlc.strippedTxHex(rpc, refundTxid), fp.blockHashLE, fp.proof, fp.index));
    const a0 = await ethers.provider.getBalance(alice.address);
    ethGas.refund = await gasOf(swap.refund(id2));
    const a1 = await ethers.provider.getBalance(alice.address);
    const st2 = await swap.getSwap(id2);
    if (Number(st2[7]) !== 5 || Number(st2[8]) !== 3 || a1 - a0 !== amount)
      throw new Error("abort path did not refund the initiator at (E5,B3)");
  }

  // ======== the other C9 exit: b == B0 at t >= T_E (what v2's refund row measured) ====
  {
    const { hashlock: H3 } = newSecret();
    const id3 = ethers.hexlify(ethers.randomBytes(32));
    const tB = (await nowNode()) + 5000, tE = (await nowNode()) + 100000;
    await (await swap.propose(id3, alice.address, bob.address, amount, vBsats, H3, tE, tB)).wait();
    await (await swap.connect(alice).lockEth(id3, { value: amount })).wait();
    await ethers.provider.send("evm_setNextBlockTimestamp", [tE + 1]);
    await ethers.provider.send("evm_mine", []);
    const a0 = await ethers.provider.getBalance(alice.address);
    ethGas.refundNoBtcLock = await gasOf(swap.refund(id3));
    const a1 = await ethers.provider.getBalance(alice.address);
    const st3 = await swap.getSwap(id3);
    if (Number(st3[7]) !== 5 || a1 - a0 !== amount)
      throw new Error("B0 refund did not return the escrow");
  }

  const opReturnOverhead = btcVb["Lock (+OP_RETURN)"] - btcVb["Lock (no OP_RETURN)"];
  const out = {
    generatedAt: new Date().toISOString(),
    network: { evm: `hardhat localhost (chainId ${net.chainId})`, btc: "bitcoin core regtest" },
    contracts: {
      BTCMirror: await mirror.getAddress(),
      SwapStateMachineV2: await swap.getAddress(),
      EthLockVerifier: await verifier.getAddress(),
    },
    params: { minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW },
    solc: "0.8.24", optimizer: { enabled: true, runs: 200, viaIR: true }, evmVersion: "cancun",
    ethAmountWei: amount.toString(), vBsats,
    ethGasByState: ethGas,
    headersPerMirroredFact: MIN_CONF,
    btcVbytesByState: btcVb,
    opReturnOverheadVbytes: opReturnOverhead,
    notes: {
      submitHeader: `gas for ONE 80-byte header. V4's mirror requires ${MIN_CONF} of them ` +
        "per mirrored Bitcoin fact (canonical + buried), where v2's required one.",
      refund: "measured at (E2,B3), i.e. AFTER mirrorBtcRefund — V4's actual abort path.",
      refundNoBtcLock: "measured at b == B0, t >= T_E: the route v2's refund row used.",
      btcVsize: "real vsize reported by Bitcoin Core for fully signed transactions; the " +
        "two Lock variants share one UTXO and one output set, so the delta is the OP_RETURN alone.",
    },
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(`${OUT_DIR}/per_state_cost.json`, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  console.log(`\nOP_RETURN overhead: +${opReturnOverhead} vB on the BTC lock tx`);
  console.log(`wrote ${OUT_DIR}/per_state_cost.json`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
