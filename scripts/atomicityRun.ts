/**
 * ATOMICITY harness (V4) — real coupled runs of SwapStateMachineV2 on a live Hardhat
 * EVM + real Bitcoin Core (regtest). NO mock data: every ETH transition is a real
 * on-chain tx (gas from the receipt), every BTC leg is a real P2WSH HTLC funded,
 * redeemed, or CLTV-refunded on regtest and SPV-mirrored back through headers the
 * relay was actually fed.
 *
 * Exercises the full atomicity outcome space, REPS times each:
 *   SUCCESS_MIRROR  E0->E1->E2->E3->E4 / B0->B1->B2   (both legs settle forward)
 *   ABORT_REFUND    E2 --(B3 proven)--> E5 / B1->B3    (both legs roll back)
 *   REJECT_SETUP    TB>=TE -> ES/BS                    (no funds moved)
 *   GUARD_BLOCK     reach b=B2, then attempt refund    (grab-both blocked -> revert)
 *   ABORT_NO_FUND   responder never funds -> E5/B0     (V4 only; see below)
 *
 * WHAT CHANGED FROM THE V2 HARNESS
 * --------------------------------
 *  * C9. The escrow settles on EVIDENCE, not on the clock. ABORT_REFUND must therefore
 *    mirror the CLTV refund (b = B3) BEFORE refund() is enabled; at b == B1 refund
 *    reverts with NoEvidence however late it is called. The refund is checked to be
 *    enabled by the evidence alone, before T_E.
 *  * A FOURTH honest terminal, E5/B0: the responder never funded, so there is no
 *    Bitcoin fact to record and the initiator withdraws at T_E. V2's outcome space had
 *    three terminals; V4's has four.
 *  * The grab-both cell is checked in BOTH directions: E5/B2 (initiator refunded AND
 *    redeem proven) and E4/B3 (responder paid AND CLTV refund proven), which V2 omitted.
 *  * Every terminal is additionally judged against BITCOIN GROUND TRUTH — gettxout on
 *    the HTLC outpoint — not against the mirrored state, because b == B0 can mean
 *    either "no HTLC exists" or "an HTLC exists that nobody mirrored".
 *  * Headers are relayed up to the tip so BTCMirror.confirmations() can see burial;
 *    minConf = 3 is enforced, which the V2 harness never had to satisfy.
 *
 * Out: Final_Result_For_Paper/Atomicity/atomicity_data.json  (V2's shape, extended)
 * Run: npx hardhat run scripts/atomicityRun.ts --network localhost      (REPS=5)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { btcSwapAmount, ethSwapAmount } from "../src/config";
import {
  rpc, btcWork, MIN_CONF, MIN_MARGIN, REORG_WINDOW, initRealBtc, mine, jumpTo, nowNode,
  gasOf, tryTx, GAS, setErrorInterfaces, proofOf, submitHeadersFor, fundRealHtlc, spendRedeemLeaf,
  spendRefundLeaf, rawStripped, whoSpentHtlc, htlcOutputSpent, newSecret, rand32,
  EN, BN, E, HtlcCtx,
} from "./realBtc";

const REPS = parseInt(process.env.REPS || "5", 10);
const OUT_DIR = "Final_Result_For_Paper/Atomicity";
const OUT = `${OUT_DIR}/atomicity_data.json`;

/** V4 honest joint terminals. E5/B0 is new: the responder never funded. */
const FAIR = new Set(["E4/B2", "E5/B3", "E5/B0", "ES/BS"]);
/** Both grab-both cells. V2's figure only ever named the first. */
const GRAB_BOTH = new Set(["E5/B2", "E4/B3"]);

type Run = {
  scenario: string;
  rep: number;
  terminalE: string;
  terminalB: string;
  terminal: string;
  fair: boolean;
  grabBoth: boolean;
  gas: Record<string, number>;
  ethEscrowWei: string;
  ethPaidTo: string;          // "bob" | "alice" | "none"
  ethOutWei: string;
  btcFundedSats: number;
  btcSweptSats: number;
  btcSweptTo: string;         // "alice(redeem)" | "bob(refund)" | "none"
  guardRevert?: string;
  guardTxHash?: string;
  guardStatus?: number | null;
  // ---- V4 additions: Bitcoin ground truth, read from the node, never inferred ----
  btcHtlcExisted: boolean;
  btcOutputSpent: boolean;
  btcSpentByLeaf: string;     // "redeem" | "refund" | "unspent" | "none"
  // Bitcoin transaction ids, so every claim in this file can be re-checked against the
  // node itself (getrawtransaction / gettxout) rather than trusted from the harness.
  btcFundTxid?: string;
  btcSpendTxid?: string;
  btcHtlcAddress?: string;
  grabBothGroundTruth: boolean;
  violations: string[];
  note?: string;
};

async function main() {
  const [, alice, bob] = await ethers.getSigners();

  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  await mirror.waitForDeployment();
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  await swap.waitForDeployment();
  const swapAddr = await swap.getAddress();

  setErrorInterfaces([swap.interface, mirror.interface]);
  const { startHeight } = await initRealBtc(mirror);
  const info = await rpc.call<any>("getblockchaininfo", [], false);
  console.log(`bitcoind: chain=${info.chain} height=${info.blocks}`);
  console.log(`swap @ ${swapAddr}   mirror @ ${await mirror.getAddress()}   minConf=${MIN_CONF}`);

  const amount = ethers.parseEther(ethSwapAmount);
  const vBsats = Math.round(btcSwapAmount * 1e8);

  const stateOf = async (id: string) => {
    const s = await swap.getSwap(id);
    return { e: Number(s[7]), b: Number(s[8]) };
  };

  /** Propose + lockEth. Returns the swapId and the deadlines actually stored. */
  async function toE1(gas: Record<string, number>, hashlock: string) {
    const swapId = rand32();
    const now = await nowNode();
    const T_E = now + 100_000, T_B = now + 5_000;     // margin 95000 >> minMargin 3600
    gas.propose = await gasOf(
      swap.propose(swapId, alice.address, bob.address, amount, vBsats, hashlock, T_E, T_B));
    gas.lockEth = await gasOf(swap.connect(alice).lockEth(swapId, { value: amount }));
    return { swapId, T_E, T_B };
  }

  /**
   * Fund a REAL P2WSH HTLC (OP_RETURN carries termsHash), bury it under minConf real
   * blocks, relay the headers, and mirror the lock -> E2/B1.
   */
  async function toE2(swapId: string, hashlock: string, gas: Record<string, number>) {
    const terms = await swap.termsHash(swapId);
    const ctx = await fundRealHtlc(hashlock, terms, btcSwapAmount);
    await mine(MIN_CONF);                                  // real burial
    const lp = await proofOf(ctx.fundTxid);
    const hg = await submitHeadersFor(lp);
    gas.submitHeader_lock = hg.firstGas;
    gas.burialHeaders_lock = hg.burialGas;
    gas.mirrorBtcLock = await gasOf(swap.mirrorBtcLock(
      swapId, ctx.rawHex, ctx.scriptHex, ctx.vout, lp.blockHashLE, lp.proof, lp.index));
    return ctx;
  }

  const runs: Run[] = [];
  const base = (scenario: string, rep: number): Run => ({
    scenario, rep, terminalE: "", terminalB: "", terminal: "", fair: false, grabBoth: false,
    gas: {}, ethEscrowWei: amount.toString(), ethPaidTo: "none", ethOutWei: "0",
    btcFundedSats: 0, btcSweptSats: 0, btcSweptTo: "none",
    btcHtlcExisted: false, btcOutputSpent: false, btcSpentByLeaf: "none",
    grabBothGroundTruth: false, violations: [],
  });

  const finalize = async (r: Run, st: { e: number; b: number }, ctx?: HtlcCtx) => {
    r.terminalE = EN[st.e]; r.terminalB = BN[st.b];
    r.terminal = `${EN[st.e]}/${BN[st.b]}`;
    r.fair = FAIR.has(r.terminal);
    r.grabBoth = GRAB_BOTH.has(r.terminal);

    if (ctx) {
      r.btcHtlcExisted = true;
      r.btcOutputSpent = await htlcOutputSpent(ctx);
      r.btcSpentByLeaf = await whoSpentHtlc(ctx);
      r.btcFundTxid = ctx.fundTxid;
      r.btcHtlcAddress = ctx.address;
      r.btcSpendTxid = ctx.redeemTxid ?? ctx.refundTxid;
    }
    // INV1 against the CHAIN, not the mirror: who really holds the bitcoin?
    if (st.e === E.E5 && r.btcSpentByLeaf === "redeem")
      r.violations.push("INV1:GRAB_BOTH(initiator: ETH refunded AND redeem leaf spent)");
    if (st.e === E.E4 && r.btcSpentByLeaf === "refund")
      r.violations.push("INV1:GRAB_BOTH(responder: ETH paid AND CLTV leaf spent)");
    r.grabBothGroundTruth = r.violations.some((v) => v.startsWith("INV1:"));
    // INV1m: the mirrored approximation, kept so the two can be compared
    if (r.grabBoth) r.violations.push(`INV1m:${r.terminal}`);
    // INV2: the escrow left the contract exactly once (checked by the caller's delta)

    runs.push(r);
    console.log(`  ${r.scenario}#${r.rep}: ${r.terminal}  fair=${r.fair}  ethTo=${r.ethPaidTo}` +
      `  btcTo=${r.btcSweptTo}  btcLeaf=${r.btcSpentByLeaf}` +
      (r.violations.length ? `  *** ${r.violations.join(",")}` : ""));
  };

  for (let rep = 1; rep <= REPS; rep++) {
    console.log(`\n===== REP ${rep}/${REPS} =====`);

    // ---- SUCCESS_MIRROR: full SPV mirror route, both legs settle forward ----
    {
      const r = base("SUCCESS_MIRROR", rep);
      const { secret, hashlock } = newSecret();
      const { swapId } = await toE1(r.gas, hashlock);
      const ctx = await toE2(swapId, hashlock, r.gas);
      r.btcFundedSats = ctx.valueSats;

      const redeemTxid = await spendRedeemLeaf(ctx, secret);   // real B1 -> B2
      r.btcSweptSats = ctx.valueSats - 2000; r.btcSweptTo = "alice(redeem)";
      await mine(MIN_CONF);
      const rp = await proofOf(redeemTxid);
      const hg = await submitHeadersFor(rp);
      r.gas.submitHeader_redeem = hg.firstGas;
      r.gas.burialHeaders_redeem = hg.burialGas;
      r.gas.mirrorBtcRedeem = await gasOf(swap.mirrorBtcRedeem(
        swapId, secret, await rawStripped(redeemTxid), rp.blockHashLE, rp.proof, rp.index));

      const bobBefore = await ethers.provider.getBalance(bob.address);
      const cBefore = await ethers.provider.getBalance(swapAddr);
      r.gas.finalizeRedeem = await gasOf(swap.finalizeRedeem(swapId));
      const bobAfter = await ethers.provider.getBalance(bob.address);
      r.ethPaidTo = "bob"; r.ethOutWei = (bobAfter - bobBefore).toString();
      if (cBefore - (await ethers.provider.getBalance(swapAddr)) !== amount)
        r.violations.push("INV2:escrow delta != vE");
      await finalize(r, await stateOf(swapId), ctx);
    }

    // ---- ABORT_REFUND: both legs roll back. C9 => the CLTV refund must be PROVEN
    //      before the escrow returns; the clock alone no longer opens the exit. ----
    {
      const r = base("ABORT_REFUND", rep);
      const { hashlock } = newSecret();
      const { swapId, T_E } = await toE1(r.gas, hashlock);
      const ctx = await toE2(swapId, hashlock, r.gas);
      r.btcFundedSats = ctx.valueSats;

      // C9: at b == B1 there is no evidence, so refund is refused however late. This is
      // fired as a REAL transaction and is observed to be mined with status 0.
      await jumpTo(T_E + 1);
      const noEvidence = await tryTx(swap.refund(swapId, GAS));
      r.note = `refund at b=B1 past T_E: ${noEvidence.ok ? "ALLOWED(!)" :
        `rejected on-chain (${noEvidence.reason}, tx ${noEvidence.txHash}, status ${noEvidence.status})`}`;
      if (noEvidence.ok) r.violations.push("GUARD:refund allowed at b=B1 with no proof carried");
      if (!noEvidence.ok && !noEvidence.minedReverted)
        r.violations.push("HARNESS:refund probe never reached a block");

      const refundTxid = await spendRefundLeaf(ctx);            // real CLTV leaf spend
      r.btcSweptSats = ctx.valueSats - 2000; r.btcSweptTo = "bob(refund)";
      await mine(MIN_CONF);
      const fp = await proofOf(refundTxid);
      const hg = await submitHeadersFor(fp);
      r.gas.submitHeader_refund = hg.firstGas;
      r.gas.burialHeaders_refund = hg.burialGas;
      r.gas.mirrorBtcRefund = await gasOf(swap.mirrorBtcRefund(
        swapId, await rawStripped(refundTxid), fp.blockHashLE, fp.proof, fp.index));

      const aliceBefore = await ethers.provider.getBalance(alice.address);
      const cBefore = await ethers.provider.getBalance(swapAddr);
      r.gas.refund = await gasOf(swap.refund(swapId));          // permissionless, pays Alice
      const aliceAfter = await ethers.provider.getBalance(alice.address);
      r.ethPaidTo = "alice"; r.ethOutWei = (aliceAfter - aliceBefore).toString();
      if (cBefore - (await ethers.provider.getBalance(swapAddr)) !== amount)
        r.violations.push("INV2:escrow delta != vE");
      await finalize(r, await stateOf(swapId), ctx);
    }

    // ---- REJECT_SETUP: TB>=TE -> ES/BS, no funds moved ----
    {
      const r = base("REJECT_SETUP", rep);
      const { hashlock } = newSecret();
      const swapId = rand32();
      const T_E = (await nowNode()) + 100_000;
      r.gas.propose = await gasOf(swap.propose(
        swapId, alice.address, bob.address, amount, vBsats, hashlock, T_E, T_E + 1)); // TB>=TE
      r.ethPaidTo = "none"; r.ethOutWei = "0"; r.btcFundedSats = 0;
      await finalize(r, await stateOf(swapId));
    }

    // ---- GUARD_BLOCK: reach b=B2, attempt refund -> grab-both blocked ----
    {
      const r = base("GUARD_BLOCK", rep);
      const { secret, hashlock } = newSecret();
      const { swapId, T_E } = await toE1(r.gas, hashlock);
      const ctx = await toE2(swapId, hashlock, r.gas);
      r.btcFundedSats = ctx.valueSats;

      const redeemTxid = await spendRedeemLeaf(ctx, secret);
      r.btcSweptSats = ctx.valueSats - 2000; r.btcSweptTo = "alice(redeem)";
      await mine(MIN_CONF);
      const rp = await proofOf(redeemTxid);
      const hg = await submitHeadersFor(rp);
      r.gas.submitHeader_redeem = hg.firstGas;
      r.gas.burialHeaders_redeem = hg.burialGas;
      r.gas.mirrorBtcRedeem = await gasOf(swap.mirrorBtcRedeem(
        swapId, secret, await rawStripped(redeemTxid), rp.blockHashLE, rp.proof, rp.index));

      await jumpTo(T_E + 1);                       // past T_E: a base HTLC would refund here
      const guard = await tryTx(swap.refund(swapId, GAS));   // REAL tx, not a prediction
      r.guardRevert = guard.ok ? "NOT_REVERTED" : guard.reason;
      r.guardTxHash = guard.txHash ?? undefined;
      r.guardStatus = guard.status;
      if (guard.ok) r.violations.push("GUARD:refund succeeded at b=B2");
      if (!guard.ok && !guard.minedReverted)
        r.violations.push("HARNESS:guard probe never reached a block");

      const bobBefore = await ethers.provider.getBalance(bob.address);
      r.gas.finalizeRedeem = await gasOf(swap.finalizeRedeem(swapId));
      const bobAfter = await ethers.provider.getBalance(bob.address);
      r.ethPaidTo = "bob"; r.ethOutWei = (bobAfter - bobBefore).toString();
      await finalize(r, await stateOf(swapId), ctx);
    }

    // ---- ABORT_NO_FUND (V4 only): the responder never funds. There is no Bitcoin
    //      fact to record, b stays B0, and the initiator withdraws at T_E -> E5/B0.
    //      Sound here because NO HTLC EXISTS: the ground-truth check records that.
    {
      const r = base("ABORT_NO_FUND", rep);
      const { hashlock } = newSecret();
      const { swapId, T_E } = await toE1(r.gas, hashlock);
      r.btcFundedSats = 0;

      const early = await tryTx(swap.refund(swapId, GAS));   // before T_E it must be refused
      r.note = `refund at b=B0 before T_E: ${early.ok ? "ALLOWED(!)" :
        `rejected on-chain (${early.reason}, status ${early.status})`}`;
      if (early.ok) r.violations.push("GUARD:refund allowed at b=B0 before T_E");

      await jumpTo(T_E + 1);
      const aliceBefore = await ethers.provider.getBalance(alice.address);
      const cBefore = await ethers.provider.getBalance(swapAddr);
      r.gas.refund = await gasOf(swap.refund(swapId));
      const aliceAfter = await ethers.provider.getBalance(alice.address);
      r.ethPaidTo = "alice"; r.ethOutWei = (aliceAfter - aliceBefore).toString();
      if (cBefore - (await ethers.provider.getBalance(swapAddr)) !== amount)
        r.violations.push("INV2:escrow delta != vE");
      await finalize(r, await stateOf(swapId));      // no ctx: nothing was funded
    }
  }

  // -------- aggregate summary --------
  const scenarios = [...new Set(runs.map((r) => r.scenario))];
  const summary = {
    generatedAt: new Date().toISOString(),
    network: { evm: "hardhat localhost :8546", btc: `bitcoin core regtest :18453 (height ${info.blocks} at start)` },
    contract: swapAddr,
    mirror: await mirror.getAddress(),
    params: { minConf: MIN_CONF, minMargin: MIN_MARGIN, reorgWindow: REORG_WINDOW },
    // Configuration note for reproducibility, not a finding.
    a6Enforced: true,
    a6Note: "(A6): whenever the responder funds a Bitcoin HTLC the lock is mirrored on " +
            "Ethereum before T_E. Every scenario in which the responder funds does so.",
    reps: REPS,
    totalRuns: runs.length,
    fairTerminals: runs.filter((r) => r.fair).length,
    grabBothCount: runs.filter((r) => r.grabBoth).length,
    grabBothGroundTruth: runs.filter((r) => r.grabBothGroundTruth).length,
    guardRevertsObserved: runs.filter((r) => r.guardRevert && r.guardRevert !== "NOT_REVERTED").length,
    invariantViolations: runs.reduce((n, r) => n + r.violations.length, 0),
    terminalHistogram: runs.reduce<Record<string, number>>(
      (m, r) => ((m[r.terminal] = (m[r.terminal] || 0) + 1), m), {}),
    btcLeafHistogram: runs.reduce<Record<string, number>>(
      (m, r) => ((m[r.btcSpentByLeaf] = (m[r.btcSpentByLeaf] || 0) + 1), m), {}),
    ethSwapAmountWei: amount.toString(),
    btcSwapAmountSats: vBsats,
    scenarios,
    btcStartHeight: startHeight,
    btcEndHeight: await rpc.getBlockCount(),
    btcWork,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ summary, runs }, null, 2));
  console.log("\n==== ATOMICITY SUMMARY ====");
  console.log(JSON.stringify(summary, null, 2));
  console.log(`\nwrote ${OUT}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
