/**
 * RACE-FREEDOM MATRIX for SwapStateMachineV2 — REAL cross-chain swaps on a live
 * Hardhat EVM + Bitcoin Core regtest. Defends Thm. F_4 (race-freedom) and Table
 * tab:race (the six conflict classes rho_1..rho_6) of the paper.
 *
 * WHAT MAKES THIS DEFENSIBLE (no simulated concurrency, no relabelling)
 * ---------------------------------------------------------------------
 *  * Ethereum contention is GENUINE SAME-BLOCK contention: automine is switched OFF,
 *    both conflicting transactions are put in the mempool, then ONE block is mined
 *    containing BOTH. The loser is *included and reverted* (receipt status 0), which
 *    is exactly what the compare-and-set argument predicts. Every row records the
 *    shared block number, both tx hashes and both receipt indices, so a reviewer can
 *    re-read them off the chain.
 *  * The relative order inside that block is set by the priority fee (Hardhat orders
 *    its mempool by priority), so EVERY pair is run in BOTH orderings. That is the
 *    confluence experiment: a race may change WHICH fair terminal is reached, never
 *    WHETHER it is fair.
 *  * The loser's revert reason is not assumed — it is decoded from the real
 *    execution via debug_traceTransaction of the mined transaction.
 *  * Bitcoin contention is GENUINE double-spend contention: both the redeem-leaf and
 *    the CLTV refund-leaf spend of the SAME P2WSH HTLC output are broadcast to
 *    bitcoind; the verbatim node rejection is recorded and `gettxout` proves the
 *    output was spent exactly once.
 *  * Reorgs are REAL: `invalidateblock` orphans the block that carried a Bitcoin
 *    fact and a longer canonical chain is rebuilt.
 *  * Every row is driven to a JOINT TERMINAL after the race and audited by a value
 *    oracle (escrow conservation + recipient integrity, gas-corrected), so a race
 *    that merely deferred a violation cannot pass.
 *
 * Out: Result/RaceCondition/race_matrix.json  (+ race_matrix.csv, race_classes.csv)
 * Run: npx hardhat run scripts/raceMetrics.ts --network localhost   (needs bitcoind)
 *      RACE_REPS=5 npx hardhat run scripts/raceMetrics.ts --network localhost
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount } from "../src/config";
import { loadDeployments, newSecret } from "./common";

const REPS = Number(process.env.RACE_REPS || 5);
const ES = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"];
const BS = ["B0", "B1", "B2", "B3", "BS"];

async function main() {
  const p = ethers.provider;
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  const btcMirror: any = await ethers.getContractAt("BTCMirror", dep.btcMirror);
  const verifier: any = await ethers.getContractAt("EthLockVerifier", dep.ethLockVerifier);
  const [, alice, bob, carol, dave] = await ethers.getSigners();
  const rpc = new BtcRpc(btcRpcConfig);

  const amount = ethers.parseEther("1.0");
  const vBsats = Math.round(btcSwapAmount * 1e8);
  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const now = async () => (await p.getBlock("latest"))!.timestamp;
  const warpTo = async (t: number) => { await p.send("evm_setNextBlockTimestamp", [t]); await p.send("evm_mine", []); };
  /** monotone warp: never rewind the chain clock */
  const ensureTime = async (t: number) => { if ((await now()) < t) await warpTo(t); };

  // -------------------------------------------------------------- fee lanes
  // Same maxFee, different priority fee => deterministic intra-block ordering.
  const BASE = { maxFeePerGas: 200_000_000_000n, gasLimit: 1_200_000n };
  const HI = { ...BASE, maxPriorityFeePerGas: 60_000_000_000n };  // ordered FIRST
  const LO = { ...BASE, maxPriorityFeePerGas: 1_000_000_000n };   // ordered SECOND

  // ------------------------------------------------- per-row gas accounting
  // Gas paid by alice/bob must be added back before checking value conservation,
  // because their balances also carry the escrow flows we are auditing.
  let gasBy: Record<string, bigint> = {};
  // BITCOIN GROUND TRUTH for the row. Fairness must be judged against what really
  // happened on BOTH chains, never against the mirror's (possibly lagging) view of
  // the Bitcoin leg — otherwise an unmirrored BTC redeem would be scored as "fair".
  let btcRedeemedTruth = false, btcRefundedTruth = false;
  const charge = (from: string, r: any) => {
    gasBy[from] = (gasBy[from] ?? 0n) + BigInt(r.gasUsed) * BigInt(r.gasPrice ?? 0n);
  };
  /** send + wait + account. `who` may be undefined for the deployer/relayer. */
  async function tx(who: any, promise: Promise<any>) {
    const t = await promise;
    const r = await t.wait();
    if (who) charge(who.address, r);
    return r;
  }

  /**
   * Decode the revert reason of an INCLUDED-BUT-REVERTED tx from its real trace.
   * V4 replaced most require-strings with CUSTOM ERRORS, so a 4-byte selector is the
   * whole returndata. Resolve it against the contract ABIs, otherwise the matrix
   * records every guard as an anonymous "no reason string" and panel (b) says nothing.
   */
  const errSel: Record<string, string> = {};
  for (const c of [swap, btcMirror, verifier]) {
    c.interface.forEachError((e: any) => { errSel[e.selector.toLowerCase()] = e.name + "()"; });
  }
  errSel["0x08c379a0"] = "Error(string)";
  errSel["0x4e487b71"] = "Panic(uint256)";

  async function traceReason(hash: string): Promise<string> {
    try {
      const tr: any = await p.send("debug_traceTransaction", [hash, {}]);
      let rv: string = tr?.returnValue ?? "";
      if (!rv) return "revert(no returndata)";
      if (!rv.startsWith("0x")) rv = "0x" + rv;
      const sel = rv.slice(0, 10).toLowerCase();
      if (sel === "0x08c379a0" && rv.length > 10)
        return ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + rv.slice(10))[0];
      if (errSel[sel]) return errSel[sel];
      if (rv.length <= 10) return `revert(selector ${sel})`;
      return ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + rv.slice(10))[0];
    } catch { return "revert(untraced)"; }
  }

  // ------------------------------------------------------ same-block contention
  type Contender = { name: string; from: any; send: (o: any) => Promise<any> };
  interface Shot { name: string; hash: string; block: number; index: number; ok: boolean; gas: number; reason: string; }

  /**
   * Put both transactions in the mempool with automine OFF, mine ONE block, and
   * report what the EVM's total order did. `first` gets the HI priority lane.
   */
  async function sameBlock(first: Contender, second: Contender) {
    await p.send("evm_setAutomine", [false]);
    let t1: any, t2: any;
    try {
      t1 = await first.send(HI);
      t2 = await second.send(LO);
      await p.send("evm_mine", []);
    } finally {
      await p.send("evm_setAutomine", [true]);
    }
    const shot = async (c: Contender, t: any): Promise<Shot> => {
      const r = (await p.getTransactionReceipt(t.hash))!;
      if (c.from) charge(c.from.address, r);
      return { name: c.name, hash: t.hash, block: r.blockNumber, index: r.index,
        ok: r.status === 1, gas: Number(r.gasUsed), reason: r.status === 1 ? "" : await traceReason(t.hash) };
    };
    const A = await shot(first, t1), B = await shot(second, t2);
    const ordered = [A, B].sort((x, y) => x.index - y.index);
    return { A, B, ordered, contended: A.block === B.block, block: A.block };
  }

  /**
   * Mine a batch of calls that are EXPECTED to revert, all in ONE block with automine
   * OFF so each is genuinely included (status 0) rather than rejected at estimation.
   * Gives on-chain proof that a state has no enabled exit, and keeps gas accounting exact.
   */
  async function probeBatch(items: { name: string; who: any; send: (o: any) => Promise<any> }[]) {
    await p.send("evm_setAutomine", [false]);
    const sent: any[] = [];
    try {
      for (const it of items) sent.push([it, await it.send({ ...LO, gasLimit: 400000n })]);
      await p.send("evm_mine", []);
    } finally { await p.send("evm_setAutomine", [true]); }
    const out: string[] = [];
    for (const [it, t] of sent) {
      const r = (await p.getTransactionReceipt(t.hash))!;
      if (it.who) charge(it.who.address, r);
      out.push(`${it.name}:${r.status === 1 ? "COMMITTED" : `revert("${await traceReason(t.hash)}")`}`);
    }
    return out;
  }

  // ------------------------------------------------------------- swap plumbing
  function params() { const { secret, hashlock } = newSecret(); return { secret, H: hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)) }; }
  /** margin-respected timelocks: T_B is far below T_E (assumption A4 holds) */
  async function tl() { const n = await now(); return { TE: n + 100000, TB: n + 5000, margin: 95000 }; }
  /** margin-violated timelocks: T_B ~ T_E, i.e. Delta deliberately collapsed */
  async function tlTight() { const n = await now(); return { TE: n + 600, TB: n + 590, margin: 10 }; }

  async function toE0(P: any, T: any) {
    await tx(null, swap.propose(P.swapId, alice.address, bob.address, amount, vBsats, P.H, T.TE, T.TB));
  }
  async function toE1(P: any, T: any) {
    await toE0(P, T);
    await tx(alice, swap.connect(alice).lockEth(P.swapId, { value: amount }));
  }
  /** fund a REAL P2WSH HTLC on regtest (folded ETH-state OP_RETURN); no mirroring yet */
  async function fundHtlc(P: any) {
    const a = htlc.makeKeyPair(), b = htlc.makeKeyPair();
    const lt = (await rpc.getBlockCount()) + 10;
    const script = htlc.buildHtlcScript({ hash: Buffer.from(P.H.slice(2), "hex"),
      redeemerPub: Buffer.from(a.publicKey), refunderPub: Buffer.from(b.publicKey), locktime: lt });
    const h = htlc.htlcFromScript(script);
    const fundTxid = await htlc.fundHtlcWithOpReturn(rpc, h.address, btcSwapAmount, await verifier.ethLockCommitment(P.swapId));
    await mine(1);
    const o = await htlc.findHtlcOutput(rpc, fundTxid, h.address);
    // rawHex is the txid preimage; the contract derives the txid from it and reads the
    // hashlock, amount and CLTV height straight out of the script.
    const rawHex = await htlc.strippedTxHex(rpc, fundTxid);
    const scriptHex = "0x" + script.toString("hex");
    return { a, b, script, scriptHex, rawHex, h, fundTxid, o, lt };
  }
  /** Merkle proof + the stripped raw tx: V4 derives the txid from the bytes itself. */
  const proofOf = async (txid: string) => {
    const pr: any = await buildMerkleProof(rpc, (await rpc.getTransaction(txid)).blockhash, txid);
    pr.rawHex = await htlc.strippedTxHex(rpc, txid);
    return pr;
  };
  const MIN_CONF = Number(process.env.BTC_MIN_CONF || 3);
  /**
   * Submit the proof's header, then mine and relay the next MIN_CONF-1 headers so the
   * block is BURIED to the depth BTCMirror demands. This is what a relayer does; the
   * V4 mirror rejects a proof whose block is not minConf-deep on the relayed chain.
   */
  const header = async (pr: any) => {
    await tx(null, btcMirror.submitHeader(pr.header, pr.height));
    const target = pr.height + MIN_CONF - 1;
    while ((await rpc.getBlockCount()) < target) await mine(1);
    for (let h = pr.height + 1; h <= target; h++) {
      const hh = await rpc.getBlockHash(h);
      const raw = await rpc.getBlockHeader(hh, false);
      await tx(null, btcMirror.submitHeader("0x" + raw, h));
    }
  };

  async function toE2(P: any, T: any) {
    await toE1(P, T);
    const H = await fundHtlc(P);
    const lp = await proofOf(H.fundTxid);
    await header(lp);
    await tx(null, swap.mirrorBtcLock(P.swapId, H.rawHex, H.scriptHex, H.o.vout, lp.blockHashLE, lp.proof, lp.index));
    return H;
  }
  /** Alice spends the redeem leaf on Bitcoin (secret becomes public). Returns txid. */
  async function btcRedeem(P: any, H: any) {
    const hex = htlc.buildRedeemTx({ prevTxid: H.fundTxid, prevVout: H.o.vout, prevValueSats: H.o.valueSats,
      redeemScript: H.script, secret: Buffer.from(P.secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: H.a });
    const txid = await rpc.sendRawTransaction(hex); await mine(1);
    btcRedeemedTruth = true;                       // ground truth: Alice holds the BTC
    return txid;
  }
  async function btcRefund(H: any) {
    const need = H.lt - (await rpc.getBlockCount()); if (need > 0) await mine(need + 1);
    const hex = htlc.buildRefundTx({ prevTxid: H.fundTxid, prevVout: H.o.vout, prevValueSats: H.o.valueSats,
      redeemScript: H.script, toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: H.b, locktime: H.lt });
    const txid = await rpc.sendRawTransaction(hex); await mine(1);
    btcRefundedTruth = true;                       // ground truth: Bob clawed the BTC back
    return txid;
  }
  /** drive E2 -> E3/B2 with a real, SPV-proven BTC redeem */
  async function toE3(P: any, T: any, H: any) {
    const rtx = await btcRedeem(P, H);
    const rp = await proofOf(rtx);
    await header(rp);
    await tx(null, swap.mirrorBtcRedeem(P.swapId, P.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
    return rp;
  }
  /** REAL Bitcoin reorg: orphan the block holding `txid`, rebuild a longer chain. */
  async function reorgOut(txid: string) {
    const orphan = (await rpc.getTransaction(txid)).blockhash;
    const tipBefore = await rpc.call<string>("getbestblockhash", []);
    await rpc.call("invalidateblock", [orphan]);
    await mine(6);
    const tipAfter = await rpc.call<string>("getbestblockhash", []);
    const newBlock = (await rpc.getTransaction(txid)).blockhash;
    return { reorged: tipAfter !== tipBefore && newBlock !== orphan, orphan, newBlock };
  }

  // ------------------------------------------------------------- value oracle
  const snap = async () => ({
    c: await p.getBalance(dep.swapStateMachine),
    a: await p.getBalance(alice.address),
    b: await p.getBalance(bob.address),
  });
  /** Joint-terminal fairness per Def. fair / Thm. atomic. */
  function classify(e: number, b: number) {
    const name = `${ES[e]}/${BS[b]}`;
    const terminal = (e === 4 || e === 5 || e === 8);
    if (e === 4) return { terminal, fair: b === 2, grabBoth: false, label: b === 2 ? "E4/B2 success" : `${name} bob-paid-without-btc-redeem` };
    if (e === 5) return { terminal, fair: b !== 2, grabBoth: b === 2, label: b === 2 ? "E5/B2 GRAB-BOTH" : `${name} refund` };
    if (e === 8) return { terminal, fair: true, grabBoth: false, label: `${name} setup-reject` };
    return { terminal: false, fair: false, grabBoth: false, label: `${name} NON-TERMINAL` };
  }

  // ------------------------------------------------------------------- rows
  const rows: any[] = [];
  const edges: any[] = [];
  const btcRows: any[] = [];
  const notes: string[] = [];

  /** finish a row: read final joint state, audit value, push. */
  async function finish(o: {
    id: string; rho: string; arisesAt: string; contend: string; arbiter: string; regime: string;
    ordering: string; rep: number; P: any; b0: any; res: any; expect: string; predicted: string;
    allowCompose?: boolean; extra?: any;
  }) {
    const st = await swap.swaps(o.P.swapId);
    const e = Number(st.e), b = Number(st.b);
    // Bitcoin ground truth overrides the mirror's view of the BTC leg: if Alice's
    // redeem leaf really confirmed on regtest, the joint state IS (e, B2) whether or
    // not the mirror has caught up. This is what makes an unmirrored grab-both visible.
    const bTrue = btcRedeemedTruth ? 2 : (btcRefundedTruth ? 3 : b);
    const clsMirror = classify(e, b);
    const cls = classify(e, bTrue);
    const b1 = await snap();
    const gA = gasBy[alice.address] ?? 0n, gB = gasBy[bob.address] ?? 0n;
    const aliceNet = (b1.a - o.b0.a) + gA;       // gas-corrected
    const bobNet = (b1.b - o.b0.b) + gB;
    const cNet = b1.c - o.b0.c;
    const conserved = cNet + aliceNet + bobNet === 0n;
    // RECIPIENT INTEGRITY: the escrow is credited to exactly the party the terminal state
    // names, and never to whoever sent the transaction. The escrow may have been deposited
    // either before the measured window (setup) or inside it (e.g. the lockEth race), so we
    // recover the in-window deposit from the ledger identity  cNet = escrowIn - payout.
    const payout = (e === 4 || e === 5) ? amount : 0n;
    const escrowIn = cNet + payout;
    let recipientOk: boolean;
    if (e === 4) recipientOk = bobNet === amount && aliceNet === -escrowIn;        // Bob paid, Alice gets nothing back
    else if (e === 5) recipientOk = aliceNet === amount - escrowIn && bobNet === 0n; // Alice refunded, Bob unpaid
    else recipientOk = bobNet === 0n && aliceNet === -escrowIn;                     // nobody may be paid
    const winners = o.res.ordered ? o.res.ordered.filter((s: Shot) => s.ok).map((s: Shot) => s.name) : [];
    const losers = o.res.ordered ? o.res.ordered.filter((s: Shot) => !s.ok) : [];
    const exactlyOne = winners.length === 1;
    // How the collision actually resolved. "sequential-composition" means the pair was
    // NOT in conflict in this order (the second action is legal from the state the first
    // produced) — an honest third outcome, not a failure of mutual exclusion.
    const arbitration = winners.length === 2 ? "sequential-composition"
      : (exactlyOne ? "mutual-exclusion" : "both-blocked");
    const arbiterHeld = o.expect === "both-revert"
      ? winners.length === 0
      : ((exactlyOne && winners[0] === o.predicted) || (winners.length === 2 && !!o.allowCompose));

    const row = {
      id: o.id, rho: o.rho, arisesAt: o.arisesAt, contend: o.contend, arbiter: o.arbiter,
      regime: o.regime, ordering: o.ordering, rep: o.rep,
      firstInBlock: o.res.ordered?.[0]?.name ?? "", block: o.res.block ?? 0,
      contendedSameBlock: !!o.res.contended,
      committed: winners.join("+") || "(none)",
      reverted: losers.map((s: Shot) => s.name).join("+") || "(none)",
      revertReason: losers.map((s: Shot) => s.reason).join(" | "),
      exactlyOneCommitted: exactlyOne, arbitration, expect: o.expect, arbiterPredicted: o.predicted, arbiterHeld,
      terminal: cls.label, mirrorView: clsMirror.label, btcGroundTruth: BS[bTrue],
      mirrorLagged: bTrue !== b,   // mirror behind Bitcoin reality at the terminal
      isTerminal: cls.terminal, fair: cls.fair, grabBoth: cls.grabBoth,
      // escrow stranded = swap is funded but can no longer reach a terminal, so the
      // contract keeps vE forever and the party owed it is never paid
      escrowStranded: !cls.terminal && st.funded,
      escrowStrandedWei: (!cls.terminal && st.funded ? amount : 0n).toString(),
      escrowConserved: conserved, recipientIntact: recipientOk,
      aliceNetWei: aliceNet.toString(), bobNetWei: bobNet.toString(), contractNetWei: cNet.toString(),
      gasCommitted: o.res.ordered?.find((s: Shot) => s.ok)?.gas ?? 0,
      gasReverted: losers[0]?.gas ?? 0,
      txA: o.res.A?.hash ?? "", txB: o.res.B?.hash ?? "",
      swapId: o.P.swapId, ...(o.extra ?? {}),
    };
    rows.push(row);
    const flag = (row.fair ? "fair" : (row.grabBoth ? "GRAB-BOTH" : (row.escrowStranded ? "ESCROW-STRANDED" : "UNFAIR")));
    console.log(`  ${o.id.padEnd(8)} ${o.ordering.padEnd(22)} blk=${row.block} 1st=${row.firstInBlock.padEnd(15)} ` +
      `commit=${row.committed.padEnd(15)} revert=${(row.reverted + (row.revertReason ? `("${row.revertReason}")` : "")).padEnd(40)} ` +
      `-> ${row.terminal.padEnd(26)} ${flag} ${row.escrowConserved ? "cons" : "LEAK"} ${row.arbiterHeld ? "arb-OK" : "ARB-MISS"}`);
    return row;
  }

  // =========================================================================
  // Scenario table. Each entry is run in BOTH intra-block orderings (unless
  // `single`), `REPS` times, on a FRESH swap with a FRESH real Bitcoin HTLC.
  // =========================================================================
  interface Scen {
    id: string; rho: string; arisesAt: string; contend: string; arbiter: string;
    regime?: string; tight?: boolean; single?: string; allowCompose?: boolean;
    /** expected arbitration: first-in-block wins / a named action always loses / both revert */
    expect: "first-wins" | "guarded" | "both-revert";
    guarded?: string;                                  // the action that must ALWAYS lose
    setup: (P: any, T: any) => Promise<any>;           // drive to the pre-race state
    A: (P: any, T: any, x: any) => Contender;
    B: (P: any, T: any, x: any) => Contender;
    settle?: (P: any, T: any, x: any) => Promise<void>; // legal continuation to a terminal
    extra?: (P: any, T: any, x: any) => any;
  }

  const SCEN: Scen[] = [
    // ---------------- rho_1  intra-Ethereum compare-and-set --------------------
    { id: "R1.1", rho: "rho1", arisesAt: "E3", contend: "finalizeRedeem vs finalizeRedeem (double-pay)",
      arbiter: "EVM total order + require(e==E3)", expect: "first-wins",
      setup: async (P, T) => { const H = await toE2(P, T); await toE3(P, T, H); return H; },
      A: (P) => ({ name: "finalizeRedeem#1", from: carol, send: (o) => swap.connect(carol).finalizeRedeem(P.swapId, o) }),
      B: (P) => ({ name: "finalizeRedeem#2", from: dave, send: (o) => swap.connect(dave).finalizeRedeem(P.swapId, o) }) },

    { id: "R1.2", rho: "rho1", arisesAt: "E2, t>=T_E", contend: "refund vs refund (double-refund)",
      arbiter: "EVM total order + require(e in {E1,E2})", expect: "first-wins",
      setup: async (P, T) => {
        const H = await toE2(P, T);
        // V4/C9: refund is enabled only on proven evidence. Prove Bob's CLTV refund
        // first (b=B3); the race is then a genuine double-spend of one enabled exit.
        const rtx = await btcRefund(H); const pr = await proofOf(rtx); await header(pr);
        await ensureTime(Math.max(T.TE, T.TB) + 1);
        await tx(null, swap.mirrorBtcRefund(P.swapId, pr.rawHex, pr.blockHashLE, pr.proof, pr.index));
        return H;
      },
      A: (P) => ({ name: "refund#1", from: carol, send: (o) => swap.connect(carol).refund(P.swapId, o) }),
      B: (P) => ({ name: "refund#2", from: dave, send: (o) => swap.connect(dave).refund(P.swapId, o) }) },

    { id: "R1.3", rho: "rho1", arisesAt: "E0", contend: "lockEth vs lockEth (same sender, n / n+1)",
      arbiter: "EVM total order + require(e==E0 && !funded)", expect: "first-wins", single: "nonce n / n+1",
      setup: async (P, T) => { await toE0(P, T); return null; },
      A: (P) => ({ name: "lockEth#n", from: alice, send: async (o) => swap.connect(alice).lockEth(P.swapId, { ...o, value: amount, nonce: await p.getTransactionCount(alice.address, "pending") }) }),
      B: (P) => ({ name: "lockEth#n+1", from: alice, send: async (o) => swap.connect(alice).lockEth(P.swapId, { ...o, value: amount, nonce: (await p.getTransactionCount(alice.address, "pending")) }) }),
      settle: async (P, T) => { await ensureTime(T.TE + 1); await tx(carol, swap.connect(carol).refund(P.swapId)); } },

    { id: "R1.4", rho: "rho1", arisesAt: "E1", contend: "mirrorBtcLock vs mirrorBtcLock (two relayers)",
      arbiter: "EVM total order + require(e==E1)", expect: "first-wins",
      setup: async (P, T) => { await toE1(P, T); const H = await fundHtlc(P); const lp = await proofOf(H.fundTxid); await header(lp); return { H, lp }; },
      A: (P, T, x) => ({ name: "mirrorBtcLock#1", from: carol, send: (o) => swap.connect(carol).mirrorBtcLock(P.swapId, x.H.rawHex, x.H.scriptHex, x.H.o.vout, x.lp.blockHashLE, x.lp.proof, x.lp.index, o) }),
      B: (P, T, x) => ({ name: "mirrorBtcLock#2", from: dave, send: (o) => swap.connect(dave).mirrorBtcLock(P.swapId, x.H.rawHex, x.H.scriptHex, x.H.o.vout, x.lp.blockHashLE, x.lp.proof, x.lp.index, o) }),
      settle: async (P, T, x) => { await toE3(P, T, x.H); await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId)); } },

    { id: "R1.5", rho: "rho1", arisesAt: "E2", contend: "mirrorBtcRedeem vs mirrorBtcRedeem (two relayers)",
      arbiter: "EVM total order + require(e==E2)", expect: "first-wins",
      setup: async (P, T) => { const H = await toE2(P, T); const rtx = await btcRedeem(P, H); const rp = await proofOf(rtx); await header(rp); return { H, rp }; },
      A: (P, T, x) => ({ name: "mirrorBtcRedeem#1", from: carol, send: (o) => swap.connect(carol).mirrorBtcRedeem(P.swapId, P.secret, x.rp.rawHex, x.rp.blockHashLE, x.rp.proof, x.rp.index, o) }),
      B: (P, T, x) => ({ name: "mirrorBtcRedeem#2", from: dave, send: (o) => swap.connect(dave).mirrorBtcRedeem(P.swapId, P.secret, x.rp.rawHex, x.rp.blockHashLE, x.rp.proof, x.rp.index, o) }),
      settle: async (P) => { await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId)); } },

    // ---------------- rho_3  timelock-boundary contention ---------------------
    { id: "R3.1", rho: "rho3", arisesAt: "[T_B,T_E], Delta respected", contend: "refund vs finalizeRedeem at t>=T_E (redeem already mirrored)",
      arbiter: "margin Delta (A4): redeem mirrored before T_E opens", expect: "guarded", guarded: "refund",
      regime: "margin-respected",
      setup: async (P, T) => { const H = await toE2(P, T); await toE3(P, T, H); await ensureTime(T.TE + 1); return H; },
      A: (P) => ({ name: "refund", from: carol, send: (o) => swap.connect(carol).refund(P.swapId, o) }),
      B: (P) => ({ name: "finalizeRedeem", from: dave, send: (o) => swap.connect(dave).finalizeRedeem(P.swapId, o) }) },

    { id: "R3.2", rho: "rho3", arisesAt: "E2, t>=T_E, BTC never redeemed", contend: "openDispute vs refund",
      arbiter: "R4 verdict on evidence / R1 timelock", expect: "guarded", guarded: "refund", regime: "margin-respected",
      setup: async (P, T) => { const H = await toE2(P, T); await ensureTime(T.TE + 1); return H; },
      A: (P) => ({ name: "openDispute", from: alice, send: (o) => swap.connect(alice).openDispute(P.swapId, o) }),
      B: (P) => ({ name: "refund", from: carol, send: (o) => swap.connect(carol).refund(P.swapId, o) }),
      settle: async (P, T, H) => {
        // V4/C9: ED is not resolved by a preimage. The escrow moves only on evidence,
        // so prove the CLTV refund (b=B3); refund() is then enabled from ED, because
        // the dispute hold suspends E2 rather than removing it.
        const rtx = await btcRefund(H); const pr = await proofOf(rtx); await header(pr);
        await ensureTime(T.TB + 1);
        if (Number((await swap.swaps(P.swapId)).b) === 1)
          await tx(null, swap.mirrorBtcRefund(P.swapId, pr.rawHex, pr.blockHashLE, pr.proof, pr.index));
        const st = await swap.swaps(P.swapId);
        if (Number(st.e) !== 5) await tx(carol, swap.connect(carol).refund(P.swapId));
      } },

    { id: "R3.3", rho: "rho3", arisesAt: "E2, t>=T_E, BTC REDEEMED but relayer never mirrored", contend: "openDispute vs refund",
      arbiter: "R4 verdict on evidence (secret) — residual sliver, A5-dependent", expect: "guarded", guarded: "refund",
      regime: "liveness-A5-violated",
      setup: async (P, T) => { const H: any = await toE2(P, T); H.redeemTxid = await btcRedeem(P, H); await ensureTime(T.TE + 1); return H; },
      A: (P) => ({ name: "openDispute", from: alice, send: (o) => swap.connect(alice).openDispute(P.swapId, o) }),
      B: (P) => ({ name: "refund", from: carol, send: (o) => swap.connect(carol).refund(P.swapId, o) }),
      settle: async (P, T, H) => {
        // A5 restored: the relayer catches up and mirrors the redeem that already
        // confirmed on Bitcoin. b=B2 leaves ED for E3, and finalizeRedeem pays Bob.
        if (Number((await swap.swaps(P.swapId)).b) === 1) {
          const rp: any = await proofOf(H.redeemTxid); await header(rp);
          await tx(null, swap.mirrorBtcRedeem(P.swapId, P.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
        }
        if (Number((await swap.swaps(P.swapId)).e) === 3)
          await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId));
      },
      extra: () => ({ btcRedeemedOffMirror: true }) },

    { id: "R3.4", rho: "rho3", arisesAt: "E2, t>=T_E, BTC redeem confirmed", contend: "mirrorBtcRedeem vs refund",
      arbiter: "margin Delta (A4) + timely liveness (A5): the mirror lands before T_E", expect: "guarded", guarded: "refund",
      regime: "boundary-race",
      setup: async (P, T) => { const H = await toE2(P, T); const rtx = await btcRedeem(P, H);
        const rp = await proofOf(rtx); await header(rp); await ensureTime(T.TE + 1); return { H, rp }; },
      A: (P, T, x) => ({ name: "mirrorBtcRedeem", from: carol, send: (o) => swap.connect(carol).mirrorBtcRedeem(P.swapId, P.secret, x.rp.rawHex, x.rp.blockHashLE, x.rp.proof, x.rp.index, o) }),
      B: (P) => ({ name: "refund", from: dave, send: (o) => swap.connect(dave).refund(P.swapId, o) }),
      settle: async (P) => { if (Number((await swap.swaps(P.swapId)).e) === 3) await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId)); } },

    // ---------------- rho_4  grab-both guard (b == B2) ------------------------
    { id: "R4.1", rho: "rho4", arisesAt: "E3/B2, t>=T_E", contend: "refund vs finalizeRedeem",
      arbiter: "ban on refund from E3 (edge E3/B2 -> E5/B2 deleted)", expect: "guarded", guarded: "refund",
      setup: async (P, T) => { const H = await toE2(P, T); await toE3(P, T, H); await ensureTime(T.TE + 1); return H; },
      A: (P) => ({ name: "refund", from: carol, send: (o) => swap.connect(carol).refund(P.swapId, o) }),
      B: (P) => ({ name: "finalizeRedeem", from: dave, send: (o) => swap.connect(dave).finalizeRedeem(P.swapId, o) }) },

    { id: "R4.2", rho: "rho4", arisesAt: "ER/B2, t<T_R", contend: "reorgEscape vs reorgResume (hold still open)",
      arbiter: "R3 hold: escape requires t>=T_R, so resume takes it", expect: "guarded", guarded: "reorgEscape",
      setup: async (P, T) => { const H = await toE2(P, T); await toE3(P, T, H); await tx(alice, swap.connect(alice).flagReorg(P.swapId)); return H; },
      A: (P) => ({ name: "reorgEscape", from: carol, send: (o) => swap.connect(carol).reorgEscape(P.swapId, o) }),
      B: (P) => ({ name: "reorgResume", from: dave, send: (o) => swap.connect(dave).reorgResume(P.swapId, o) }),
      settle: async (P) => { const st = await swap.swaps(P.swapId); if (Number(st.e) === 3) await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId)); } },

    { id: "R4.3", rho: "rho4", arisesAt: "ER/B2, t>=T_R", contend: "reorgEscape vs reorgResume (hold expired)",
      arbiter: "escape COMPLETES to E4 when b==B2 (R3->R2); resume disabled past T_R",
      expect: "guarded", guarded: "reorgResume",
      setup: async (P, T) => { const H = await toE2(P, T); await toE3(P, T, H);
        await tx(alice, swap.connect(alice).flagReorg(P.swapId));
        const st = await swap.swaps(P.swapId);
        // C9: the escape settles on evidence, and is gated on BOTH T_R and T_E.
        await ensureTime(Math.max(Number(st.TR), Number(st.TE)) + 1); return H; },
      A: (P) => ({ name: "reorgEscape", from: carol, send: (o) => swap.connect(carol).reorgEscape(P.swapId, o) }),
      B: (P) => ({ name: "reorgResume", from: dave, send: (o) => swap.connect(dave).reorgResume(P.swapId, o) }),
      // In v2 this state had NO enabled exit. The fix settles it in the contended
      // block itself, so there is nothing left to probe.
      settle: async (P) => {
        const st = await swap.swaps(P.swapId);
        notes.push(`R4.3 ER/B2 past T_R settled to ${ES[Number(st.e)]}/${BS[Number(st.b)]} (v2 stranded the escrow here)`);
      } },

    { id: "R4.4", rho: "rho4", arisesAt: "ED/B1, t>=T_E", contend: "resolveDispute(secret) vs refund",
      arbiter: "refund not enabled from ED; verdict sets b=B2 and pays Bob atomically",
      expect: "both-revert",
      setup: async (P, T) => { const H: any = await toE2(P, T); await ensureTime(T.TE + 1);
        await tx(alice, swap.connect(alice).openDispute(P.swapId)); H.redeemTxid = await btcRedeem(P, H); return H; },
      A: (P) => ({ name: "resolveDispute(evidence)", from: carol, send: (o) => swap.connect(carol).resolveDispute(P.swapId, o) }),
      B: (P) => ({ name: "refund", from: dave, send: (o) => swap.connect(dave).refund(P.swapId, o) }),
      settle: async (P: any, T: any, H: any) => {
        // C9 refused both racers: at b=B1 the Bitcoin outcome is unknown. Supply the
        // evidence that already exists on Bitcoin and show the swap still terminalises
        // -- this is the deadlock-freedom half of the experiment, not a rescue.
        if (Number((await swap.swaps(P.swapId)).b) === 1) {
          const rp: any = await proofOf(H.redeemTxid); await header(rp);
          await tx(null, swap.mirrorBtcRedeem(P.swapId, P.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
        }
        if (Number((await swap.swaps(P.swapId)).e) === 3)
          await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId));
      },
    },

    // ---------------- rho_5  reorg races -------------------------------------
    // NB: this pair conflicts in ONE direction only. flagReorg-then-mirror is exclusive
    // (mirror needs E2, the hold moved it to ER), but mirror-then-flagReorg composes
    // (flagReorg is legal from E3). Both are recorded; both must end fair.
    { id: "R5.1", rho: "rho5", arisesAt: "E2 under a REAL bitcoind reorg", contend: "flagReorg vs mirrorBtcRedeem",
      arbiter: "bounded hold R3; mirror admits only the canonical chain", expect: "first-wins", allowCompose: true,
      setup: async (P, T) => { const H = await toE2(P, T); const rtx = await btcRedeem(P, H);
        const rg = await reorgOut(rtx);                        // REAL orphaning of the redeem block
        const rp = await proofOf(rtx); await header(rp);        // canonical (re-mined) block
        return { H, rp, rg }; },
      A: (P) => ({ name: "flagReorg", from: alice, send: (o) => swap.connect(alice).flagReorg(P.swapId, o) }),
      B: (P, T, x) => ({ name: "mirrorBtcRedeem", from: carol, send: (o) => swap.connect(carol).mirrorBtcRedeem(P.swapId, P.secret, x.rp.rawHex, x.rp.blockHashLE, x.rp.proof, x.rp.index, o) }),
      settle: async (P, T, x) => {
        let st = await swap.swaps(P.swapId);
        if (Number(st.e) === 6) { await tx(carol, swap.connect(carol).reorgResume(P.swapId)); st = await swap.swaps(P.swapId); }
        if (Number(st.e) === 2) { await tx(null, swap.mirrorBtcRedeem(P.swapId, P.secret, x.rp.rawHex, x.rp.blockHashLE, x.rp.proof, x.rp.index)); }
        st = await swap.swaps(P.swapId);
        if (Number(st.e) === 3) await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId));
      },
      extra: (P, T, x) => ({ realReorg: x.rg.reorged, orphanedBlock: x.rg.orphan, canonicalBlock: x.rg.newBlock }) },

    // The T_R boundary partitions the two hold exits: resume needs t<T_R, escape needs
    // t>=T_R, so they are never simultaneously enabled. Both regimes are measured, and
    // in each the outcome is order-INDEPENDENT (the disabled action reverts either way).
    { id: "R5.2", rho: "rho5", arisesAt: "ER/B1, t<T_R (hold open)", contend: "reorgResume vs reorgEscape",
      arbiter: "bounded hold R3: T_R partitions the two exits", expect: "guarded", guarded: "reorgEscape",
      setup: async (P, T) => { const H = await toE2(P, T); await tx(alice, swap.connect(alice).flagReorg(P.swapId)); return H; },
      A: (P) => ({ name: "reorgResume", from: carol, send: (o) => swap.connect(carol).reorgResume(P.swapId, o) }),
      B: (P) => ({ name: "reorgEscape", from: dave, send: (o) => swap.connect(dave).reorgEscape(P.swapId, o) }),
      settle: async (P, T, H) => {   // resumed to E2 -> complete forward to E4/B2
        if (Number((await swap.swaps(P.swapId)).e) === 2) {
          await toE3(P, T, H); await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId));
        }
      } },

    { id: "R5.3", rho: "rho5", arisesAt: "ER/B1, t>=T_R (hold expired)", contend: "reorgEscape vs reorgResume",
      arbiter: "bounded hold R3: T_R partitions the two exits", expect: "both-revert",
      setup: async (P, T) => { const H = await toE2(P, T); await tx(alice, swap.connect(alice).flagReorg(P.swapId));
        await ensureTime(Number((await swap.swaps(P.swapId)).TR) + 1); return H; },
      A: (P) => ({ name: "reorgEscape", from: carol, send: (o) => swap.connect(carol).reorgEscape(P.swapId, o) }),
      B: (P) => ({ name: "reorgResume", from: dave, send: (o) => swap.connect(dave).reorgResume(P.swapId, o) }),
      settle: async (P: any, T: any, H: any) => {
        // Both exits were refused: escape wants T_E and evidence, resume wants the hold
        // still open. Supply Bob's CLTV refund as evidence and escape -- an expired hold
        // must not strand the escrow.
        const st0 = await swap.swaps(P.swapId);
        if (Number(st0.b) === 1) {
          const rtx0 = await btcRefund(H); const pr0 = await proofOf(rtx0); await header(pr0);
          await ensureTime(Math.max(Number(st0.TE), T.TB) + 1);
          await tx(null, swap.mirrorBtcRefund(P.swapId, pr0.rawHex, pr0.blockHashLE, pr0.proof, pr0.index));
        }
        if (Number((await swap.swaps(P.swapId)).e) === 6)
          await tx(carol, swap.connect(carol).reorgEscape(P.swapId));
        if (Number((await swap.swaps(P.swapId)).e) !== 5) return;
        const rtx = await btcRefund(H); const pr = await proofOf(rtx); await header(pr);
        await ensureTime(T.TB + 1);
        await tx(null, swap.mirrorBtcRefund(P.swapId, pr.rawHex, pr.blockHashLE, pr.proof, pr.index));
      } },

    // ---------------- rho_6  front-running ----------------------------------
    { id: "R6.2", rho: "rho6", arisesAt: "E3/B2", contend: "finalizeRedeem by a stranger vs by Bob",
      arbiter: "payout hard-wired to s.bob", expect: "first-wins",
      setup: async (P, T) => { const H = await toE2(P, T); await toE3(P, T, H); return H; },
      A: (P) => ({ name: "finalizeRedeem(stranger)", from: carol, send: (o) => swap.connect(carol).finalizeRedeem(P.swapId, o) }),
      B: (P) => ({ name: "finalizeRedeem(bob)", from: bob, send: (o) => swap.connect(bob).finalizeRedeem(P.swapId, o) }) },

    { id: "R6.3", rho: "rho6", arisesAt: "ED/B1", contend: "resolveDispute(secret) by a stranger vs by Bob",
      arbiter: "payout hard-wired to s.bob", expect: "both-revert",
      setup: async (P, T) => { const H: any = await toE2(P, T); H.redeemTxid = await btcRedeem(P, H);
        await tx(alice, swap.connect(alice).openDispute(P.swapId)); return H; },
      A: (P) => ({ name: "resolveDispute(stranger)", from: carol, send: (o) => swap.connect(carol).resolveDispute(P.swapId, o) }),
      B: (P) => ({ name: "resolveDispute(bob)", from: bob, send: (o) => swap.connect(bob).resolveDispute(P.swapId, o) }),
      settle: async (P: any, T: any, H: any) => {
        // C9 refused both racers: at b=B1 the Bitcoin outcome is unknown. Supply the
        // evidence that already exists on Bitcoin and show the swap still terminalises
        // -- this is the deadlock-freedom half of the experiment, not a rescue.
        if (Number((await swap.swaps(P.swapId)).b) === 1) {
          const rp: any = await proofOf(H.redeemTxid); await header(rp);
          await tx(null, swap.mirrorBtcRedeem(P.swapId, P.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
        }
        if (Number((await swap.swaps(P.swapId)).e) === 3)
          await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId));
      },
    },
  ];

  /** reset the per-row accumulators (gas attribution + Bitcoin ground truth) */
  const newRow = () => { gasBy = {}; btcRedeemedTruth = false; btcRefundedTruth = false; };
  /** open the measured window: only gas spent AFTER the b0 snapshot may be corrected for */
  const startMeasure = () => { gasBy = {}; };
  console.log(`\nRACE MATRIX — real Hardhat EVM + Bitcoin Core regtest, ${REPS} rep(s) per ordering`);
  console.log("Ethereum races are genuine SAME-BLOCK contention (automine off, one block, both txs).\n");

  for (const s of SCEN) {
    const orders: { label: string; flip: boolean }[] = s.single
      ? [{ label: s.single, flip: false }]
      : [{ label: "A-first", flip: false }, { label: "B-first", flip: true }];
    for (const ord of orders) {
      for (let rep = 1; rep <= REPS; rep++) {
        newRow();
        const P = params();
        const T = s.tight ? await tlTight() : await tl();
        let x: any = null;
        try { x = await s.setup(P, T); } catch (e: any) { console.log(`  ${s.id} setup FAILED: ${String(e.message).slice(0, 120)}`); continue; }
        const b0 = await snap(); startMeasure();
        const A = s.A(P, T, x), B = s.B(P, T, x);
        const res = await sameBlock(ord.flip ? B : A, ord.flip ? A : B);
        if (s.settle) { try { await s.settle(P, T, x); } catch (e: any) { notes.push(`${s.id}/${ord.label}/rep${rep} settle: ${String(e.message).slice(0, 90)}`); } }
        const predicted = s.expect === "guarded"
          ? (A.name === s.guarded ? B.name : A.name)
          : (s.expect === "both-revert" ? "(none)" : res.ordered[0].name);
        await finish({ id: s.id, rho: s.rho, arisesAt: s.arisesAt, contend: s.contend, arbiter: s.arbiter,
          regime: s.regime ?? "margin-respected", ordering: `${ord.label}`, rep, P, b0, res,
          expect: s.expect, predicted, allowCompose: s.allowCompose, extra: s.extra ? s.extra(P, T, x) : undefined });
      }
    }
  }

  // =====================================================================
  // rho_6.1 — REAL front-run: a stranger scrapes the secret out of the
  // pending mirrorBtcRedeem transaction in the mempool and races it.
  // =====================================================================
  console.log("\nrho6.1 — mempool secret extraction + front-run");
  for (let rep = 1; rep <= REPS; rep++) {
    newRow();
    const P = params(); const T = await tl();
    const H = await toE2(P, T);
    const rtx = await btcRedeem(P, H); const rp = await proofOf(rtx); await header(rp);
    const b0 = await snap(); startMeasure();
    await p.send("evm_setAutomine", [false]);
    let extracted = "", t1: any, t2: any;
    try {
      // honest relayer submits the mirror (secret visible in calldata) on the SLOW lane
      t1 = await swap.connect(dave).mirrorBtcRedeem(P.swapId, P.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index, LO);
      // stranger reads the pending mempool and decodes the preimage for real
      const pend = await p.send("eth_getBlockByNumber", ["pending", true]);
      for (const t of pend.transactions) {
        if ((t.to ?? "").toLowerCase() !== dep.swapStateMachine.toLowerCase()) continue;
        try { const d = swap.interface.parseTransaction({ data: t.input }); if (d?.name === "mirrorBtcRedeem") extracted = d.args[1]; } catch {}
      }
      // ...and front-runs with the stolen secret on the FAST lane
      t2 = await swap.connect(carol).mirrorBtcRedeem(P.swapId, extracted || P.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index, HI);
      await p.send("evm_mine", []);
    } finally { await p.send("evm_setAutomine", [true]); }
    const mk = async (nm: string, who: any, t: any): Promise<Shot> => {
      const r = (await p.getTransactionReceipt(t.hash))!; charge(who.address, r);
      return { name: nm, hash: t.hash, block: r.blockNumber, index: r.index, ok: r.status === 1,
        gas: Number(r.gasUsed), reason: r.status === 1 ? "" : await traceReason(t.hash) };
    };
    const S1 = await mk("mirrorBtcRedeem(relayer)", dave, t1), S2 = await mk("mirrorBtcRedeem(front-runner)", carol, t2);
    const res = { A: S2, B: S1, ordered: [S1, S2].sort((a, b) => a.index - b.index), contended: S1.block === S2.block, block: S1.block };
    await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId));
    await finish({ id: "R6.1", rho: "rho6", arisesAt: "secret in mempool", contend: "front-run of mirrorBtcRedeem with a scraped preimage",
      arbiter: "payout hard-wired to s.bob", regime: "margin-respected", ordering: "front-runner-first", rep, P, b0, res,
      expect: "first-wins", predicted: res.ordered[0].name,
      extra: { secretScrapedFromMempool: extracted.toLowerCase() === P.secret.toLowerCase(), scrapedSecretMatches: extracted === P.secret } });
  }

  // =====================================================================
  // rho_2 — Bitcoin single-spend arbitration on the SAME HTLC output.
  // Both leaves are made simultaneously valid, then both spends are
  // broadcast to bitcoind. Exactly one may ever confirm.
  // =====================================================================
  console.log("\nrho2 — Bitcoin single-spend contention on one HTLC output");
  for (const variant of ["redeem-first", "refund-first", "fee-bumped-refund-second"] as const) {
    for (let rep = 1; rep <= REPS; rep++) {
      newRow();
      const P = params(); const T = await tl();
      const H = await toE2(P, T);
      // make BOTH leaves spendable at once (CLTV height reached)
      const need = H.lt - (await rpc.getBlockCount()); if (need > 0) await mine(need + 1);
      const redeemHexS = htlc.buildRedeemTx({ prevTxid: H.fundTxid, prevVout: H.o.vout, prevValueSats: H.o.valueSats,
        redeemScript: H.script, secret: Buffer.from(P.secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: H.a });
      const refFee = variant === "fee-bumped-refund-second" ? 40000 : 2000;
      const refundHexS = htlc.buildRefundTx({ prevTxid: H.fundTxid, prevVout: H.o.vout, prevValueSats: H.o.valueSats,
        redeemScript: H.script, toAddress: await rpc.getNewAddress(), feeSats: refFee, signer: H.b, locktime: H.lt });
      const rTxid = (await rpc.decodeRawTransaction(redeemHexS)).txid;
      const fTxid = (await rpc.decodeRawTransaction(refundHexS)).txid;
      const order = variant === "refund-first" ? [["refund-leaf", refundHexS, fTxid], ["redeem-leaf", redeemHexS, rTxid]]
                                               : [["redeem-leaf", redeemHexS, rTxid], ["refund-leaf", refundHexS, fTxid]];
      const b0 = await snap(); startMeasure();
      const shots: any[] = [];
      for (const [nm, hex] of order as any) {
        try { await rpc.sendRawTransaction(hex); shots.push({ name: nm, accepted: true, error: "" }); }
        catch (e: any) { shots.push({ name: nm, accepted: false, error: String(e.message).replace(/\s+/g, " ").slice(0, 160) }); }
      }
      await mine(1);
      const confs = async (t: string) => { try { return (await rpc.getRawTransaction(t, true)).confirmations ?? 0; } catch { return -1; } };
      const cR = await confs(rTxid), cF = await confs(fTxid);
      const utxo = await rpc.call("gettxout", [H.fundTxid, H.o.vout, true], false);
      const confirmed = cR > 0 ? "redeem-leaf" : (cF > 0 ? "refund-leaf" : "(none)");
      btcRedeemedTruth = cR > 0; btcRefundedTruth = cF > 0;    // Bitcoin ground truth for this row
      // the ETHEREUM leg must now follow whichever Bitcoin fact actually confirmed
      let ethPath = "";
      if (confirmed === "redeem-leaf") {
        const rp = await proofOf(rTxid); await header(rp);
        await tx(null, swap.mirrorBtcRedeem(P.swapId, P.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
        await tx(carol, swap.connect(carol).finalizeRedeem(P.swapId)); ethPath = "mirrorBtcRedeem -> finalizeRedeem";
      } else if (confirmed === "refund-leaf") {
        const pr = await proofOf(fTxid); await header(pr);
        await ensureTime(T.TB + 1);
        await tx(null, swap.mirrorBtcRefund(P.swapId, pr.rawHex, pr.blockHashLE, pr.proof, pr.index));
        await ensureTime(T.TE + 1);
        await tx(carol, swap.connect(carol).refund(P.swapId)); ethPath = "mirrorBtcRefund -> refund";
      }
      const st = await swap.swaps(P.swapId); const e = Number(st.e), b = Number(st.b);
      const bTrue = btcRedeemedTruth ? 2 : (btcRefundedTruth ? 3 : b);
      const cls = classify(e, bTrue);
      const b1 = await snap();
      const gA = gasBy[alice.address] ?? 0n, gB = gasBy[bob.address] ?? 0n;
      const aliceNet = (b1.a - b0.a) + gA, bobNet = (b1.b - b0.b) + gB, cNet = b1.c - b0.c;
      const row = {
        id: "R2." + (variant === "redeem-first" ? "1" : variant === "refund-first" ? "2" : "3"),
        rho: "rho2", arisesAt: "B1 (one HTLC output)", contend: "redeem-leaf vs CLTV refund-leaf spend",
        arbiter: "Bitcoin single-spend consensus", regime: "margin-respected", ordering: variant, rep,
        firstBroadcast: (order as any)[0][0], acceptedIntoMempool: shots.filter(s => s.accepted).map(s => s.name).join("+"),
        rejected: shots.filter(s => !s.accepted).map(s => s.name).join("+"),
        nodeRejection: shots.filter(s => !s.accepted).map(s => s.error).join(" | "),
        confirmedLeaf: confirmed, redeemConfs: cR, refundConfs: cF,
        exactlyOneSpendConfirmed: (cR > 0 ? 1 : 0) + (cF > 0 ? 1 : 0) === 1,
        htlcOutputSpent: utxo === null, ethFollowUp: ethPath,
        btcGroundTruth: BS[bTrue], mirrorLagged: bTrue !== b,
        terminal: cls.label, isTerminal: cls.terminal, fair: cls.fair, grabBoth: cls.grabBoth,
        escrowConserved: cNet + aliceNet + bobNet === 0n,
        // same recipient-integrity test as finish(): escrowIn recovered from cNet + payout
        recipientIntact: (() => { const payout = (e === 4 || e === 5) ? amount : 0n; const escrowIn = cNet + payout;
          return e === 4 ? (bobNet === amount && aliceNet === -escrowIn)
            : e === 5 ? (aliceNet === amount - escrowIn && bobNet === 0n)
            : (bobNet === 0n && aliceNet === -escrowIn); })(),
        aliceNetWei: aliceNet.toString(), bobNetWei: bobNet.toString(), contractNetWei: cNet.toString(),
        redeemTxid: rTxid, refundTxid: fTxid, swapId: P.swapId,
      };
      btcRows.push(row);
      console.log(`  ${row.id.padEnd(8)} ${variant.padEnd(26)} accepted=${row.acceptedIntoMempool.padEnd(12)} rejected=${row.rejected.padEnd(12)} ` +
        `confirmed=${confirmed.padEnd(12)} onlyOne=${row.exactlyOneSpendConfirmed} -> ${row.terminal.padEnd(20)} ${row.fair ? "fair" : "UNFAIR"}`);
      if (row.nodeRejection) console.log(`           node said: ${row.nodeRejection.slice(0, 130)}`);
    }
  }

  // =====================================================================
  // Edge audit for Fig. fig_race_guard: the four claimed-deleted edges
  // {E2,E3,ED,ER}/B2 -> E5/B2. For each, try to actually take the edge.
  // =====================================================================
  console.log("\nEdge audit — the four refund/escape edges into the grab-both terminal E5/B2");
  async function edgeProbe(label: string, reach: (P: any, T: any) => Promise<{ e: number; b: number; H: any } | null>,
                          take: (P: any) => Promise<any>, takeName: string) {
    const P = params(); const T = await tl();
    const st0 = await reach(P, T);
    if (!st0) { edges.push({ edge: label, reachable: false, attempted: takeName, blocked: true, reason: "source state (e,b) unreachable by construction", terminal: "-" });
      console.log(`  ${label.padEnd(14)} source state UNREACHABLE by construction`); return; }
    let blocked = true, reason = "";
    try { await (await take(P)).wait(); blocked = false; }
    catch (e: any) { reason = String(e.reason ?? e.shortMessage ?? e.message).replace(/^.*reverted with reason string '/, "").replace(/'.*$/, "").slice(0, 60); }
    // After the edge is refused, can the state still reach a fair terminal at all?
    let settles = "", settled = "";
    for (const [nm, fn] of [["finalizeRedeem", () => swap.connect(carol).finalizeRedeem(P.swapId)],
                            ["reorgResume", () => swap.connect(carol).reorgResume(P.swapId)]] as const) {
      try { await (await (fn as any)()).wait(); settles = nm; break; } catch {}
    }
    const st = await swap.swaps(P.swapId);
    const cls = classify(Number(st.e), Number(st.b));
    settled = cls.label;
    edges.push({ edge: label, reachable: true, sourceState: `${ES[st0.e]}/${BS[st0.b]}`, attempted: takeName,
      blocked, reason, escapeAfterBlock: settles || "(none available)", terminalAfterBlock: settled,
      reachesFairTerminal: cls.fair, grabBothRealized: cls.grabBoth });
    console.log(`  ${label.padEnd(14)} source=${`${ES[st0.e]}/${BS[st0.b]}`.padEnd(7)} ${takeName.padEnd(13)} -> ${blocked ? `BLOCKED ("${reason}")` : "TAKEN !!"}` +
      `  then ${(settles || "NO EXIT").padEnd(15)} -> ${cls.label}`);
  }
  // E2/B2: b=B2 is only ever written together with e>=E3, so the source is unreachable
  await edgeProbe("E2/B2 -> E5/B2", async () => null, async () => null, "refund");
  // E3/B2
  await edgeProbe("E3/B2 -> E5/B2", async (P, T) => { const H = await toE2(P, T); await toE3(P, T, H); await ensureTime(T.TE + 1);
    const s = await swap.swaps(P.swapId); return { e: Number(s.e), b: Number(s.b), H }; },
    (P) => swap.connect(carol).refund(P.swapId), "refund");
  // ED/B2: resolveDispute writes b=B2 and pays Bob in the same transaction, so no
  // intermediate ED/B2 state exists from which a refund could be issued
  await edgeProbe("ED/B2 -> E5/B2", async () => null, async () => null, "refund");
  // ER/B2
  await edgeProbe("ER/B2 -> E5/B2", async (P, T) => { const H = await toE2(P, T); await toE3(P, T, H);
    await tx(alice, swap.connect(alice).flagReorg(P.swapId));
    await ensureTime(Number((await swap.swaps(P.swapId)).TR) + 1);
    const s = await swap.swaps(P.swapId); return { e: Number(s.e), b: Number(s.b), H }; },
    (P) => swap.connect(carol).reorgEscape(P.swapId), "reorgEscape");

  // =====================================================================
  // Lock-binding audit. In v2 mirrorBtcLock compared CALLER-SUPPLIED scalars, so any
  // confirmed transaction could be presented as the lock (one funding tx was accepted
  // into 12 swaps with 12 different hashlocks). Now the txid is derived from the bytes
  // and H / vB are read out of the script. Each spoof below is attempted on-chain.
  // =====================================================================
  console.log("\nLock-binding audit — can anything other than the real HTLC be mirrored?");
  const binding: any[] = [];
  {
    newRow();
    const P = params(); const T = await tl();
    await toE1(P, T);
    const H = await fundHtlc(P);
    const lp = await proofOf(H.fundTxid); await header(lp);

    // (i) an unrelated confirmed transaction
    const otherTxid = await rpc.sendToAddress(await rpc.getNewAddress(), 0.005); await mine(1);
    const op = await proofOf(otherTxid); await header(op);
    const otherRaw = await htlc.strippedTxHex(rpc, otherTxid);
    // (ii) a REAL, correctly-formed HTLC funded for a DIFFERENT hashlock -- the v2 exploit
    const q = params();
    const H2 = await fundHtlc(q);
    const lp2 = await proofOf(H2.fundTxid); await header(lp2);
    // (iii) a REAL HTLC on the right hashlock but funded with the wrong amount
    const a3 = htlc.makeKeyPair(), b3 = htlc.makeKeyPair();
    const lt3 = (await rpc.getBlockCount()) + 10;
    const sc3 = htlc.buildHtlcScript({ hash: Buffer.from(P.H.slice(2), "hex"),
      redeemerPub: Buffer.from(a3.publicKey), refunderPub: Buffer.from(b3.publicKey), locktime: lt3 });
    const h3 = htlc.htlcFromScript(sc3);
    const f3 = await htlc.fundHtlcWithOpReturn(rpc, h3.address, btcSwapAmount * 2, ethers.ZeroHash); await mine(1);
    const o3 = await htlc.findHtlcOutput(rpc, f3, h3.address);
    const lp3 = await proofOf(f3); await header(lp3);
    const raw3 = await htlc.strippedTxHex(rpc, f3);

    const attempts: [string, string, () => Promise<any>][] = [
      ["unrelated confirmed tx presented as the lock", "not the HTLC output",
        () => swap.mirrorBtcLock(P.swapId, otherRaw, H.scriptHex, 0, op.blockHashLE, op.proof, op.index)],
      ["real HTLC but a DIFFERENT hashlock (the v2 exploit)", "hashlock mismatch",
        () => swap.mirrorBtcLock(P.swapId, H2.rawHex, H2.scriptHex, H2.o.vout, lp2.blockHashLE, lp2.proof, lp2.index)],
      ["right hashlock, WRONG amount", "value mismatch",
        () => swap.mirrorBtcLock(P.swapId, raw3, "0x" + sc3.toString("hex"), o3.vout, lp3.blockHashLE, lp3.proof, lp3.index)],
      ["right tx, wrong output index", "(any revert)",
        () => swap.mirrorBtcLock(P.swapId, H.rawHex, H.scriptHex, (H.o.vout + 1) % 3, lp.blockHashLE, lp.proof, lp.index)],
      ["tampered transaction bytes", "SPV invalid",
        () => swap.mirrorBtcLock(P.swapId, H.rawHex.slice(0, -2) + "ff", H.scriptHex, H.o.vout, lp.blockHashLE, lp.proof, lp.index)],
    ];
    for (const [what, expected, fn] of attempts) {
      let actual = "ACCEPTED";
      try { await (await fn()).wait(); }
      catch (e: any) { actual = String(e.reason ?? e.shortMessage ?? e.message).replace(/^.*reason string '/, "").replace(/'.*$/, "").slice(0, 60); }
      const rejected = actual !== "ACCEPTED";
      binding.push({ attempt: what, expectedRevert: expected, actualRevert: actual, rejected });
      console.log(`  ${(rejected ? "REJECTED" : "ACCEPTED !!").padEnd(12)} ${what.padEnd(46)} -> "${actual}"`);
    }
    // the honest lock must still be accepted
    let honest = false;
    try { await tx(null, swap.mirrorBtcLock(P.swapId, H.rawHex, H.scriptHex, H.o.vout, lp.blockHashLE, lp.proof, lp.index)); honest = true; } catch {}
    const st = await swap.swaps(P.swapId);
    binding.push({ attempt: "the genuine HTLC funding tx", expectedRevert: "(must succeed)",
      actualRevert: honest ? "accepted" : "REJECTED !!", rejected: !honest,
      resultingState: `${ES[Number(st.e)]}/${BS[Number(st.b)]}`, cltvHeightRecorded: Number(st.btcCltvHeight) });
    console.log(`  ${(honest ? "ACCEPTED" : "REJECTED !!").padEnd(12)} the genuine HTLC funding tx` +
      `                    -> ${ES[Number(st.e)]}/${BS[Number(st.b)]}, CLTV height read = ${Number(st.btcCltvHeight)}`);
  }

  // =====================================================================
  // Concurrent swaps: N independent swaps race in the SAME blocks, plus the
  // cross-swap hashlock-replay guard.
  // =====================================================================
  console.log("\nConcurrent-swap composition");
  const N = 8;
  const cs: any[] = [];
  {
    const Ps = Array.from({ length: N }, () => params());
    const T = await tl();
    const Hs: any[] = [];
    for (const P of Ps) Hs.push(await toE2(P, T));
    const rps: any[] = [];
    for (let i = 0; i < N; i++) { const rtx = await btcRedeem(Ps[i], Hs[i]); const rp = await proofOf(rtx); await header(rp); rps.push(rp); }
    const b0 = await snap(); newRow();
    // every swap's mirror AND a conflicting refund attempt, all in ONE block
    await ensureTime(T.TE + 1);
    await p.send("evm_setAutomine", [false]);
    const sent: any[] = [];
    for (let i = 0; i < N; i++) {
      sent.push(["mirror", i, await swap.connect(carol).mirrorBtcRedeem(Ps[i].swapId, Ps[i].secret, rps[i].rawHex, rps[i].blockHashLE, rps[i].proof, rps[i].index, HI)]);
      sent.push(["refund", i, await swap.connect(dave).refund(Ps[i].swapId, LO)]);
    }
    await p.send("evm_mine", []);
    await p.send("evm_setAutomine", [true]);
    const blocks = new Set<number>();
    let mirrorsOk = 0, refundsBlocked = 0;
    for (const [kind, i, t] of sent) {
      const r = (await p.getTransactionReceipt(t.hash))!; blocks.add(r.blockNumber);
      if (kind === "mirror" && r.status === 1) mirrorsOk++;
      if (kind === "refund" && r.status === 0) refundsBlocked++;
    }
    for (let i = 0; i < N; i++) await tx(carol, swap.connect(carol).finalizeRedeem(Ps[i].swapId));
    let allFair = true;
    for (const P of Ps) { const s = await swap.swaps(P.swapId); if (!classify(Number(s.e), Number(s.b)).fair) allFair = false; }
    const b1 = await snap();
    const bobNet = (b1.b - b0.b) + (gasBy[bob.address] ?? 0n);
    cs.push({ id: "CS.1", swaps: N, blocksUsed: [...blocks], singleBlockContention: blocks.size === 1,
      mirrorsCommitted: mirrorsOk, conflictingRefundsBlocked: refundsBlocked, allFair,
      bobCreditedWei: bobNet.toString(), bobCreditedExpectedWei: (amount * BigInt(N)).toString(),
      valueExact: bobNet === amount * BigInt(N) });
    console.log(`  CS.1  ${N} swaps, ${blocks.size} block(s): mirrors committed=${mirrorsOk}/${N}, conflicting refunds blocked=${refundsBlocked}/${N}, allFair=${allFair}, bob credited exactly=${bobNet === amount * BigInt(N)}`);
  }
  {
    // cross-swap replay: reuse a hashlock H from a settled swap in a new proposal
    const P1 = params(); const T = await tl();
    await toE0(P1, T);
    const P2 = { ...params(), H: P1.H };
    await toE0(P2, T);
    const s2 = await swap.swaps(P2.swapId);
    const rejected = Number(s2.e) === 8;
    cs.push({ id: "CS.2", check: "hashlock replay across swaps", reusedH: P1.H, secondProposalState: ES[Number(s2.e)], rejectedByR5: rejected });
    console.log(`  CS.2  reused hashlock in a second swap -> ${ES[Number(s2.e)]} ${rejected ? "(R5 reject, correct)" : "(NOT rejected!)"}`);
  }

  // =====================================================================
  // Precondition audit. The rho_3/rho_4 argument rests on assumption A4 (a
  // margin Delta = k_B*tau_B + k_E*tau_E + Phi between T_B and T_E). Check
  // whether the CONTRACT enforces any minimum margin, or only T_B < T_E.
  // =====================================================================
  console.log("\nPrecondition audit — is the timelock margin Delta enforced on-chain?");
  const preconditions: any = {};
  {
    const P = params(); const n = await now();
    // the tightest legal separation the contract will accept: T_B = T_E - 1 second
    await tx(null, swap.propose(P.swapId, alice.address, bob.address, amount, vBsats, P.H, n + 500, n + 499));
    const st = await swap.swaps(P.swapId);
    const accepted = Number(st.e) === 0;                       // E0 = accepted, ES = rejected
    preconditions.minimumMarginEnforced = accepted ? "none (T_B = T_E - 1s accepted)" : "rejected";
    preconditions.marginEnforcedOnChain = !accepted;
    preconditions.note = accepted
      ? "propose() enforces only T_B < T_E; the margin Delta of assumption A4 is NOT checked on-chain, "
        + "so a swap may be proposed whose redeem window cannot close before the refund window opens"
      : "propose() enforces a minimum margin";
    console.log(`  T_B = T_E - 1s  ->  ${ES[Number(st.e)]}   margin enforced on-chain: ${!accepted}`);
  }

  // ============================================================== summary
  const all = [...rows, ...btcRows];
  const per: Record<string, any> = {};
  for (const r of all) {
    const k = r.rho;
    per[k] ??= { rho: k, trials: 0, fair: 0, grabBoth: 0, conserved: 0, recipientIntact: 0, arbiterHeld: 0, contended: 0 };
    per[k].trials++;
    if (r.fair) per[k].fair++;
    if (r.grabBoth) per[k].grabBoth++;
    if (r.escrowConserved) per[k].conserved++;
    if (r.recipientIntact) per[k].recipientIntact++;
    if (r.arbiterHeld ?? r.exactlyOneSpendConfirmed) per[k].arbiterHeld++;
    if (r.contendedSameBlock ?? r.exactlyOneSpendConfirmed) per[k].contended++;
  }
  // A5 holds for a trial exactly when the BTC redeem was mirrored before the race
  // resolved. Measured per row (mirrorLagged), never assumed per scenario.
  const violated = all.filter(r => r.mirrorLagged);
  const respected = all.filter(r => !r.mirrorLagged);
  const pct = (n: number, d: number) => d ? +(100 * n / d).toFixed(1) : 0;

  const chainId = Number((await p.getNetwork()).chainId);
  const clientVersion = await p.send("web3_clientVersion", []).catch(() => "unknown");
  const btcInfo = await rpc.call<any>("getblockchaininfo", [], false);
  const btcNet = await rpc.call<any>("getnetworkinfo", [], false).catch(() => ({}));

  const summary = {
    testbed: "real Hardhat EVM (localhost) + Bitcoin Core regtest; genuine same-block mempool contention; real invalidateblock reorgs",
    method: "automine disabled, both conflicting txs placed in the mempool, ONE block mined containing BOTH; intra-block order set by priority fee; every pair run in both orderings; loser revert reason decoded from debug_traceTransaction",
    repsPerOrdering: REPS,
    ethClient: clientVersion, chainId,
    bitcoind: { chain: btcInfo.chain, blocks: btcInfo.blocks, subversion: btcNet.subversion ?? "unknown" },
    contracts: dep,
    trials: all.length,
    ethTrials: rows.length, btcTrials: btcRows.length,
    contendedInOneBlock: rows.filter(r => r.contendedSameBlock).length,
    // the three ways a collision can resolve; no other outcome is possible
    arbitrationBreakdown: {
      mutualExclusion: rows.filter(r => r.arbitration === "mutual-exclusion").length,
      bothBlocked: rows.filter(r => r.arbitration === "both-blocked").length,
      sequentialComposition: rows.filter(r => r.arbitration === "sequential-composition").length,
    },
    exactlyOneCommitted: rows.filter(r => r.exactlyOneCommitted).length,
    arbiterHeld: all.filter(r => r.arbiterHeld ?? r.exactlyOneSpendConfirmed).length,
    fairTerminals: all.filter(r => r.fair).length,
    fairnessRate: pct(all.filter(r => r.fair).length, all.length),
    grabBothRealized: all.filter(r => r.grabBoth).length,
    escrowConserved: all.filter(r => r.escrowConserved).length,
    conservationRate: pct(all.filter(r => r.escrowConserved).length, all.length),
    recipientIntact: all.filter(r => r.recipientIntact).length,
    // regime split: the paper's claim is "verified state PLUS margin (A4) and liveness (A5)"
    assumptionsHeld: { trials: respected.length, fair: respected.filter(r => r.fair).length,
      fairnessRate: pct(respected.filter(r => r.fair).length, respected.length), grabBoth: respected.filter(r => r.grabBoth).length },
    assumptionViolated: { trials: violated.length, fair: violated.filter(r => r.fair).length,
      fairnessRate: pct(violated.filter(r => r.fair).length, violated.length), grabBoth: violated.filter(r => r.grabBoth).length },
    // The paper's claim is conditional: grab-both is excluded by verified state PLUS the
    // margin (A4) and weak liveness (A5). Operationally both reduce to one testable fact:
    // was the BTC redeem mirrored before the refund window opened? Split on exactly that.
    mirrorCurrent: (() => { const g = all.filter(r => !r.mirrorLagged);
      return { trials: g.length, fair: g.filter(r => r.fair).length, grabBoth: g.filter(r => r.grabBoth).length,
        fairnessRate: pct(g.filter(r => r.fair).length, g.length) }; })(),
    mirrorLagging: (() => { const g = all.filter(r => r.mirrorLagged);
      return { trials: g.length, fair: g.filter(r => r.fair).length, grabBoth: g.filter(r => r.grabBoth).length,
        fairnessRate: pct(g.filter(r => r.fair).length, g.length) }; })(),
    btcExactlyOneSpend: btcRows.filter(r => r.exactlyOneSpendConfirmed).length,
    realReorgs: rows.filter(r => r.realReorg).length,
    mempoolSecretScrapes: rows.filter(r => r.secretScrapedFromMempool).length,
    nonTerminalOutcomes: all.filter(r => !r.isTerminal).length,
    escrowStrandedRows: rows.filter(r => r.escrowStranded).length,
    perClass: Object.values(per),
    preconditions,
    deletedEdges: edges,
    lockBinding: binding,
    concurrentSwaps: cs,
    notes,
  };

  fs.mkdirSync("Result/RaceCondition", { recursive: true });
  fs.writeFileSync("Result/RaceCondition/race_matrix.json", JSON.stringify({ summary, rows, btcRows, edges, lockBinding: binding, concurrent: cs }, null, 2));

  const cols = ["id", "rho", "arisesAt", "contend", "arbiter", "regime", "ordering", "rep", "block", "contendedSameBlock",
    "firstInBlock", "committed", "reverted", "revertReason", "arbitration", "exactlyOneCommitted", "expect", "arbiterPredicted", "arbiterHeld",
    "terminal", "mirrorView", "btcGroundTruth", "mirrorLagged", "isTerminal", "fair", "grabBoth", "escrowStranded",
    "escrowConserved", "recipientIntact", "aliceNetWei", "bobNetWei", "contractNetWei", "gasCommitted", "gasReverted", "txA", "txB", "swapId"];
  const esc = (v: any) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  fs.writeFileSync("Result/RaceCondition/race_matrix.csv",
    [cols.join(",")].concat(rows.map(r => cols.map(c => esc(r[c])).join(","))).join("\n") + "\n");
  const bcols = ["id", "rho", "ordering", "rep", "firstBroadcast", "acceptedIntoMempool", "rejected", "nodeRejection",
    "confirmedLeaf", "redeemConfs", "refundConfs", "exactlyOneSpendConfirmed", "htlcOutputSpent", "ethFollowUp",
    "terminal", "fair", "escrowConserved", "recipientIntact", "redeemTxid", "refundTxid", "swapId"];
  fs.writeFileSync("Result/RaceCondition/race_btc.csv",
    [bcols.join(",")].concat(btcRows.map(r => bcols.map(c => esc(r[c])).join(","))).join("\n") + "\n");
  const ccols = ["rho", "trials", "contended", "arbiterHeld", "fair", "grabBoth", "conserved", "recipientIntact"];
  fs.writeFileSync("Result/RaceCondition/race_classes.csv",
    [ccols.join(",")].concat(Object.values(per).map((r: any) => ccols.map(c => esc(r[c])).join(","))).join("\n") + "\n");

  console.log("\n================ RACE-FREEDOM SUMMARY (v3 FIXED, real EVM + bitcoind) ================");
  const ab = summary.arbitrationBreakdown;
  console.log(`  trials=${all.length} (eth=${rows.length}, btc=${btcRows.length})   same-block contention=${summary.contendedInOneBlock}/${rows.length}`);
  console.log(`  arbitration: mutual-exclusion=${ab.mutualExclusion}  both-blocked=${ab.bothBlocked}  sequential-composition=${ab.sequentialComposition}   arbiter held=${summary.arbiterHeld}/${all.length}`);
  console.log(`  FAIR terminals=${summary.fairTerminals}/${all.length} (${summary.fairnessRate}%)   GRAB-BOTH realized=${summary.grabBothRealized}`);
  console.log(`  escrow conserved=${summary.escrowConserved}/${all.length} (${summary.conservationRate}%)   recipient intact=${summary.recipientIntact}/${all.length}`);
  console.log(`  redeem mirror CURRENT: fair ${summary.mirrorCurrent.fair}/${summary.mirrorCurrent.trials} (${summary.mirrorCurrent.fairnessRate}%), grab-both=${summary.mirrorCurrent.grabBoth}`);
  console.log(`  redeem mirror LAGGING: fair ${summary.mirrorLagging.fair}/${summary.mirrorLagging.trials} (${summary.mirrorLagging.fairnessRate}%), grab-both=${summary.mirrorLagging.grabBoth}`);
  console.log(`  A4+A5 hold (mirror current): fair ${summary.assumptionsHeld.fair}/${summary.assumptionsHeld.trials} (${summary.assumptionsHeld.fairnessRate}%), grab-both=${summary.assumptionsHeld.grabBoth}`);
  console.log(`  A5 violated (mirror lagged): fair ${summary.assumptionViolated.fair}/${summary.assumptionViolated.trials} (${summary.assumptionViolated.fairnessRate}%), grab-both=${summary.assumptionViolated.grabBoth}`);
  console.log(`  BTC exactly-one-spend=${summary.btcExactlyOneSpend}/${btcRows.length}   real reorgs=${summary.realReorgs}   mempool secret scrapes=${summary.mempoolSecretScrapes}`);
  console.log(`  NON-TERMINAL outcomes=${summary.nonTerminalOutcomes}`);
  if (notes.length) { console.log("  notes:"); for (const n of notes.slice(0, 12)) console.log("    - " + n); }
  console.log("  Saved -> Result/RaceCondition/race_matrix.{json,csv}, race_btc.csv, race_classes.csv");
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
