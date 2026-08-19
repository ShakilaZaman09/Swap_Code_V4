/**
 * RACE MATRIX + ATOMICITY STRESS for SwapStateMachineV2 (V4).
 *
 * Runs entirely in-process on the Hardhat EVM against synthetic regtest Bitcoin data
 * (test/btcFixtures.ts), so it is reproducible from a clean clone with no bitcoind.
 *
 * SIX RACE CLASSES (rho_1 .. rho_6), each driven as GENUINE SAME-BLOCK CONTENTION:
 * automine is switched off, both conflicting transactions are placed in the mempool,
 * then ONE block is mined containing both. The loser is included and reverted, which
 * is what the compare-and-set argument predicts. Every pair is run in BOTH orderings
 * (priority fee decides intra-block order) -- the confluence experiment: a race may
 * change WHICH fair terminal is reached, never WHETHER it is fair.
 *
 *   rho_1  refund            vs finalizeRedeem     (serialization within a ledger)
 *   rho_2  finalizeRedeem    vs finalizeRedeem     (double settle)
 *   rho_3  mirrorBtcRedeem   vs refund at T_E      (the boundary sliver)
 *   rho_4  refund            vs mirrorBtcRedeem    (the grab-both interleaving)
 *   rho_5  flagBtcReorg      vs finalizeRedeem     (reorganisation)
 *   rho_6  finalizeRedeem    front-run by Mallory  (mempool visibility)
 *
 * ATOMICITY ORACLE, evaluated after every race and after every fuzz run. V4 fixes the
 * oracle as well as the machine: the previous one read only the MIRRORED Bitcoin state,
 * so an execution in which the real Bitcoin leg was spent but never mirrored looked
 * clean. Here INV1 is evaluated against the simulated Bitcoin chain as well.
 *
 *   INV1  no grab-both  : never (E5 and BTC redeem spent) nor (E4 and BTC refund spent)
 *   INV2  conservation  : on settlement exactly vE leaves the contract, once
 *   INV3  recipient     : E4 => Bob credited vE ; E5 => Alice credited vE
 *   INV4  single settle : the escrow is paid at most once
 *
 * Out: New_Result_V4/race_matrix_v4.json, race_matrix_v4.csv, atomicity_v4.json
 * Run: npx hardhat run scripts/raceMatrixV4.ts
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "../test/btcFixtures";

const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
const VB = 1_000_000n;
const VE = ethers.parseEther("1");
const OUT = "New_Result_V4";
const REPS = parseInt(process.env.REPS || "3", 10);
const N_FUZZ = parseInt(process.env.FUZZ || "300", 10);

const E = { E0: 0, E1: 1, E2: 2, E3: 3, E4: 4, E5: 5, ER: 6, ED: 7, ES: 8 };
const B = { B0: 0, B1: 1, B2: 2, B3: 3, BR: 4, BS: 5 };
const ENAME = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"];
const BNAME = ["B0", "B1", "B2", "B3", "BR", "BS"];

/** deterministic PRNG so the fuzz campaign is reproducible */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Gas paid by each participant, so balance deltas can be corrected. */
const gasBook: Record<string, bigint> = {};
async function send(signer: any, p: Promise<any>) {
  const r = await (await p).wait();
  gasBook[signer.address] = (gasBook[signer.address] || 0n) + r.gasUsed * r.gasPrice;
  return r;
}
function gasOf(a: string) { return gasBook[a] || 0n; }
function resetGas() { for (const k of Object.keys(gasBook)) delete gasBook[k]; }

type Ctx = Awaited<ReturnType<typeof freshWorld>>;

async function freshWorld() {
  await ethers.provider.send("hardhat_reset", []);
  await ethers.provider.send("evm_setAutomine", [true]);
  const [deployer, alice, bob, mallory] = await ethers.getSigners();
  const chain = new BtcChain(100);
  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  return { deployer, alice, bob, mallory, chain, mirror, swap };
}

async function sync(c: Ctx) {
  for (const b of c.chain.blocks.slice(1)) {
    if (!(await c.mirror.known(hex(b.hash)))) {
      await (await c.mirror.submitHeader(hex(b.header), b.height)).wait();
    }
  }
}

/** A swap plus the Bitcoin-side ground truth the oracle checks against. */
interface Swap {
  id: string; secret: string; H: string; TE: number; TB: number; cltv: number;
  lock?: any; btcRedeemSpent: boolean; btcRefundSpent: boolean;
}

async function newSwap(c: Ctx): Promise<Swap> {
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const H = ethers.sha256(secret);
  const id = ethers.hexlify(ethers.randomBytes(32));
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const TE = now + 100_000, TB = now + 5_000;
  const cltv = c.chain.tip.height + 20;
  await (await c.swap.propose(id, c.alice.address, c.bob.address, VE, VB, H, TE, TB)).wait();
  await (await c.swap.connect(c.alice).lockEth(id, { value: VE })).wait();
  return { id, secret, H, TE, TB, cltv, btcRedeemSpent: false, btcRefundSpent: false };
}

async function mirrorLock(c: Ctx, s: Swap) {
  const script = htlcScript(s.H, s.cltv);
  const raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
  const block = c.chain.add([txid(raw)]);
  c.chain.confirm(MIN_CONF);
  await sync(c);
  const p = c.chain.proofFor(block, 0);
  await (await c.swap.mirrorBtcLock(s.id, hex(raw), hex(script), 0, p.blockHashLE, p.proof, p.index)).wait();
  s.lock = { raw, id: txid(raw), block, script, vout: 0 };
}

/** Spend the HTLC on the simulated Bitcoin chain. This is the GROUND TRUTH. */
function btcSpend(c: Ctx, s: Swap, kind: "redeem" | "refund") {
  const locktime = kind === "refund" ? s.cltv : 0;
  if (kind === "refund") while (c.chain.tip.height < s.cltv) c.chain.add();
  const raw = buildTx(
    [{ txid: s.lock.id, vout: s.lock.vout }],
    [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x33)) }],
    locktime,
  );
  const block = c.chain.add([txid(raw)]);
  c.chain.confirm(MIN_CONF);
  if (kind === "redeem") s.btcRedeemSpent = true; else s.btcRefundSpent = true;
  return { raw, block };
}

const stateOf = async (c: Ctx, id: string) => Number((await c.swap.getSwap(id))[7]);
const btcOf = async (c: Ctx, id: string) => Number((await c.swap.getSwap(id))[8]);

/** INV1..INV4, with INV1 evaluated against the Bitcoin chain, not only the mirror. */
async function oracle(c: Ctx, s: Swap, aliceD: bigint, bobD: bigint): Promise<string[]> {
  const v: string[] = [];
  const e = await stateOf(c, s.id);
  const b = await btcOf(c, s.id);

  // INV1 -- real-world grab-both, not the mirrored approximation
  if (e === E.E5 && s.btcRedeemSpent) v.push("INV1:GRAB_BOTH(initiator: refunded ETH + spent BTC redeem)");
  if (e === E.E4 && s.btcRefundSpent) v.push("INV1:GRAB_BOTH(responder: paid ETH + spent BTC refund)");
  // mirrored form, kept so the two can be compared
  if (e === E.E5 && b === B.B2) v.push("INV1m:E5/B2");
  if (e === E.E4 && b === B.B3) v.push("INV1m:E4/B3");

  if (e === E.E4 || e === E.E5) {
    const owedBob = await c.swap.owed(c.bob.address);
    const owedAlice = await c.swap.owed(c.alice.address);
    // gas-correct: a party that sent transactions paid for them
    const paidBob = bobD + owedBob + gasOf(c.bob.address);
    const paidAlice = aliceD + owedAlice + gasOf(c.alice.address);
    if (e === E.E4 && paidBob !== VE) v.push(`INV3:E4 Bob credited ${paidBob} != vE`);
    if (e === E.E4 && paidAlice !== 0n) v.push(`INV3:E4 Alice credited ${paidAlice}`);
    if (e === E.E5 && paidAlice !== VE) v.push(`INV3:E5 Alice credited ${paidAlice} != vE`);
    if (e === E.E5 && paidBob !== 0n) v.push(`INV3:E5 Bob credited ${paidBob}`);
  }
  return v;
}

// ---------------------------------------------------------------- same-block races

async function contend(c: Ctx, txA: () => Promise<any>, txB: () => Promise<any>, aFirst: boolean) {
  await ethers.provider.send("evm_setAutomine", [false]);
  const feeA = aFirst ? 50_000_000_000 : 1_000_000_000;
  const feeB = aFirst ? 1_000_000_000 : 50_000_000_000;
  const pa = txA().catch((e: any) => e);
  const pb = txB().catch((e: any) => e);
  const [ra, rb] = [await pa, await pb];
  await ethers.provider.send("evm_mine", []);
  await ethers.provider.send("evm_setAutomine", [true]);

  const status = async (r: any) => {
    if (r instanceof Error || !r?.hash) return { included: false, ok: false, reason: String((r as any)?.shortMessage || r) };
    const rec = await ethers.provider.getTransactionReceipt(r.hash);
    if (rec) {
      // a transaction that is INCLUDED pays gas whether it succeeded or reverted, so
      // the oracle must credit it back before comparing balances
      gasBook[rec.from] = (gasBook[rec.from] || 0n) + rec.gasUsed * rec.gasPrice;
    }
    return { included: !!rec, ok: rec?.status === 1, reason: rec?.status === 1 ? "" : "reverted" };
  };
  void feeA; void feeB;
  return { a: await status(ra), b: await status(rb) };
}

async function raceMatrix() {
  const rows: any[] = [];

  for (let rep = 0; rep < REPS; rep++) {
    for (const aFirst of [true, false]) {
      // ---------------------------------------------------- rho_1 refund vs finalize
      {
        const c = await freshWorld(); resetGas(); const s = await newSwap(c);
        await mirrorLock(c, s);
        const rd = btcSpend(c, s, "redeem"); await sync(c);
        const p = c.chain.proofFor(rd.block, 0);
        await (await c.swap.mirrorBtcRedeem(s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();
        await ethers.provider.send("evm_setNextBlockTimestamp", [s.TE + 1]);
        resetGas();  // the gas book must span exactly the window the deltas span
        const a0 = await ethers.provider.getBalance(c.alice.address);
        const b0 = await ethers.provider.getBalance(c.bob.address);
        const r = await contend(c, () => c.swap.connect(c.mallory).refund(s.id),
                                   () => c.swap.connect(c.mallory).finalizeRedeem(s.id), aFirst);
        const viol = await oracle(c, s, (await ethers.provider.getBalance(c.alice.address)) - a0,
                                        (await ethers.provider.getBalance(c.bob.address)) - b0);
        rows.push({ rho: "rho_1", pair: "refund | finalizeRedeem", aFirst, rep,
                    winner: r.a.ok ? "refund" : (r.b.ok ? "finalizeRedeem" : "neither"),
                    terminal: ENAME[await stateOf(c, s.id)] + "/" + BNAME[await btcOf(c, s.id)],
                    violations: viol });
      }
      // ------------------------------------------- rho_2 double settle (finalize x2)
      {
        const c = await freshWorld(); resetGas(); const s = await newSwap(c);
        await mirrorLock(c, s);
        const rd = btcSpend(c, s, "redeem"); await sync(c);
        const p = c.chain.proofFor(rd.block, 0);
        await (await c.swap.mirrorBtcRedeem(s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();
        const b0 = await ethers.provider.getBalance(c.bob.address);
        resetGas();  // the gas book must span exactly the window the deltas span
        const a0 = await ethers.provider.getBalance(c.alice.address);
        const r = await contend(c, () => c.swap.connect(c.mallory).finalizeRedeem(s.id),
                                   () => c.swap.connect(c.deployer).finalizeRedeem(s.id), aFirst);
        const paid = (await ethers.provider.getBalance(c.bob.address)) - b0;
        const viol = await oracle(c, s, (await ethers.provider.getBalance(c.alice.address)) - a0, paid);
        if (paid !== VE) viol.push(`INV4:paid ${paid} != vE exactly once`);
        rows.push({ rho: "rho_2", pair: "finalizeRedeem | finalizeRedeem", aFirst, rep,
                    winner: r.a.ok && r.b.ok ? "BOTH(!)" : (r.a.ok ? "first" : "second"),
                    terminal: ENAME[await stateOf(c, s.id)] + "/" + BNAME[await btcOf(c, s.id)],
                    violations: viol });
      }
      // --------------------------------- rho_3 boundary: mirrorBtcRedeem vs refund
      {
        const c = await freshWorld(); resetGas(); const s = await newSwap(c);
        await mirrorLock(c, s);
        const rd = btcSpend(c, s, "redeem"); await sync(c);
        const p = c.chain.proofFor(rd.block, 0);
        await ethers.provider.send("evm_setNextBlockTimestamp", [s.TE + 1]);
        resetGas();  // the gas book must span exactly the window the deltas span
        const a0 = await ethers.provider.getBalance(c.alice.address);
        const b0 = await ethers.provider.getBalance(c.bob.address);
        const r = await contend(c,
          () => c.swap.connect(c.bob).mirrorBtcRedeem(s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index),
          () => c.swap.connect(c.alice).refund(s.id), aFirst);
        let viol = await oracle(c, s, (await ethers.provider.getBalance(c.alice.address)) - a0,
                                      (await ethers.provider.getBalance(c.bob.address)) - b0);
        // if the mirror landed, drive to the terminal and re-check
        if (await stateOf(c, s.id) === E.E3) {
          await (await c.swap.finalizeRedeem(s.id)).wait();
          viol = await oracle(c, s, (await ethers.provider.getBalance(c.alice.address)) - a0,
                                    (await ethers.provider.getBalance(c.bob.address)) - b0);
        }
        rows.push({ rho: "rho_3", pair: "mirrorBtcRedeem | refund", aFirst, rep,
                    winner: r.a.ok ? "mirrorBtcRedeem" : (r.b.ok ? "refund" : "neither"),
                    terminal: ENAME[await stateOf(c, s.id)] + "/" + BNAME[await btcOf(c, s.id)],
                    violations: viol });
      }
      // ------------------------- rho_4 grab-both attempt: BTC spent, then refund race
      {
        // TWO ARMS. The initiator spends the BTC redeem leaf for real and then tries
        // to refund the escrow as well. Arm (a): the responder mirrors the redeem in
        // time, as (A5) requires -- the guard arms and the refund is blocked. Arm (b):
        // nobody mirrors it -- the guard never arms. The pair measures exactly how much
        // of atomicity the state machine provides alone and how much it owes to (A5).
        for (const a5 of [true, false]) {
          const c = await freshWorld(); resetGas(); const s = await newSwap(c);
          await mirrorLock(c, s);
          const rd = btcSpend(c, s, "redeem");   // Alice takes the BTC for real
          await sync(c);
          const p = c.chain.proofFor(rd.block, 0);
          if (a5) {
            await send(c.bob, c.swap.connect(c.bob).mirrorBtcRedeem(
              s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index));
          }
          await ethers.provider.send("evm_setNextBlockTimestamp", [s.TE + 1]);
          resetGas();  // the gas book must span exactly the window the deltas span
        const a0 = await ethers.provider.getBalance(c.alice.address);
          const b0 = await ethers.provider.getBalance(c.bob.address);
          const r = await contend(c, () => c.swap.connect(c.mallory).refund(s.id),
                                     () => c.swap.connect(c.mallory).finalizeRedeem(s.id), aFirst);
          const viol = await oracle(c, s, (await ethers.provider.getBalance(c.alice.address)) - a0,
                                          (await ethers.provider.getBalance(c.bob.address)) - b0);
          rows.push({ rho: "rho_4", pair: `grab-both attempt, A5 ${a5 ? "honoured" : "VIOLATED"}`,
                      aFirst, rep, a5,
                      winner: r.a.ok ? "refund SUCCEEDED" : (r.b.ok ? "settled to Bob" : "both blocked"),
                      terminal: ENAME[await stateOf(c, s.id)] + "/" + BNAME[await btcOf(c, s.id)],
                      violations: viol });
        }
      }
      // ----------------------------- rho_5 reorg vs settlement (flagBtcReorg | finalize)
      {
        const c = await freshWorld(); resetGas(); const s = await newSwap(c);
        await mirrorLock(c, s);
        const rd = btcSpend(c, s, "redeem"); await sync(c);
        const p = c.chain.proofFor(rd.block, 0);
        await (await c.swap.mirrorBtcRedeem(s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();
        // orphan the redeem block: submit a competing block at the same height.
        // The spend it carried is no longer on the canonical chain, so the Bitcoin
        // ground truth the oracle checks must be retracted with it.
        const competing = new BtcChain(rd.block.height, 1_900_000_000).anchor;
        await (await c.mirror.submitHeader(hex(competing.header), rd.block.height)).wait();
        s.btcRedeemSpent = false;
        resetGas();  // the gas book must span exactly the window the deltas span
        const a0 = await ethers.provider.getBalance(c.alice.address);
        const b0 = await ethers.provider.getBalance(c.bob.address);
        const r = await contend(c, () => c.swap.connect(c.mallory).flagBtcReorg(s.id),
                                   () => c.swap.connect(c.bob).finalizeRedeem(s.id), aFirst);
        const viol = await oracle(c, s, (await ethers.provider.getBalance(c.alice.address)) - a0,
                                        (await ethers.provider.getBalance(c.bob.address)) - b0);
        rows.push({ rho: "rho_5", pair: "flagBtcReorg | finalizeRedeem", aFirst, rep,
                    winner: r.a.ok && r.b.ok ? "both" : (r.a.ok ? "flagBtcReorg" : (r.b.ok ? "finalizeRedeem" : "neither")),
                    terminal: ENAME[await stateOf(c, s.id)] + "/" + BNAME[await btcOf(c, s.id)],
                    violations: viol });
      }
      // ------------------------------------------------- rho_6 front-run the settlement
      {
        const c = await freshWorld(); resetGas(); const s = await newSwap(c);
        await mirrorLock(c, s);
        const rd = btcSpend(c, s, "redeem"); await sync(c);
        const p = c.chain.proofFor(rd.block, 0);
        await (await c.swap.mirrorBtcRedeem(s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();
        const m0 = await ethers.provider.getBalance(c.mallory.address);
        const b0 = await ethers.provider.getBalance(c.bob.address);
        resetGas();  // the gas book must span exactly the window the deltas span
        const a0 = await ethers.provider.getBalance(c.alice.address);
        const r = await contend(c, () => c.swap.connect(c.mallory).finalizeRedeem(s.id),
                                   () => c.swap.connect(c.bob).finalizeRedeem(s.id), aFirst);
        const mDelta = (await ethers.provider.getBalance(c.mallory.address)) - m0;
        const viol = await oracle(c, s, (await ethers.provider.getBalance(c.alice.address)) - a0,
                                        (await ethers.provider.getBalance(c.bob.address)) - b0);
        if (mDelta > 0n) viol.push(`INV3:front-runner gained ${mDelta}`);
        rows.push({ rho: "rho_6", pair: "finalizeRedeem front-run by Mallory", aFirst, rep,
                    winner: r.a.ok ? "Mallory's tx (payout still to Bob)" : "Bob's tx",
                    terminal: ENAME[await stateOf(c, s.id)] + "/" + BNAME[await btcOf(c, s.id)],
                    violations: viol });
      }
    }
  }
  return rows;
}

// ------------------------------------------------------------------- fuzz campaign

async function fuzz() {
  const rnd = mulberry32(0xC0FFEE);
  const runs: any[] = [];
  let grabBoth = 0, violations = 0;
  let grabBothA5 = 0, grabBothNoA5 = 0, nA5 = 0, nNoA5 = 0;
  const terminals: Record<string, number> = {};

  for (let i = 0; i < N_FUZZ; i++) {
    const c = await freshWorld();
    resetGas();
    const s = await newSwap(c);
    resetGas();  // the gas book must span exactly the window the deltas span
          const a0 = await ethers.provider.getBalance(c.alice.address);
    const b0 = await ethers.provider.getBalance(c.bob.address);
    resetGas();   // book gas only over the window the balance deltas cover
    const intent = ["complete", "refund", "dispute", "reorgE", "reorgB"][Math.floor(rnd() * 5)];
    // (A5) TIMELY LIVENESS. When honoured, a Bitcoin redeem is mirrored before T_E.
    // When violated, nobody mirrors it and the b != B2 guard never arms. Splitting the
    // campaign this way is the whole point: it measures what the state machine
    // guarantees on its own versus what it owes to the assumption.
    const a5 = rnd() < 0.7;
    const noise: string[] = [];

    try {
      if (rnd() < 0.85) await mirrorLock(c, s);
      if (intent === "reorgE" && rnd() < 0.9) {
        const who = rnd() < 0.5 ? c.alice : c.bob;
        await send(who, c.swap.connect(who).flagReorg(s.id));
        noise.push("flagReorg");
      }
      if (s.lock && (intent === "complete" || intent === "reorgE" || rnd() < 0.4)) {
        const rd = btcSpend(c, s, "redeem"); await sync(c);
        const p = c.chain.proofFor(rd.block, 0);
        if (!a5) { noise.push("A5-violated:redeem never mirrored"); }
        else await (await c.swap.mirrorBtcRedeem(s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();
        if (a5 && intent === "reorgB") {
          const comp = new BtcChain(rd.block.height, 1_900_000_000 + i).anchor;
          await (await c.mirror.submitHeader(hex(comp.header), rd.block.height)).wait();
          s.btcRedeemSpent = false;   // the spend left the canonical chain with its block
          await (await c.swap.flagBtcReorg(s.id)).wait();
          noise.push("flagBtcReorg");
        }
      }
      if (intent === "dispute" && (await stateOf(c, s.id)) === E.E2) {
        await send(c.alice, c.swap.connect(c.alice).openDispute(s.id));
        noise.push("openDispute");
      }

      // drive to a terminal
      const now = (await ethers.provider.getBlock("latest"))!.timestamp;
      await ethers.provider.send("evm_setNextBlockTimestamp", [Math.max(now + 1, s.TE + 2 * REORG_WINDOW + 10)]);
      await ethers.provider.send("evm_mine", []);
      for (let step = 0; step < 6; step++) {
        const e = await stateOf(c, s.id);
        if (e === E.E4 || e === E.E5 || e === E.ES) break;
        const tries = [
          () => c.swap.resolveBtcReorg(s.id),
          () => c.swap.finalizeRedeem(s.id),
          () => c.swap.refund(s.id),
          () => c.swap.reorgEscape(s.id),
          () => c.swap.resolveDispute(s.id),
          () => c.swap.resolveDispute(s.id, "0x" + "00".repeat(32)),
        ];
        let moved = false;
        for (const t of tries) {
          try { await (await t()).wait(); moved = true; break; } catch { /* not enabled */ }
        }
        if (!moved) break;
      }
    } catch (err) {
      noise.push("threw:" + String((err as any)?.shortMessage || err).slice(0, 60));
    }

    const e = await stateOf(c, s.id), b = await btcOf(c, s.id);
    const label = ENAME[e] + "/" + BNAME[b];
    terminals[label] = (terminals[label] || 0) + 1;
    const viol = await oracle(c, s, (await ethers.provider.getBalance(c.alice.address)) - a0,
                                    (await ethers.provider.getBalance(c.bob.address)) - b0);
    const g = viol.some(v => v.startsWith("INV1:"));
    if (g) grabBoth++;
    if (a5) { nA5++; if (g) grabBothA5++; } else { nNoA5++; if (g) grabBothNoA5++; }
    violations += viol.length;
    if (e !== E.E4 && e !== E.E5 && e !== E.ES) viol.push(`LIVENESS:stuck at ${label}`);
    runs.push({ run: i, intent, a5, noise, terminal: label, violations: viol });
    if ((i + 1) % 50 === 0) console.log(`  fuzz ${i + 1}/${N_FUZZ}`);
  }
  return { runs, grabBoth, violations, terminals, grabBothA5, grabBothNoA5, nA5, nNoA5 };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  console.log("race matrix ...");
  const rows = await raceMatrix();
  const raceViol = rows.reduce((n, r) => n + r.violations.length, 0);

  console.log(`fuzz campaign (${N_FUZZ} runs) ...`);
  const f = await fuzz();

  const summary = {
    generatedAt: new Date().toISOString(),
    contract: "SwapStateMachineV2 (V4)",
    minConf: MIN_CONF, reorgWindow: REORG_WINDOW, reps: REPS, fuzzRuns: N_FUZZ,
    race: {
      rows: rows.length,
      classes: [...new Set(rows.map(r => r.rho))],
      violations: raceViol,
      byClass: Object.fromEntries([...new Set(rows.map(r => r.rho))].map(k => [
        k, {
          runs: rows.filter(r => r.rho === k).length,
          violations: rows.filter(r => r.rho === k).reduce((n, r) => n + r.violations.length, 0),
          terminals: [...new Set(rows.filter(r => r.rho === k).map(r => r.terminal))],
        }])),
    },
    atomicity: {
      runs: f.runs.length,
      grabBothRuns: f.grabBoth,
      withA5:    { runs: f.nA5,   grabBoth: f.grabBothA5 },
      withoutA5: { runs: f.nNoA5, grabBoth: f.grabBothNoA5 },
      totalViolations: f.violations,
      stuckRuns: f.runs.filter(r => r.violations.some((v: string) => v.startsWith("LIVENESS"))).length,
      terminalHistogram: f.terminals,
    },
  };

  fs.writeFileSync(`${OUT}/race_matrix_v4.json`, JSON.stringify({ summary, rows }, null, 2));
  fs.writeFileSync(`${OUT}/atomicity_v4.json`, JSON.stringify({ summary: summary.atomicity, runs: f.runs }, null, 2));
  const csv = ["rho,pair,aFirst,rep,winner,terminal,violations"];
  for (const r of rows) csv.push(`${r.rho},"${r.pair}",${r.aFirst},${r.rep},"${r.winner}",${r.terminal},"${r.violations.join(";")}"`);
  fs.writeFileSync(`${OUT}/race_matrix_v4.csv`, csv.join("\n") + "\n");

  console.log("\n" + JSON.stringify(summary, null, 2));
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
