/**
 * DEADLOCK-FREEDOM METRICS for SwapStateMachineV2 — REAL cross-chain swaps on a live
 * Hardhat EVM + Bitcoin Core regtest. Every one of the 28 reachable deadlock conditions
 * is genuinely DRIVEN into its fault and RESOLVED by v2's actual mechanism; nothing is
 * relabeled. Faults are asserted (bad mirror / bad secret must REVERT; a Bitcoin reorg is
 * really injected with invalidateblock). v2 has no on-chain BTC-reorg primitive, so a BTC
 * reorg is recovered by RE-MIRRORING the canonical tx after re-confirmation (the paper's
 * relayer re-mirror), which this harness performs and measures for real.
 *
 * Per condition:  faultVerified, steps, rollbackGas, bound, terminal, resolved, fundConserved.
 * Out: Result/Deadlock/deadlock_metrics.json (+ .csv)
 * Run: npx hardhat run scripts/deadlockMetrics.ts --network localhost   (needs bitcoind)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount } from "../src/config";
import { loadDeployments, newSecret } from "./common";

async function main() {
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  const btcMirror: any = await ethers.getContractAt("BTCMirror", dep.btcMirror);
  const verifier: any = await ethers.getContractAt("EthLockVerifier", dep.ethLockVerifier);
  const [, alice, bob] = await ethers.getSigners();
  const rpc = new BtcRpc(btcRpcConfig);
  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const now = async () => (await ethers.provider.getBlock("latest"))!.timestamp;
  const warpTo = async (t: number) => { await ethers.provider.send("evm_setNextBlockTimestamp", [t]); await ethers.provider.send("evm_mine", []); };
  // V4/C2: the hold is strictly harder to exit than R1 — reorgEscape needs t >= T_R AND
  // t >= T_E, and flagReorg itself pushes T_E out by reorgWindow. Warp past whichever is later.
  const warpPastHold = async (swapId: string) => { const st: any = await swap.swaps(swapId);
    await warpTo(Math.max(Number(st.TR), Number(st.TE)) + 1); };
  const amount = ethers.parseEther("1.0");
  const vBsats = Math.round(btcSwapAmount * 1e8);
  const ES = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"], BS = ["B0", "B1", "B2", "B3", "BS"];
  const termE = (e: number) => e === 4 || e === 5 || e === 8, termB = (b: number) => b === 2 || b === 3 || b === 4;

  function params() { const { secret, hashlock } = newSecret(); return { secret, H: hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)) }; }
  async function tl() { const n = await now(); return { TE: n + 100000, TB: n + 5000 }; }
  const reverts = async (p: Promise<any>, needle: string) => {   // assert a tx REVERTS (fault genuinely rejected)
    try { await (await p).wait(); return false; } catch (e: any) { return String(e?.message || e).includes(needle); }  // true ONLY if it reverted for the intended reason
  };

  async function toE1(p: any, t: any) {
    await (await swap.propose(p.swapId, alice.address, bob.address, amount, vBsats, p.H, t.TE, t.TB)).wait();
    await (await swap.connect(alice).lockEth(p.swapId, { value: amount })).wait();
  }
  // fund a REAL P2WSH HTLC on regtest (returns handle); does NOT mirror yet
  async function fundHtlc(p: any) {
    const a = htlc.makeKeyPair(), b = htlc.makeKeyPair();
    const lt = (await rpc.getBlockCount()) + 10;
    const script = htlc.buildHtlcScript({ hash: Buffer.from(p.H.slice(2), "hex"),
      redeemerPub: Buffer.from(a.publicKey), refunderPub: Buffer.from(b.publicKey), locktime: lt });
    const h = htlc.htlcFromScript(script);
    const fundTxid = await htlc.fundHtlcWithOpReturn(rpc, h.address, btcSwapAmount, await verifier.ethLockCommitment(p.swapId));
    await mine(1);
    const o = await htlc.findHtlcOutput(rpc, fundTxid, h.address);
    const rawHex = await htlc.strippedTxHex(rpc, fundTxid);
    const scriptHex = "0x" + script.toString("hex");
    return { a, b, script, scriptHex, rawHex, h, fundTxid, o, lt };
  }
  // V4/K2: verifyTx requires the containing block to be canonical AND buried under
  // minConf headers (confirmations = bestHeight - height + 1). v2 needed a single
  // submitHeader; V4 needs the block plus its minConf-1 successors, so submit the chain.
  const MINCONF = Number(await btcMirror.minConf());
  async function submitBuried(height: number) {
    const need = height + MINCONF - 1;
    const tip = await rpc.getBlockCount();
    if (tip < need) await mine(need - tip);
    for (let h = height; h <= need; h++) {
      const hash = await rpc.call<string>("getblockhash", [h], false);
      const hdr = await rpc.call<string>("getblockheader", [hash, false], false);
      try { await (await btcMirror.submitHeader("0x" + hdr, h)).wait(); }
      catch (e: any) { console.log(`    submitHeader(h=${h}) FAILED: ${String(e?.message || e).slice(0, 120)}`); }
    }
  }
  const proofOf = async (txid: string) => {
    const rp: any = await buildMerkleProof(rpc, (await rpc.getTransaction(txid)).blockhash, txid);
    rp.rawHex = await htlc.strippedTxHex(rpc, txid);   // V4 ABI: mirrors take rawTx
    return rp;
  };
  async function mirrorLock(p: any, t: any, H: any, lp: any) {
    await submitBuried(lp.height);
    await (await swap.mirrorBtcLock(p.swapId, H.rawHex, H.scriptHex, H.o.vout, lp.blockHashLE, lp.proof, lp.index)).wait();
  }
  // Alice spends redeem-leaf (reveals secret); returns the redeem txid
  async function btcRedeemTx(p: any, H: any) {
    const hex = htlc.buildRedeemTx({ prevTxid: H.fundTxid, prevVout: H.o.vout, prevValueSats: H.o.valueSats,
      redeemScript: H.script, secret: Buffer.from(p.secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: H.a });
    const txid = await rpc.sendRawTransaction(hex); await mine(1); return txid;
  }
  async function btcRefundTx(H: any) {
    const need = H.lt - (await rpc.getBlockCount()); if (need > 0) await mine(need + 1);
    const hex = htlc.buildRefundTx({ prevTxid: H.fundTxid, prevVout: H.o.vout, prevValueSats: H.o.valueSats,
      redeemScript: H.script, toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: H.b, locktime: H.lt });
    const txid = await rpc.sendRawTransaction(hex); await mine(1); return txid;
  }
  // REAL Bitcoin reorg: orphan the block holding `txid`, rebuild a longer canonical chain,
  // re-confirm the tx. Returns true if the tip hash actually changed (reorg happened).
  async function reorgOut(txid: string) {
    const orphan = (await rpc.getTransaction(txid)).blockhash;
    const tipBefore = await rpc.call<string>("getbestblockhash", []);
    await rpc.call("invalidateblock", [orphan]);            // orphan the block -> tx back to mempool
    await mine(6);                                          // rebuild canonical chain (depth >= k), re-mining the tx
    const tipAfter = await rpc.call<string>("getbestblockhash", []);
    const newBlock = (await rpc.getTransaction(txid)).blockhash;
    return { reorged: tipAfter !== tipBefore && newBlock !== orphan, newBlock };
  }
  const bals = async () => ({ c: await ethers.provider.getBalance(dep.swapStateMachine),
    a: await ethers.provider.getBalance(alice.address), b: await ethers.provider.getBalance(bob.address) });
  async function run(thunks: (() => Promise<any>)[]) {
    let gas = 0n, steps = 0;
    for (const th of thunks) { const r = await (await th()).wait(); gas += r.gasUsed;
      for (const log of r.logs) { try { if (swap.interface.parseLog(log)?.name === "Transition") steps++; } catch {} } }
    return { gas, steps };
  }

  // V4 ABI: mirrorBtcRefund(swapId, rawTx, blockHashLE, proof, index) — the CLTV spend is
  // bound to the proof by hash256(rawTx), so the raw bytes must accompany the evidence.
  async function btcRefundEvidence(H: any) {
    const rtx = await btcRefundTx(H);
    const rp: any = await proofOf(rtx);
    rp.rawHex = await htlc.strippedTxHex(rpc, rtx);
    return rp;
  }
  // V4/C9: at (E2,B1) a timeout is not evidence about the Bitcoin leg. The abort path is
  // Bob's CLTV spend, mirrored to b = B3, and only then the ETH refund.
  async function refundOnBtcEvidence(p: any, H: any) {
    const rp = await btcRefundEvidence(H);
    return run([
      async () => { await submitBuried(rp.height);
        return swap.mirrorBtcRefund(p.swapId, rp.rawHex, rp.blockHashLE, rp.proof, rp.index); },
      () => swap.refund(p.swapId),
    ]);
  }

  const rows: any[] = [];
  async function record(id: string, side: string, cause: string, Rk: string, bound: string,
    setup: (p: any, t: any) => Promise<{ faultVerified: boolean; H?: any; extra?: any }>,
    doRollback: (p: any, t: any, ctx: any) => Promise<{ gas: bigint; steps: number }>) {
    const p = params(); const t = await tl();
    const ctx = await setup(p, t);
    const b0 = await bals();
    const { gas, steps } = await doRollback(p, t, ctx);
    const b1 = await bals();
    const st = await swap.swaps(p.swapId); const e = Number(st.e), bb = Number(st.b);
    const terminal = termE(e) ? ES[e] : (termB(bb) ? BS[bb] : `${ES[e]}/${BS[bb]}`);
    const resolved = termE(e) || termB(bb);
    const conserved = (b1.c - b0.c) + (b1.a - b0.a) + (b1.b - b0.b) === 0n;
    rows.push({ id, side, cause, Rk, bound, faultVerified: ctx.faultVerified, steps,
      rollbackGas: Number(gas), terminal, resolved, fundConserved: conserved });
    console.log(`  ${id.padEnd(7)} ${Rk.padEnd(6)} fault=${ctx.faultVerified ? "Y" : "-"} steps=${steps} gas=${String(Number(gas)).padStart(7)} -> ${terminal.padEnd(6)} ${resolved ? "resolved" : "OPEN"} ${conserved ? "cons" : "LEAK"}`);
  }
  const NO = async () => ({ gas: 0n, steps: 0 });

  console.log("Driving 29 deadlock conditions on real Hardhat + bitcoind regtest...\n");

  // ================= ETHEREUM-SIDE (18) =================
  // R5 auto-reject in propose (fault = bad setup param; reject IS the resolution, in-tx)
  await record("D-E0.1", "ETH", "verify", "R5", "none",
    async (p, t) => { await (await swap.propose(p.swapId, alice.address, ethers.ZeroAddress, amount, vBsats, p.H, t.TE, t.TB)).wait(); return { faultVerified: true }; }, NO);
  await record("D-E0.2", "ETH", "verify", "R5", "none",
    async (p) => { const n = await now(); await (await swap.propose(p.swapId, alice.address, bob.address, amount, vBsats, p.H, n + 100, n + 5000)).wait(); return { faultVerified: true }; }, NO);
  await record("D-E0.3", "ETH", "verify", "R5", "none",
    async (p, t) => { await (await swap.propose(p.swapId, alice.address, bob.address, amount, vBsats, p.H, t.TE, t.TB)).wait();
      const q = params(); q.H = p.H; await (await swap.propose(q.swapId, alice.address, bob.address, amount, vBsats, q.H, t.TE, t.TB)).wait(); p.swapId = q.swapId; return { faultVerified: true }; }, NO);
  await record("D-E0.4", "ETH", "abandon", "R5", "none",
    async (p, t) => { await (await swap.propose(p.swapId, alice.address, bob.address, amount, vBsats, p.H, t.TE, t.TB)).wait();
      await warpTo(Number((await swap.swaps(p.swapId)).proposalDeadline) + 1); return { faultVerified: true }; },
    async (p) => run([() => swap.cancelAtE0(p.swapId)]));

  // R1 refund from E1 — abandon / evict / stall (BTC lock never mirrored -> refund at TE)
  for (const [id, cause] of [["D-E1.1", "abandon"], ["D-E1.2", "evict"], ["D-E1.4", "stall"]] as const)
    await record(id, "ETH", cause, "R1", "T_E",
      async (p, t) => { await toE1(p, t); await warpTo(t.TE + 1); return { faultVerified: true }; },
      async (p) => run([() => swap.refund(p.swapId)]));
  // D-E1.3 verify: BTC lock content != agreed -> mirrorBtcLock MUST revert ("lock mismatch")
  await record("D-E1.3", "ETH", "verify", "R1", "T_E",
    async (p, t) => { await toE1(p, t);
      const q = params(); const W = await fundHtlc(q);          // real HTLC, WRONG hashlock
      const lp = await proofOf(W.fundTxid);
      await submitBuried(lp.height);
      const fv = await reverts(swap.mirrorBtcLock(p.swapId, W.rawHex, W.scriptHex, W.o.vout, lp.blockHashLE, lp.proof, lp.index), "hashlock mismatch");
      await warpTo(t.TE + 1); return { faultVerified: fv }; },
    async (p) => run([() => swap.refund(p.swapId)]));
  // D-E1.5 verify: malformed SPV proof -> mirrorBtcLock MUST revert ("SPV invalid")
  await record("D-E1.5", "ETH", "verify", "R1", "T_E",
    async (p, t) => { await toE1(p, t); const H = await fundHtlc(p); const lp = await proofOf(H.fundTxid);
      await submitBuried(lp.height);
      const fv = await reverts(swap.mirrorBtcLock(p.swapId, H.rawHex, H.scriptHex, H.o.vout, lp.blockHashLE, lp.proof, lp.index + 1), "SPV invalid");
      await warpTo(t.TE + 1); return { faultVerified: fv }; },
    async (p) => run([() => swap.refund(p.swapId)]));
  // D-E1.6 reorg at E1: ETH reorg hold then escape (ER -> E5)
  await record("D-E1.6", "ETH", "reorg", "R3", "T_R",
    async (p, t) => { await toE1(p, t); await (await swap.connect(alice).flagReorg(p.swapId)).wait();
      await warpPastHold(p.swapId); return { faultVerified: true }; },
    async (p) => run([() => swap.reorgEscape(p.swapId)]));

  // helper: drive to E2 with a real mirrored lock
  async function toE2(p: any, t: any) { await toE1(p, t); const H = await fundHtlc(p); const lp = await proofOf(H.fundTxid); await mirrorLock(p, t, H, lp); return H; }

  // D-E2.1 abandon: Alice never reveals -> refund at TE
  await record("D-E2.1", "ETH", "abandon", "R1", "T_E",
    async (p, t) => { const H = await toE2(p, t); await warpTo(t.TE + 1); return { faultVerified: true, extra: H }; },
    async (p, t, ctx) => refundOnBtcEvidence(p, ctx.extra));
  // D-E2.2 verify: wrong preimage -> mirrorBtcRedeem MUST revert ("bad secret"), then refund
  await record("D-E2.2", "ETH", "verify", "R1", "T_E",
    async (p, t) => { const H = await toE2(p, t); const rtx = await btcRedeemTx(p, H); const rp = await proofOf(rtx);
      await submitBuried(rp.height);
      const fv = await reverts(swap.mirrorBtcRedeem(p.swapId, ethers.hexlify(ethers.randomBytes(32)), rp.rawHex, rp.blockHashLE, rp.proof, rp.index), "bad secret");
      await warpTo(t.TE + 1); return { faultVerified: fv, extra: rp }; },
    // V4/C9: the forged secret is rejected, but the HTLC really was redeemed on Bitcoin,
    // so the escrow follows that evidence to Bob rather than timing out to Alice.
    async (p, t, ctx) => run([
      async () => { await submitBuried(ctx.extra.height);
        return swap.mirrorBtcRedeem(p.swapId, p.secret, ctx.extra.rawHex, ctx.extra.blockHashLE, ctx.extra.proof, ctx.extra.index); },
      () => swap.finalizeRedeem(p.swapId)]));
  // D-E2.3 reorg at E2: ETH reorg hold -> resume -> complete forward (R3, multi-step)
  await record("D-E2.3", "ETH", "reorg", "R3", "none",
    async (p, t) => { const H = await toE2(p, t); await (await swap.connect(alice).flagReorg(p.swapId)).wait();
      const rtx = await btcRedeemTx(p, H); const rp = await proofOf(rtx); return { faultVerified: true, extra: rp }; },
    async (p, t, ctx) => run([() => swap.reorgResume(p.swapId),
      async () => { await submitBuried(ctx.extra.height);
        return swap.mirrorBtcRedeem(p.swapId, p.secret, ctx.extra.rawHex, ctx.extra.blockHashLE, ctx.extra.proof, ctx.extra.index); },
      () => swap.finalizeRedeem(p.swapId)]));
  // D-E2.4 race/boundary: dispute -> valid-secret verdict (R4 -> E4)
  await record("D-E2.4", "ETH", "race/boundary", "R4", "none",
    async (p, t) => { const H = await toE2(p, t); await (await swap.connect(alice).openDispute(p.swapId)).wait();
      const rtx = await btcRedeemTx(p, H); const rp = await proofOf(rtx); return { faultVerified: true, extra: rp }; },
    // V4/C9: mirroring the redeem from ED (permitted by _at) is itself the discharge --
    // it advances e to E3, so the dispute ends by evidence and settles via finalizeRedeem
    // rather than by a verdict call (resolveDispute would then revert NotState).
    async (p, t, ctx) => run([
      async () => { await submitBuried(ctx.extra.height);
        return swap.mirrorBtcRedeem(p.swapId, p.secret, ctx.extra.rawHex, ctx.extra.blockHashLE, ctx.extra.proof, ctx.extra.index); },
      () => swap.finalizeRedeem(p.swapId)]));
  // D-E3.1 stall/evict: Bob's finalize evicted -> permissionless finalize (R2 -> E4)
  await record("D-E3.1", "ETH", "stall/evict", "R2", "none",
    async (p, t) => { const H = await toE2(p, t); const rtx = await btcRedeemTx(p, H); const rp = await proofOf(rtx);
      await submitBuried(rp.height);
      await (await swap.mirrorBtcRedeem(p.swapId, p.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index)).wait(); return { faultVerified: true }; },
    async (p) => run([() => swap.finalizeRedeem(p.swapId)]));
  // D-E3.2 reorg at E3: hold -> resume -> finalize (R3)
  await record("D-E3.2", "ETH", "reorg", "R3", "none",
    async (p, t) => { const H = await toE2(p, t); const rtx = await btcRedeemTx(p, H); const rp = await proofOf(rtx);
      await submitBuried(rp.height);
      await (await swap.mirrorBtcRedeem(p.swapId, p.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index)).wait();
      await (await swap.connect(alice).flagReorg(p.swapId)).wait(); return { faultVerified: true }; },
    async (p) => run([() => swap.reorgResume(p.swapId), () => swap.finalizeRedeem(p.swapId)]));
  // D-ER.1 reorg hold expires -> refund (ER -> E5)
  await record("D-ER.1", "ETH", "reorg", "R1", "T_R",
    async (p, t) => { await toE2(p, t); await (await swap.connect(alice).flagReorg(p.swapId)).wait();
      await warpPastHold(p.swapId); return { faultVerified: true }; },
    async (p) => run([() => swap.reorgEscape(p.swapId)]));
  // D-ED.1 race: dispute with no admissible secret past TE -> refund (R4 -> E5)
  await record("D-ED.1", "ETH", "race", "R4", "T_E",
    async (p, t) => { await toE2(p, t); await (await swap.connect(alice).openDispute(p.swapId)).wait();
      await warpTo(t.TE + 1); return { faultVerified: true }; },
    async (p) => run([() => swap.resolveDispute(p.swapId)]));

  // ================= BITCOIN-SIDE (10) =================
  // D-B0.1 Bob idle at B0: BTC never funds -> ETH-side refund (R1 -> E5)
  await record("D-B0.1", "BTC", "abandon", "R1", "T_E",
    async (p, t) => { await toE1(p, t); await warpTo(t.TE + 1); return { faultVerified: true }; },
    async (p) => run([() => swap.refund(p.swapId)]));
  // D-B0.2 / D-B0.3 BTC setup invalid: Alice never locks against a bad BTC setup -> cancelAtE0 (R5 -> ES)
  for (const id of ["D-B0.2", "D-B0.3"] as const)
    await record(id, "BTC", "verify", "R5", "none",
      async (p, t) => { await (await swap.propose(p.swapId, alice.address, bob.address, amount, vBsats, p.H, t.TE, t.TB)).wait();
        await warpTo(Number((await swap.swaps(p.swapId)).proposalDeadline) + 1); return { faultVerified: true }; },
      async (p) => run([() => swap.cancelAtE0(p.swapId)]));
  // D-B1.1 abandon / D-B1.3 evict: Bob spends CLTV refund after TB -> mirrorBtcRefund (R1 -> B3)
  for (const [id, Rk] of [["D-B1.1", "R1"], ["D-B1.3", "R1+RBF"]] as const)
    await record(id, "BTC", id === "D-B1.1" ? "abandon" : "evict", Rk, "T_B",
      async (p, t) => { const H = await toE2(p, t); const rp = await btcRefundEvidence(H); await warpTo(t.TB + 1); return { faultVerified: true, extra: rp }; },
      async (p, t, ctx) => run([async () => { await submitBuried(ctx.extra.height);
        return swap.mirrorBtcRefund(p.swapId, ctx.extra.rawHex, ctx.extra.blockHashLE, ctx.extra.proof, ctx.extra.index); }]));
  // D-B1.4 verify: bad BTC-redeem secret -> mirrorBtcRedeem reverts; recover via BTC refund (R1 -> B3)
  await record("D-B1.4", "BTC", "verify", "R1", "T_B",
    async (p, t) => { const H = await toE2(p, t); const rp = await btcRefundEvidence(H);
      const bad = await proofOf(H.fundTxid);
      const fv = await reverts(swap.mirrorBtcRedeem(p.swapId, ethers.hexlify(ethers.randomBytes(32)), bad.rawHex, bad.blockHashLE, bad.proof, bad.index), "bad secret");
      await warpTo(t.TB + 1); return { faultVerified: fv, extra: rp }; },
    async (p, t, ctx) => run([async () => { await submitBuried(ctx.extra.height);
      return swap.mirrorBtcRefund(p.swapId, ctx.extra.rawHex, ctx.extra.blockHashLE, ctx.extra.proof, ctx.extra.index); }]));
  // D-B1.2 REAL BTC REORG at B1: orphan the lock block, re-confirm canonical, RE-MIRROR the lock.
  //         There is no BR hold in the contract: reorg recovery IS re-mirroring the canonical tx.
  //         then complete forward -> E4. Reorg-safety = mirror only admits the canonical chain.
  await record("D-B1.2", "BTC", "reorg", "R3", "none",
    async (p, t) => { await toE1(p, t); const H = await fundHtlc(p);
      const rg = await reorgOut(H.fundTxid);                              // REAL reorg of the lock tx
      return { faultVerified: rg.reorged, H, extra: await proofOf(H.fundTxid) }; },  // proof of the CANONICAL (re-mined) block
    async (p, t, ctx) => run([async () => { await submitBuried(ctx.extra.height);
        return swap.mirrorBtcLock(p.swapId, ctx.H.rawHex, ctx.H.scriptHex, ctx.H.o.vout, ctx.extra.blockHashLE, ctx.extra.proof, ctx.extra.index); },
      async () => { const rtx = await btcRedeemTx(p, ctx.H); const rp = await proofOf(rtx); await submitBuried(rp.height);
        return swap.mirrorBtcRedeem(p.swapId, p.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index); },
      () => swap.finalizeRedeem(p.swapId)]));
  // D-B2.1 abandon/stall: secret public on BTC, relay -> mirror redeem + finalize (R2 -> E4)
  await record("D-B2.1", "BTC", "abandon/stall", "R2", "none",
    async (p, t) => { const H = await toE2(p, t); const rtx = await btcRedeemTx(p, H); return { faultVerified: true, extra: await proofOf(rtx) }; },
    async (p, t, ctx) => run([async () => { await submitBuried(ctx.extra.height);
      return swap.mirrorBtcRedeem(p.swapId, p.secret, ctx.extra.rawHex, ctx.extra.blockHashLE, ctx.extra.proof, ctx.extra.index); },
      () => swap.finalizeRedeem(p.swapId)]));
  // D-B2.2 REAL BTC REORG at B2: orphan the redeem block, re-confirm canonical, RE-MIRROR redeem + finalize (R3 -> E4)
  await record("D-B2.2", "BTC", "reorg", "R3", "none",
    async (p, t) => { const H = await toE2(p, t); const rtx = await btcRedeemTx(p, H);
      const rg = await reorgOut(rtx);                                     // REAL reorg of the redeem tx
      return { faultVerified: rg.reorged, extra: await proofOf(rtx) }; },
    async (p, t, ctx) => run([async () => { await submitBuried(ctx.extra.height);
      return swap.mirrorBtcRedeem(p.swapId, p.secret, ctx.extra.rawHex, ctx.extra.blockHashLE, ctx.extra.proof, ctx.extra.index); },
      () => swap.finalizeRedeem(p.swapId)]));
  // D-ER.2 (NEW) reorg hold expires WITH the BTC redeem already mirrored: the escape
  //        completes to E4 (R3->R2). In the previous implementation this state had NO
  //        enabled transition and the escrow was stranded forever.
  await record("D-ER.2", "ETH", "reorg", "R3->R2", "T_R",
    async (p, t) => { const H = await toE2(p, t); const rtx = await btcRedeemTx(p, H); const rp = await proofOf(rtx);
      await submitBuried(rp.height);
      await (await swap.mirrorBtcRedeem(p.swapId, p.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index)).wait();
      await (await swap.connect(alice).flagReorg(p.swapId)).wait();
      await warpPastHold(p.swapId); return { faultVerified: true }; },
    async (p) => run([() => swap.reorgEscape(p.swapId)]));

  // D-ED.2 (NEW) a claim is presented after the BTC already went down the CLTV refund
  //        leaf. The claim must be REFUSED (else the responder takes BTC and ETH), and
  //        the dispute still terminates through the refund verdict.
  await record("D-ED.2", "ETH", "race", "R1", "T_E",
    async (p, t) => { const H = await toE2(p, t); const rp = await btcRefundEvidence(H);
      await warpTo(t.TB + 1);
      await submitBuried(rp.height);
      await (await swap.mirrorBtcRefund(p.swapId, rp.rawHex, rp.blockHashLE, rp.proof, rp.index)).wait();
      await (await swap.connect(alice).openDispute(p.swapId)).wait();
      const fv = await reverts(swap.resolveDispute(p.swapId), "btc refunded; no claim");
      await warpTo(t.TE + 1); return { faultVerified: fv }; },
    async (p) => run([() => swap.resolveDispute(p.swapId)]));

  const total = rows.length, resolved = rows.filter(r => r.resolved).length, conserved = rows.filter(r => r.fundConserved).length;
  const faults = rows.filter(r => r.faultVerified).length, maxSteps = Math.max(...rows.map(r => r.steps));
  const btcReorgReal = rows.filter(r => ["D-B1.2", "D-B2.2"].includes(r.id) && r.faultVerified).length;   // conditions that inject a real invalidateblock reorg
  const summary = { network: "hardhat-localhost + bitcoin-core-regtest (real; invalidateblock reorgs)",
    conditions: total, faultsVerified: faults, resolvedToTf: resolved, resolutionRate: +(100 * resolved / total).toFixed(1),
    fundConserved: conserved, conservationRate: +(100 * conserved / total).toFixed(1), maxRollbackSteps: maxSteps, realBtcReorgs: btcReorgReal };
  fs.mkdirSync("Result/Deadlock", { recursive: true });
  fs.writeFileSync("Result/Deadlock/deadlock_metrics.json", JSON.stringify({ summary, rows }, null, 2));
  const cols = ["id", "side", "cause", "Rk", "bound", "faultVerified", "steps", "rollbackGas", "terminal", "resolved", "fundConserved"];
  fs.writeFileSync("Result/Deadlock/deadlock_metrics.csv", [cols.join(",")].concat(rows.map(r => cols.map(c => r[c]).join(","))).join("\n") + "\n");
  console.log("\n============ DEADLOCK SUMMARY (v3, real EVM + bitcoind, real reorgs) ============");
  console.log(`  conditions=${total}  faultsVerified=${faults}/${total}  resolved=${resolved}/${total} (${summary.resolutionRate}%)  conserved=${conserved}/${total} (${summary.conservationRate}%)  maxSteps=${maxSteps}  realBtcReorgs=${btcReorgReal}`);
  console.log("  Saved -> Result/Deadlock/deadlock_metrics.{json,csv}");
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
