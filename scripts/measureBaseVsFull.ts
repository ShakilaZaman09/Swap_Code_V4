/**
 * ABLATION: what does the DEPENDABILITY LAYER cost?
 *
 *   BASE = SwapStateMachineBaseV4  — V4 happy path + atomicity only
 *   FULL = SwapStateMachineV2      — the full V4 protocol
 *
 * The two differ in exactly one thing: BASE drops the reorg holds (E_R, B_R), the
 * dispute (E_D), the reentrancy guard, the deferred-payout fallback, the hashlock
 * registry and the R5 setup-rejection path. Everything that carries ATOMICITY is
 * present in both, INCLUDING C9 evidence-carried settlement — which is why the old
 * V2-era SwapStateMachineBase (timeout-carried refund: `t >= T_E && b != B2`) could
 * not be used here: differencing against it would have charged the dependability
 * layer with the cost of the C9 protocol change as well.
 *
 * Everything below is a real run: a real Hardhat EVM, a real bitcoind regtest node
 * that validates the HTLC witness before the redeem is accepted, and real SPV Merkle
 * proofs verified by the real BTCMirror at minConf = 3. Each variant is additionally
 * CHECKED to settle correctly (responder paid at E4/B2; initiator refunded at E5)
 * before its gas is reported — a gas number from a contract that did not settle is
 * worthless, so a failed check aborts the run instead of writing a file.
 *
 * STATES MEASURED, per variant:
 *   happy   propose -> lockEth -> mirrorBtcLock -> mirrorBtcRedeem -> finalizeRedeem
 *   abort   propose -> lockEth -> mirrorBtcLock -> mirrorBtcRefund -> refund
 *   plus    refundNoBtcLock — refund on the b == B0 / t >= T_E exit, which is the
 *           route v2 measured for its refund row and is kept for comparability.
 *
 * Out: Final_Result_For_Paper/Scalability/base_vs_full.json
 * Run: npx hardhat run scripts/measureBaseVsFull.ts --network localhost
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig } from "../src/config";

// The constants every V4 harness uses.
const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;

const BASE = "SwapStateMachineBaseV4";
const FULL = "SwapStateMachineV2";
const OUT_DIR = "Final_Result_For_Paper/Scalability";

const gasOf = async (p: Promise<any>) => Number((await (await p).wait()).gasUsed);
const rnd = () => ethers.hexlify(ethers.randomBytes(32));

/**
 * Deploy a fresh mirror + swap pair. NOTE the differing constructors:
 *   BTCMirror(minConf)
 *   SwapStateMachineV2(btcMirror, minMargin, reorgWindow)
 *   SwapStateMachineBaseV4(btcMirror, minMargin)      <- no reorgWindow: T_R and T_RB
 *                                                        belong to the dropped holds
 */
async function deployPair(name: string) {
  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  await mirror.waitForDeployment();
  const F = await ethers.getContractFactory(name);
  const swap: any = name === BASE
    ? await F.deploy(await mirror.getAddress(), MIN_MARGIN)
    : await F.deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  await swap.waitForDeployment();

  const gasFor = async (c: any) =>
    Number((await ethers.provider.getTransactionReceipt(c.deploymentTransaction()!.hash))!.gasUsed);
  return { mirror, swap, deployGas: { BTCMirror: await gasFor(mirror), [name]: await gasFor(swap) } };
}

/**
 * A relay cursor. V4's BTCMirror.verifyTx admits a transaction only from a block that
 * is CANONICAL at its height and buried under `minConf` confirmations, where
 * confirmations are measured against the best height the relay has been told about.
 * So proving a tx in block H requires the headers H .. H+minConf-1 to be relayed —
 * v2's mirror took a single header and had no burial rule at all.
 */
function relay(mirror: any, rpc: BtcRpc) {
  let synced = 0;
  return async function syncHeaders(from: number, to: number) {
    for (let h = Math.max(from, synced + 1); h <= to; h++) {
      const hash = await rpc.call<string>("getblockhash", [h], false);
      const header = await rpc.call<string>("getblockheader", [hash, false], false);
      await (await mirror.submitHeader("0x" + header, h)).wait();
    }
    if (to > synced) synced = to;
  };
}

async function runVariant(name: string) {
  const [deployer, alice, bob] = await ethers.getSigners();
  const { mirror, swap, deployGas } = await deployPair(name);
  const rpc = new BtcRpc(btcRpcConfig);
  const syncHeaders = relay(mirror, rpc);
  const mine = async (n: number) => rpc.generateToAddress(n, await rpc.getNewAddress());

  const vE = ethers.parseEther("0.001");
  const amtBtc = 0.001;
  const vBsats = Math.round(amtBtc * 1e8);
  const g: Record<string, number> = {};

  // fresh timelocks per swap: T_B < T_E and T_E - T_B >= minMargin
  const tl = async () => {
    const t = (await ethers.provider.getBlock("latest"))!.timestamp;
    return { TB: t + 5_000, TE: t + 100_000 };
  };

  // ------------------------------------------------------------- happy path --
  const { TB: T_B, TE: T_E } = await tl();
  const secret = rnd(), hashlock = ethers.sha256(secret);
  const aliceBtc = htlc.makeKeyPair(), bobBtc = htlc.makeKeyPair();
  const locktime = (await rpc.getBlockCount()) + 5;
  const script = htlc.buildHtlcScript({
    hash: Buffer.from(hashlock.slice(2), "hex"),
    redeemerPub: Buffer.from(aliceBtc.publicKey),
    refunderPub: Buffer.from(bobBtc.publicKey),
    locktime,
  });
  const h = htlc.htlcFromScript(script);
  const id = rnd();

  g.propose = await gasOf(
    swap.propose(id, alice.address, bob.address, vE, vBsats, hashlock, T_E, T_B));
  g.lockEth = await gasOf(swap.connect(alice).lockEth(id, { value: vE }));

  // BTC lock — real funding tx, buried under minConf, content-checked on-chain
  const fund = await rpc.sendToAddress(h.address, amtBtc);
  await mine(MIN_CONF);
  const lp = await buildMerkleProof(rpc, (await rpc.getTransaction(fund)).blockhash, fund);
  const o = await htlc.findHtlcOutput(rpc, fund, h.address);
  await syncHeaders(lp.height, lp.height + MIN_CONF - 1);
  g.mirrorBtcLock = await gasOf(swap.mirrorBtcLock(
    id, await htlc.strippedTxHex(rpc, fund), "0x" + script.toString("hex"),
    o.vout, lp.blockHashLE, lp.proof, lp.index));

  // BTC redeem — bitcoind itself validates the IF-branch witness before accepting it
  const redeemHex = htlc.buildRedeemTx({
    prevTxid: fund, prevVout: o.vout, prevValueSats: o.valueSats, redeemScript: script,
    secret: Buffer.from(secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(),
    feeSats: 2000, signer: aliceBtc,
  });
  const rtx = await rpc.sendRawTransaction(redeemHex);
  await mine(MIN_CONF);
  const rp = await buildMerkleProof(rpc, (await rpc.getTransaction(rtx)).blockhash, rtx);
  await syncHeaders(rp.height, rp.height + MIN_CONF - 1);
  g.mirrorBtcRedeem = await gasOf(swap.mirrorBtcRedeem(
    id, secret, await htlc.strippedTxHex(rpc, rtx), rp.blockHashLE, rp.proof, rp.index));

  const bob0 = await ethers.provider.getBalance(bob.address);
  g.finalizeRedeem = await gasOf(swap.finalizeRedeem(id));
  const bob1 = await ethers.provider.getBalance(bob.address);
  const st = await swap.getSwap(id);
  const happyOk = Number(st[7]) === 4 && Number(st[8]) === 2 && bob1 - bob0 === vE;

  // ------------------------------------------------------------- abort path --
  // V4's real abort route, and the one thing this figure could not carry over from
  // v2 unchanged. Under C9 the escrow returns to the initiator only on EVIDENCE, and
  // once a Bitcoin HTLC has been mirrored (b == B1) the ONLY evidence that names her
  // is a proven CLTV refund. So `refund` is no longer reachable straight from a
  // timeout: mirrorBtcRefund (B1 -> B3) has to land first. v2's abort path had no
  // such step — `require(t >= T_E && b != B2)` settled on the clock alone.
  //
  //   propose -> lockEth -> [BTC HTLC funded] -> mirrorBtcLock
  //           -> [BTC CLTV refund spent] -> mirrorBtcRefund -> refund
  const { TB: T_B2, TE: T_E2 } = await tl();
  const id2 = rnd(), H2 = ethers.sha256(rnd());
  const a2 = htlc.makeKeyPair(), b2 = htlc.makeKeyPair();
  const lt2 = (await rpc.getBlockCount()) + 3;
  const sc2 = htlc.buildHtlcScript({
    hash: Buffer.from(H2.slice(2), "hex"),
    redeemerPub: Buffer.from(a2.publicKey),
    refunderPub: Buffer.from(b2.publicKey),
    locktime: lt2,
  });
  const h2 = htlc.htlcFromScript(sc2);

  await (await swap.propose(id2, alice.address, bob.address, vE, vBsats, H2, T_E2, T_B2)).wait();
  await (await swap.connect(alice).lockEth(id2, { value: vE })).wait();
  const fund2 = await rpc.sendToAddress(h2.address, amtBtc);
  await mine(MIN_CONF);
  const o2 = await htlc.findHtlcOutput(rpc, fund2, h2.address);
  const lp2 = await buildMerkleProof(rpc, (await rpc.getTransaction(fund2)).blockhash, fund2);
  await syncHeaders(lp2.height, lp2.height + MIN_CONF - 1);
  await (await swap.mirrorBtcLock(
    id2, await htlc.strippedTxHex(rpc, fund2), "0x" + sc2.toString("hex"),
    o2.vout, lp2.blockHashLE, lp2.proof, lp2.index)).wait();   // E2 / B1

  // The CLTV leaf: bitcoind will not even accept the transaction until the height it
  // names has passed, so B3 is a fact the Bitcoin chain produced, not one we asserted.
  const need = lt2 - (await rpc.getBlockCount());
  if (need > 0) await mine(need + 1);
  const refundHex = htlc.buildRefundTx({
    prevTxid: fund2, prevVout: o2.vout, prevValueSats: o2.valueSats, redeemScript: sc2,
    toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: b2, locktime: lt2,
  });
  const ftx = await rpc.sendRawTransaction(refundHex);
  await mine(MIN_CONF);
  const fp = await buildMerkleProof(rpc, (await rpc.getTransaction(ftx)).blockhash, ftx);
  await syncHeaders(fp.height, fp.height + MIN_CONF - 1);
  g.mirrorBtcRefund = await gasOf(swap.mirrorBtcRefund(
    id2, await htlc.strippedTxHex(rpc, ftx), fp.blockHashLE, fp.proof, fp.index));  // B1 -> B3

  const a0 = await ethers.provider.getBalance(alice.address);
  g.refund = await gasOf(swap.connect(deployer).refund(id2));   // permissionless
  const a1 = await ethers.provider.getBalance(alice.address);
  const st2 = await swap.getSwap(id2);
  const refundOk = Number(st2[7]) === 5 && Number(st2[8]) === 3 && a1 - a0 === vE;

  // ---------------------------------------------- refund with no BTC HTLC (B0) --
  // The other C9 exit: b == B0 at t >= T_E, sound because with no Bitcoin HTLC in
  // existence the initiator cannot have taken anything. This is the DIRECT analogue
  // of v2's measured refund row (v2 never mirrored a BTC lock on its refund swap),
  // so it is kept as a comparable, separately-keyed number. It is not V4's abort path.
  const { TB: T_B3, TE: T_E3 } = await tl();
  const id3 = rnd(), H3 = ethers.sha256(rnd());
  await (await swap.propose(id3, alice.address, bob.address, vE, vBsats, H3, T_E3, T_B3)).wait();
  await (await swap.connect(alice).lockEth(id3, { value: vE })).wait();
  await ethers.provider.send("evm_setNextBlockTimestamp", [T_E3 + 1]);
  await ethers.provider.send("evm_mine", []);
  const c0 = await ethers.provider.getBalance(alice.address);
  g.refundNoBtcLock = await gasOf(swap.connect(deployer).refund(id3));
  const c1 = await ethers.provider.getBalance(alice.address);
  const st3 = await swap.getSwap(id3);
  const refundB0Ok = Number(st3[7]) === 5 && Number(st3[8]) === 0 && c1 - c0 === vE;

  return { g, happyOk, refundOk, refundB0Ok, deployGas };
}

async function main() {
  const net = await ethers.provider.getNetwork();
  console.log(`chainId=${net.chainId}  btc=${btcRpcConfig.url}/${btcRpcConfig.wallet}`);

  console.log(`\nrunning BASE (${BASE}: happy + atomicity, incl. C9) ...`);
  const base = await runVariant(BASE);
  console.log(`running FULL (${FULL}: + dependability layer) ...`);
  const full = await runVariant(FULL);

  const line = (n: string, v: any) =>
    console.log(`${n} correctness: happy=${v.happyOk ? "PASS" : "FAIL"}  ` +
      `abort(B3)=${v.refundOk ? "PASS" : "FAIL"}  refund(B0)=${v.refundB0Ok ? "PASS" : "FAIL"}`);
  console.log();
  line("BASE", base);
  line("FULL", full);
  // A gas number from a contract that did not settle is worthless: refuse to write.
  for (const [n, v] of [["BASE", base], ["FULL", full]] as const) {
    if (!v.happyOk) throw new Error(`${n}: happy path did NOT settle to the responder — refusing to write results`);
    if (!v.refundOk) throw new Error(`${n}: abort path did NOT refund the initiator at (E5,B3) — refusing to write results`);
    if (!v.refundB0Ok) throw new Error(`${n}: B0 refund did NOT return the escrow — refusing to write results`);
  }

  // propose is FIRST: v2's panel (a) omitted it, which hid the largest single call.
  // mirrorBtcRefund sits immediately before refund because under C9 that is the order
  // V4's abort path actually executes in.
  const order = ["propose", "lockEth", "mirrorBtcLock", "mirrorBtcRedeem",
                 "finalizeRedeem", "mirrorBtcRefund", "refund", "refundNoBtcLock"];
  const pad = (s: any, n: number) => String(s).padStart(n);
  console.log("\n" + "state".padEnd(18) + pad("base", 9) + pad("full", 9) + pad("+dep", 8) + pad("+dep%", 8));
  console.log("-".repeat(51));
  const delta: Record<string, number> = {};
  for (const k of order) {
    const d = full.g[k] - base.g[k];
    delta[k] = d;
    console.log(k.padEnd(18) + pad(base.g[k], 9) + pad(full.g[k], 9) +
      pad(d >= 0 ? "+" + d : d, 8) + pad(((d / base.g[k]) * 100).toFixed(0) + "%", 8));
  }
  const happy = ["lockEth", "mirrorBtcLock", "mirrorBtcRedeem", "finalizeRedeem"];
  const bSum = happy.reduce((x, k) => x + base.g[k], 0);
  const fSum = happy.reduce((x, k) => x + full.g[k], 0);
  const bAll = bSum + base.g.propose, fAll = fSum + full.g.propose;
  console.log("-".repeat(51));
  console.log("HAPPY (excl propose)".padEnd(18) + pad(bSum, 9) + pad(fSum, 9) +
    pad("+" + (fSum - bSum), 8) + pad((((fSum - bSum) / bSum) * 100).toFixed(0) + "%", 8));
  console.log("HAPPY (incl propose)".padEnd(18) + pad(bAll, 9) + pad(fAll, 9) +
    pad("+" + (fAll - bAll), 8) + pad((((fAll - bAll) / bAll) * 100).toFixed(0) + "%", 8));

  const out = {
    generatedAt: new Date().toISOString(),
    network: `chainId ${net.chainId}`,
    baseContract: BASE,
    fullContract: FULL,
    params: { minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW },
    solc: "0.8.24",
    optimizer: { enabled: true, runs: 200, viaIR: true },
    evmVersion: "cancun",
    correctness: {
      base: { happy: base.happyOk, abortB3: base.refundOk, refundB0: base.refundB0Ok },
      full: { happy: full.happyOk, abortB3: full.refundOk, refundB0: full.refundB0Ok },
    },
    stateNotes: {
      refund: "abort path: measured at (E2,B3), i.e. AFTER mirrorBtcRefund. Under C9 " +
              "this is V4's only refund route once a BTC HTLC has been mirrored.",
      refundNoBtcLock: "the other C9 exit: b == B0 at t >= T_E, no BTC HTLC ever " +
              "mirrored. Direct analogue of the refund row v2 measured.",
      mirrorBtcRefund: "B1 -> B3. V4-only prerequisite of the abort path; v2's refund " +
              "was timeout-carried and needed no such evidence.",
    },
    order,
    base: base.g,
    full: full.g,
    delta,
    happyTotal: { base: bSum, full: fSum, delta: fSum - bSum },
    happyTotalInclPropose: { base: bAll, full: fAll, delta: fAll - bAll },
    deploy: { ...base.deployGas, ...full.deployGas },
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(`${OUT_DIR}/base_vs_full.json`, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${OUT_DIR}/base_vs_full.json`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
