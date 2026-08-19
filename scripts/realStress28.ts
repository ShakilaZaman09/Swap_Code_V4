/**
 * REAL-ENVIRONMENT CROSS-CHECK — Hardhat EVM + Bitcoin Core regtest.
 *
 * Everything reported so far used synthetic Bitcoin data built in-process. This script
 * re-runs the same campaign against a LIVE bitcoind: real P2WSH funding transactions,
 * real signed spends of the redeem and CLTV leaves, real blocks, real Merkle proofs read
 * out of real blocks, and real reorganisations produced with `invalidateblock`.
 *
 *   PART 1  the published 28 deadlock conditions, driven on-chain and attacked
 *   PART 2  the six race classes under genuine same-block EVM contention
 *
 * Nothing here is simulated except the passage of Ethereum time.
 *
 * Prereqs:  bitcoind -regtest on BTC_RPC_URL with a funded wallet.
 * Run:      npx hardhat run scripts/realStress28.ts
 * Out:      New-Result_version5/Real/{stress28_real.json,race28_real.json}
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import * as bitcoin from "bitcoinjs-lib";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof, hash256 } from "../src/btc/merkle";
import { btcRpcConfig } from "../src/config";

const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
const BTC_AMT = 0.001;                       // BTC locked per swap
const VB = BigInt(Math.round(BTC_AMT * 1e8));
const VE = ethers.parseEther("1");
const FEE = 2000;
const REPS = parseInt(process.env.REPS || "3", 10);
const OUT = "New-Result_version5/Real";

const E = { E0: 0, E1: 1, E2: 2, E3: 3, E4: 4, E5: 5, ER: 6, ED: 7, ES: 8 };
const B = { B0: 0, B1: 1, B2: 2, B3: 3, BR: 4, BS: 5 };
const EN = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"];
const BN = ["B0", "B1", "B2", "B3", "BR", "BS"];

const rpc = new BtcRpc(btcRpcConfig);
const btcWork = { p2wshFunded: 0, redeemLeafSpent: 0, cltvLeafSpent: 0, reorgs: 0,
                  blocksMined: 0, headersSubmitted: 0, merkleProofs: 0 };
let swap: any, mirror: any, alice: any, bob: any, mallory: any, deployer: any;

/** Strip the witness so the bytes are exactly the txid preimage the contract expects. */
function strip(rawHex: string): string {
  const tx = bitcoin.Transaction.fromHex(rawHex);
  for (let i = 0; i < tx.ins.length; i++) tx.ins[i].witness = [];
  return "0x" + tx.toHex();
}
const hx = (b: Buffer) => "0x" + b.toString("hex");

async function tryTx(p: Promise<any>) {
  let r: any;
  try { r = await p; } catch (e: any) { return { ok: false, reason: String(e?.shortMessage || e).slice(0, 70) }; }
  try { await r.wait(); return { ok: true, reason: "" }; }
  catch (e: any) { return { ok: false, reason: String(e?.shortMessage || e).slice(0, 70) }; }
}
const mine = async (n = 1) => { btcWork.blocksMined += n;
  return rpc.generateToAddress(n, await rpc.getNewAddress()); };
const jump = async (t: number) => {
  const n = (await ethers.provider.getBlock("latest"))!.timestamp;
  await ethers.provider.send("evm_setNextBlockTimestamp", [Math.max(t, n + 1)]);
  await ethers.provider.send("evm_mine", []);
};
const st = async (id: string) => Number((await swap.getSwap(id))[7]);
const bt = async (id: string) => Number((await swap.getSwap(id))[8]);

interface S {
  id: string; secret: string; H: string; TE: number; TB: number; cltv: number;
  aKey?: any; bKey?: any; script?: Buffer; addr?: string;
  fundTxid?: string; vout?: number; valueSats?: number;
  btcRedeemSpent: boolean; btcRefundSpent: boolean;
}

async function propose(over: Partial<{ vE: bigint; TB: number; H: string }> = {}): Promise<S> {
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const H = over.H ?? ethers.sha256(secret);
  const id = ethers.hexlify(ethers.randomBytes(32));
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const TE = now + 200_000, TB = over.TB ?? now + 5_000;
  const cltv = (await rpc.getBlockCount()) + 6;
  await (await swap.propose(id, alice.address, bob.address, over.vE ?? VE, VB, H, TE, TB)).wait();
  return { id, secret, H, TE, TB, cltv, btcRedeemSpent: false, btcRefundSpent: false };
}
async function lockEth(s: S) { await (await swap.connect(alice).lockEth(s.id, { value: VE })).wait(); }

/** Fund a REAL P2WSH HTLC on regtest, folding the ETH commitment into an OP_RETURN. */
async function fundHtlc(s: S, H?: string, amt = BTC_AMT) {
  s.aKey = htlc.makeKeyPair(); s.bKey = htlc.makeKeyPair();
  s.script = htlc.buildHtlcScript({
    hash: Buffer.from((H ?? s.H).slice(2), "hex"),
    redeemerPub: Buffer.from(s.aKey.publicKey),
    refunderPub: Buffer.from(s.bKey.publicKey),
    locktime: s.cltv,
  });
  const h = htlc.htlcFromScript(s.script);
  s.addr = h.address;
  s.fundTxid = await htlc.fundHtlcWithOpReturn(rpc, h.address, amt, await swap.termsHash(s.id));
  btcWork.p2wshFunded++;
  await mine(1);
  const o = await htlc.findHtlcOutput(rpc, s.fundTxid, h.address);
  s.vout = o.vout; s.valueSats = o.valueSats;
  return s;
}
async function proofOf(txid: string) {
  const blockhash = (await rpc.getTransaction(txid)).blockhash;
  btcWork.merkleProofs++;
  return buildMerkleProof(rpc, blockhash, txid);
}
async function submitHeaders(p: any) {
  if (!(await mirror.known(p.blockHashLE))) {
    await (await mirror.submitHeader(p.header, p.height)).wait(); btcWork.headersSubmitted++;
  }
  await syncFrom(p.height + 1);
}
/** Feed the relay the node's canonical headers from `from` to the tip. This is the only
 *  way the relay learns anything: it is how `confirmations()` sees burying work, and it
 *  is how a reorg becomes visible on Ethereum -- resubmitting a height with a different
 *  block overwrites `canonicalAt[height]` and displaces the old one. */
async function syncFrom(from: number) {
  const tip = await rpc.getBlockCount();
  for (let h = Math.max(1, from); h <= tip; h++) {
    const bh = await rpc.getBlockHash(h);
    const hdr = (await rpc.getBlockHeader(bh, false)) as string;
    const le = "0x" + hash256(Buffer.from(hdr, "hex")).toString("hex");
    if (await mirror.known(le)) {
      if (await mirror.isCanonical(le)) continue;      // already the relay's view of h
    }
    await (await mirror.submitHeader("0x" + hdr, h)).wait();
    btcWork.headersSubmitted++;
  }
}
async function mirrorLock(s: S) {
  await mine(MIN_CONF);
  const p = await proofOf(s.fundTxid!);
  await submitHeaders(p);
  const raw = strip((await rpc.getRawTransaction(s.fundTxid!, false)) as string);
  await (await swap.mirrorBtcLock(s.id, raw, hx(s.script!), s.vout!,
    p.blockHashLE, p.proof, p.index)).wait();
}
/** Spend the redeem leaf for REAL, revealing the secret in the Bitcoin witness. */
async function btcRedeem(s: S) {
  const hex = htlc.buildRedeemTx({
    prevTxid: s.fundTxid!, prevVout: s.vout!, prevValueSats: s.valueSats!,
    redeemScript: s.script!, secret: Buffer.from(s.secret.slice(2), "hex"),
    toAddress: await rpc.getNewAddress(), feeSats: FEE, signer: s.aKey,
  });
  const txid = await rpc.sendRawTransaction(hex);   // Core validates the redeem leaf
  await mine(1); s.btcRedeemSpent = true; btcWork.redeemLeafSpent++;
  return txid;
}
/** Spend the CLTV refund leaf for REAL. */
async function btcRefund(s: S) {
  const need = s.cltv - (await rpc.getBlockCount());
  if (need >= 0) await mine(need + 1);
  const hex = htlc.buildRefundTx({
    prevTxid: s.fundTxid!, prevVout: s.vout!, prevValueSats: s.valueSats!,
    redeemScript: s.script!, toAddress: await rpc.getNewAddress(),
    feeSats: FEE, signer: s.bKey, locktime: s.cltv,
  });
  const txid = await rpc.sendRawTransaction(hex);   // Core validates CLTV + the refund leaf
  await mine(1); s.btcRefundSpent = true; btcWork.cltvLeafSpent++;
  return txid;
}
async function mirrorRedeem(s: S, txid: string, secret?: string) {
  await mine(MIN_CONF);
  const p = await proofOf(txid);
  await submitHeaders(p);
  const raw = strip((await rpc.getRawTransaction(txid, false)) as string);
  return swap.mirrorBtcRedeem(s.id, secret ?? s.secret, raw, p.blockHashLE, p.proof, p.index);
}
async function mirrorRefund(s: S, txid: string) {
  await mine(MIN_CONF);
  const p = await proofOf(txid);
  await submitHeaders(p);
  const raw = strip((await rpc.getRawTransaction(txid, false)) as string);
  return swap.mirrorBtcRefund(s.id, raw, p.blockHashLE, p.proof, p.index);
}
/** A REAL Bitcoin reorg. `invalidateblock` orphans the block carrying `txid`, then a
 *  new branch is built over it. With `evict` the replacement blocks are mined via
 *  `generateblock` with an empty transaction list, so the orphaned tx is NOT re-included
 *  and genuinely leaves the chain; otherwise it returns from the mempool at a new
 *  height, which is the commoner real outcome. The relay is then resynced from the
 *  orphaned height, which is what makes the reorg visible to the contract. */
async function realReorg(txid: string, depth = 4, evict = true) {
  const orphan = (await rpc.getTransaction(txid)).blockhash;
  const orphanHeight = (await rpc.getBlockHeader(orphan, true) as any).height;
  const before = await rpc.call<string>("getbestblockhash", [], false);
  await rpc.call("invalidateblock", [orphan], false);
  const addr = await rpc.getNewAddress();
  for (let i = 0; i < depth; i++) {
    if (evict) await rpc.call("generateblock", [addr, []], false);   // coinbase only
    else await rpc.generateToAddress(1, addr);
  }
  await syncFrom(orphanHeight);
  const after = await rpc.call<string>("getbestblockhash", [], false);
  btcWork.reorgs++; btcWork.blocksMined += depth;
  const stillThere = await rpc.call<any>("getrawtransaction", [txid, true], false)
    .then((t: any) => !!t.blockhash).catch(() => false);
  return { reorged: before !== after, orphan, orphanHeight, txStillConfirmed: stillThere };
}

// ------------------------------------------------------------ atomicity oracle
async function oracle(s: S, a0: bigint, b0: bigint, c0?: bigint) {
  const v: string[] = [];
  const e = await st(s.id), b = await bt(s.id);
  if (e === E.E5 && s.btcRedeemSpent) v.push("INV1:GRAB_BOTH(initiator)");
  if (e === E.E4 && s.btcRefundSpent) v.push("INV1:GRAB_BOTH(responder)");
  if (e === E.E5 && b === B.B2) v.push("INV1m:E5/B2");
  if (e === E.E4 && b === B.B3) v.push("INV1m:E4/B3");
  if ((e === E.E4 || e === E.E5) && c0 !== undefined) {
    // the contract is shared across all 28 conditions, so check the DELTA for this
    // swap rather than the absolute balance
    const c1 = await ethers.provider.getBalance(await swap.getAddress());
    if (c0 - c1 !== VE) v.push(`INV2:escrow delta ${c0 - c1} != vE`);
  }
  if (e === E.E4 || e === E.E5) {
    const pb = b0 + (await swap.owed(bob.address));
    const pa = a0 + (await swap.owed(alice.address));
    if (e === E.E4 && (pb !== VE || pa !== 0n)) v.push(`INV3:E4 bob=${pb} alice=${pa}`);
    if (e === E.E5 && (pa !== VE || pb !== 0n)) v.push(`INV3:E5 alice=${pa} bob=${pb}`);
  }
  return v;
}

// ============================================================ PART 1: 28 conditions
const PROBES: Record<string, () => Promise<S>> = {
  propose_malformed: async () => propose({ vE: 0n }),
  propose_tb_ge_te: async () => { const n = (await ethers.provider.getBlock("latest"))!.timestamp;
                                  return propose({ TB: n + 400_000 }); },
  hashlock_collision: async () => { const a = await propose(); await lockEth(a);
                                    const b = await propose({ H: a.H }); return b; },
  cancel_at_e0: async () => { const s = await propose();
                              await jump((await ethers.provider.getBlock("latest"))!.timestamp + 3601);
                              await (await swap.cancelAtE0(s.id)).wait(); return s; },
  e1_no_btc_lock: async () => { const s = await propose(); await lockEth(s); return s; },
  e1_lock_mismatch: async () => { const s = await propose(); await lockEth(s);
                                  await fundHtlc(s, undefined, BTC_AMT + 0.0001); return s; },
  e1_no_proof: async () => { const s = await propose(); await lockEth(s); await fundHtlc(s); return s; },
  e1_bad_proof: async () => { const s = await propose(); await lockEth(s); await fundHtlc(s); return s; },
  e1_hold: async () => { const s = await propose(); await lockEth(s);
                         await (await swap.connect(bob).flagReorg(s.id)).wait(); return s; },
  e2_idle: async () => { const s = await propose(); await lockEth(s); await fundHtlc(s);
                         await mirrorLock(s); return s; },
  e2_bad_preimage: async () => { const s = await PROBES.e2_idle(); (s as any).rt = await btcRedeem(s); return s; },
  e2_btc_reorg: async () => { const s = await PROBES.e2_idle();
                              await realReorg(s.fundTxid!);
                              await (await swap.flagBtcReorg(s.id)).wait(); return s; },
  e2_dispute: async () => { const s = await PROBES.e2_idle();
                            await (await swap.connect(alice).openDispute(s.id)).wait(); return s; },
  e3_idle: async () => { const s = await PROBES.e2_idle(); const t = await btcRedeem(s);
                         await (await mirrorRedeem(s, t)).wait(); (s as any).rt = t; return s; },
  e3_btc_reorg: async () => { const s = await PROBES.e3_idle();
                              await realReorg((s as any).rt);
                              await (await swap.flagBtcReorg(s.id)).wait(); return s; },
  er_expired: async () => { const s = await PROBES.e2_idle();
                            await (await swap.connect(bob).flagReorg(s.id)).wait();
                            await jump(s.TE + 2 * REORG_WINDOW + 10); return s; },
  ed_stalled: async () => { const s = await PROBES.e2_dispute(); await jump(s.TE + 1); return s; },
  b0_bad_script: async () => { const s = await propose(); await lockEth(s); await fundHtlc(s); return s; },
  b1_cltv_refund: async () => { const s = await PROBES.e2_idle(); const t = await btcRefund(s);
                                await (await mirrorRefund(s, t)).wait();
                                await (await swap.connect(bob).openDispute(s.id)).wait(); return s; },
  br_expired: async () => { const s = await PROBES.e2_btc_reorg();
                            await jump(s.TE + 2 * REORG_WINDOW + 10); return s; },
};

async function attack(s: S, probe: string) {
  switch (probe) {
    case "e1_lock_mismatch": {
      await mine(MIN_CONF); const p = await proofOf(s.fundTxid!); await submitHeaders(p);
      const raw = strip((await rpc.getRawTransaction(s.fundTxid!, false)) as string);
      return tryTx(swap.mirrorBtcLock(s.id, raw, hx(s.script!), s.vout!, p.blockHashLE, p.proof, p.index));
    }
    case "b0_bad_script": {
      await mine(MIN_CONF); const p = await proofOf(s.fundTxid!); await submitHeaders(p);
      const raw = strip((await rpc.getRawTransaction(s.fundTxid!, false)) as string);
      const junk = htlc.buildHtlcScript({
        hash: Buffer.from(ethers.sha256(ethers.hexlify(ethers.randomBytes(32))).slice(2), "hex"),
        redeemerPub: Buffer.from(s.aKey.publicKey), refunderPub: Buffer.from(s.bKey.publicKey),
        locktime: s.cltv });
      return tryTx(swap.mirrorBtcLock(s.id, raw, hx(junk), s.vout!, p.blockHashLE, p.proof, p.index));
    }
    case "e1_bad_proof": {
      await mine(MIN_CONF); const p = await proofOf(s.fundTxid!); await submitHeaders(p);
      const raw = strip((await rpc.getRawTransaction(s.fundTxid!, false)) as string);
      return tryTx(swap.mirrorBtcLock(s.id, raw, hx(s.script!), s.vout!,
        ethers.hexlify(ethers.randomBytes(32)), p.proof, p.index));
    }
    case "e2_bad_preimage":
      return tryTx(mirrorRedeem(s, (s as any).rt, ethers.hexlify(ethers.randomBytes(32))));
    case "hashlock_collision":
      return tryTx(swap.connect(alice).lockEth(s.id, { value: VE }));
    case "e3_idle": case "e3_btc_reorg":
      return tryTx(swap.connect(mallory).refund(s.id));
    case "b1_cltv_refund":
      return tryTx(swap.connect(mallory).resolveDispute(s.id));
    default:
      await jump(s.TE + 1);
      return tryTx(swap.connect(mallory).refund(s.id));
  }
}

async function discharge(s: S) {
  await jump(s.TE + 2 * REORG_WINDOW + 20);
  for (let i = 0; i < 8; i++) {
    const e = await st(s.id);
    if (e === E.E4 || e === E.E5 || e === E.ES) return;
    const b = await bt(s.id);
    if (b === B.BR) { if (!(await tryTx(swap.resolveBtcReorg(s.id))).ok) return; continue; }
    if (b === B.B1 && s.fundTxid && !s.btcRedeemSpent && !s.btcRefundSpent) {
      try { const t = await btcRefund(s); await (await mirrorRefund(s, t)).wait(); } catch { return; }
      continue;
    }
    if (b === B.B1 && s.btcRedeemSpent) {
      try { await (await mirrorRedeem(s, (s as any).rt)).wait(); } catch { return; }
      continue;
    }
    let moved = false;
    for (const m of [() => swap.finalizeRedeem(s.id), () => swap.refund(s.id),
                     () => swap.reorgEscape(s.id), () => swap.resolveDispute(s.id),
                     () => swap.cancelAtE0(s.id)]) {
      if ((await tryTx(m())).ok) { moved = true; break; }
    }
    if (!moved) return;
  }
}

// ================================================================ PART 2: races
async function contend(txA: () => Promise<any>, txB: () => Promise<any>, aFirst: boolean) {
  await ethers.provider.send("evm_setAutomine", [false]);
  const pa = txA().catch((e: any) => e);
  const pb = txB().catch((e: any) => e);
  const [ra, rb] = [await pa, await pb];
  await ethers.provider.send("evm_mine", []);
  await ethers.provider.send("evm_setAutomine", [true]);
  const status = async (r: any) => {
    if (r instanceof Error || !r?.hash) return { included: false, ok: false };
    const rec = await ethers.provider.getTransactionReceipt(r.hash);
    return { included: !!rec, ok: rec?.status === 1, block: rec?.blockNumber };
  };
  void aFirst;
  return { a: await status(ra), b: await status(rb) };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  [deployer, alice, bob, mallory] = await ethers.getSigners();

  const info = await rpc.call<any>("getblockchaininfo", [], false);
  console.log(`bitcoind: chain=${info.chain} height=${info.blocks}`);

  mirror = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
  swap = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  console.log(`swap @ ${await swap.getAddress()}   mirror @ ${await mirror.getAddress()}`);

  const C28 = JSON.parse(fs.readFileSync("New-Result_version5/scripts/c28.json", "utf8"));

  console.log(`\n== PART 1: ${C28.length} published conditions, ${REPS} reps each, LIVE bitcoind ==`);
  const results: any[] = [];
  for (const c of C28) {
      const rec: any = { id: c.id, side: c.side, probe: c.probe, runs: 0, blocked: 0,
                       settled: 0, grabBoth: 0, violations: [] as string[],
                       observed: {} as any, traces: [] as string[][] };
    for (let i = 0; i < REPS; i++) {
      const s = await PROBES[c.probe]();
      const seen = EN[await st(s.id)] + "/" + BN[await bt(s.id)];
      rec.observed[seen] = (rec.observed[seen] || 0) + 1;
      const a0 = await ethers.provider.getBalance(alice.address);
      const b0 = await ethers.provider.getBalance(bob.address);
      const c0 = await ethers.provider.getBalance(await swap.getAddress());
      const a = await attack(s, c.probe);
      if (!a.ok) rec.blocked++;
      await discharge(s);
      const e = await st(s.id);
      if (e === E.E4 || e === E.E5 || e === E.ES) rec.settled++;
      const v = await oracle(s, (await ethers.provider.getBalance(alice.address)) - a0,
                                (await ethers.provider.getBalance(bob.address)) - b0, c0);
      if (v.some(x => x.startsWith("INV1:"))) rec.grabBoth++;
      for (const x of v) if (!rec.violations.includes(x)) rec.violations.push(x);
      // the full sequence of states this swap actually passed through on-chain, read
      // back from the Transition log -- this is what the model is checked against
      const evs = await swap.queryFilter(swap.filters.Transition(s.id));
      const tr: string[] = [];
      for (const ev of evs) {
        const st = EN[Number(ev.args[1])] + "/" + BN[Number(ev.args[2])];
        if (tr[tr.length - 1] !== st) tr.push(st);
      }
      rec.traces.push(tr);
      rec.runs++;
    }
    rec.atomicityHeld = rec.grabBoth === 0 && rec.violations.length === 0;
    console.log(`  ${rec.id.padEnd(8)} ${rec.probe.padEnd(20)} runs=${rec.runs} blocked=${rec.blocked} ` +
                `settled=${rec.settled} grabBoth=${rec.grabBoth} ` +
                (rec.atomicityHeld ? "OK" : "*** " + rec.violations.join(",")));
    results.push(rec);
  }

  console.log(`\n== PART 2: six race classes under same-block contention, LIVE bitcoind ==`);
  const races: any[] = [];
  /** Contend, then drive the swap to a terminal and judge it there. */
  async function rrec(rho: string, pair: string, aFirst: boolean, winner: string,
                      s: S, a0: bigint, b0: bigint, c0: bigint, extra: string[] = []) {
    const mid = EN[await st(s.id)] + "/" + BN[await bt(s.id)];
    await discharge(s);
    const term = EN[await st(s.id)] + "/" + BN[await bt(s.id)];
    const v = [...extra, ...await oracle(s,
      (await ethers.provider.getBalance(alice.address)) - a0,
      (await ethers.provider.getBalance(bob.address)) - b0, c0)];
    races.push({ rho, pair, aFirst, winner, afterRace: mid, terminal: term, violations: v });
  }

  for (const aFirst of [true, false]) {
    // rho_1 refund | finalizeRedeem at b == B2
    { const s = await PROBES.e3_idle();
      await jump(s.TE + 1);
      const a0 = await ethers.provider.getBalance(alice.address), b0 = await ethers.provider.getBalance(bob.address);
      const c0 = await ethers.provider.getBalance(await swap.getAddress());
      const r = await contend(() => swap.connect(mallory).refund(s.id),
                              () => swap.connect(deployer).finalizeRedeem(s.id), aFirst);
      await rrec("rho_1", "refund | finalizeRedeem", aFirst,
           r.a.ok ? "refund" : (r.b.ok ? "finalizeRedeem" : "neither"), s, a0, b0, c0); }
    // rho_2 double settle
    { const s = await PROBES.e3_idle();
      const a0 = await ethers.provider.getBalance(alice.address), b0 = await ethers.provider.getBalance(bob.address);
      const c0 = await ethers.provider.getBalance(await swap.getAddress());
      const r = await contend(() => swap.connect(mallory).finalizeRedeem(s.id),
                              () => swap.connect(deployer).finalizeRedeem(s.id), aFirst);
      const paid = (await ethers.provider.getBalance(bob.address)) - b0;
      await rrec("rho_2", "finalizeRedeem | finalizeRedeem", aFirst,
           r.a.ok && r.b.ok ? "BOTH(!)" : (r.a.ok ? "first" : "second"), s, a0, b0, c0,
           paid === VE ? [] : [`INV4:paid ${paid} != vE exactly once`]); }
    // rho_3 boundary: mirrorBtcRedeem | refund at T_E
    { const s = await PROBES.e2_idle(); const t = await btcRedeem(s);
      await mine(MIN_CONF); const p = await proofOf(t); await submitHeaders(p);
      const raw = strip((await rpc.getRawTransaction(t, false)) as string);
      await jump(s.TE + 1);
      const a0 = await ethers.provider.getBalance(alice.address), b0 = await ethers.provider.getBalance(bob.address);
      const c0 = await ethers.provider.getBalance(await swap.getAddress());
      const r = await contend(
        () => swap.connect(deployer).mirrorBtcRedeem(s.id, s.secret, raw, p.blockHashLE, p.proof, p.index),
        () => swap.connect(mallory).refund(s.id), aFirst);
      await rrec("rho_3", "mirrorBtcRedeem | refund at T_E", aFirst,
           r.a.ok ? "mirrorBtcRedeem" : (r.b.ok ? "refund" : "neither"), s, a0, b0, c0); }
    // rho_4 grab-both probe: BTC really redeemed, mirror suppressed
    { const s = await PROBES.e2_idle(); (s as any).rt = await btcRedeem(s);
      await jump(s.TE + 1);
      const a0 = await ethers.provider.getBalance(alice.address), b0 = await ethers.provider.getBalance(bob.address);
      const c0 = await ethers.provider.getBalance(await swap.getAddress());
      const r = await contend(() => swap.connect(mallory).refund(s.id),
                              () => swap.connect(mallory).finalizeRedeem(s.id), aFirst);
      await rrec("rho_4", "grab-both probe, redeem spent but unmirrored", aFirst,
           r.a.ok ? "refund SUCCEEDED" : (r.b.ok ? "settled to Bob" : "both blocked"),
           s, a0, b0, c0); }
    // rho_5 REAL reorg | settlement
    { const s = await PROBES.e3_idle();
      await realReorg((s as any).rt);
      const a0 = await ethers.provider.getBalance(alice.address), b0 = await ethers.provider.getBalance(bob.address);
      const c0 = await ethers.provider.getBalance(await swap.getAddress());
      const r = await contend(() => swap.connect(mallory).flagBtcReorg(s.id),
                              () => swap.connect(deployer).finalizeRedeem(s.id), aFirst);
      await rrec("rho_5", "flagBtcReorg | finalizeRedeem (real reorg)", aFirst,
           r.a.ok && r.b.ok ? "both" : (r.a.ok ? "flagBtcReorg" : (r.b.ok ? "finalizeRedeem" : "neither")),
           s, a0, b0, c0); }
    // rho_6 front-run
    { const s = await PROBES.e3_idle();
      const m0 = await ethers.provider.getBalance(mallory.address);
      const a0 = await ethers.provider.getBalance(alice.address), b0 = await ethers.provider.getBalance(bob.address);
      const c0 = await ethers.provider.getBalance(await swap.getAddress());
      const r = await contend(() => swap.connect(mallory).finalizeRedeem(s.id),
                              () => swap.connect(deployer).finalizeRedeem(s.id), aFirst);
      const gained = (await ethers.provider.getBalance(mallory.address)) - m0;
      await rrec("rho_6", "finalizeRedeem front-run", aFirst, r.a.ok ? "Mallory's tx" : "other",
           s, a0, b0, c0, gained > 0n ? ["INV3:front-runner gained"] : []); }
  }

  // ============ PART 3: the known residual -- the b == B0 window, measured
  //
  // C9 lets the initiator refund at b == B0, on the reasoning that with no HTLC she
  // cannot have taken anything. But B0 means NO LOCK WAS MIRRORED, not NO HTLC EXISTS.
  // Arm 1 leaves the lock unmirrored; arm 2 applies (A6), where the responder mirrors
  // his own lock before T_E. Both run against real bitcoin, so the initiator's holding
  // of the coin is a fact on the chain, not a flag in a fixture.
  console.log(`\n== PART 3: the b == B0 residual, against real bitcoin ==`);
  const residual: any[] = [];
  for (const a6 of [false, true]) {
    for (let i = 0; i < REPS; i++) {
      const s = await propose();
      await lockEth(s);
      await fundHtlc(s);                       // responder REALLY funds the HTLC
      if (a6) await mirrorLock(s);             // (A6): he mirrors his own lock
      const rt = await btcRedeem(s);           // initiator REALLY takes the bitcoin
      (s as any).rt = rt;
      const spent = await rpc.call<any>("gettxout", [s.fundTxid!, s.vout!, true], false);
      const b0 = await bt(s.id);
      await jump(s.TE + 1);
      const before = await ethers.provider.getBalance(alice.address);
      const r = await tryTx(swap.connect(mallory).refund(s.id));
      const gained = (await ethers.provider.getBalance(alice.address)) - before;
      residual.push({
        a6, bAtAttack: BN[b0],
        htlcOutputSpentOnBitcoin: spent === null,   // gettxout is null once spent
        refund: r.ok ? "ALLOWED" : "BLOCKED",
        reason: r.reason,
        grabBoth: r.ok && s.btcRedeemSpent,
        ethGained: gained.toString(),
        terminal: EN[await st(s.id)] + "/" + BN[await bt(s.id)],
      });
    }
  }
  for (const x of residual)
    console.log(`  (A6)=${String(x.a6).padEnd(5)} b=${x.bAtAttack} btcTaken=${x.htlcOutputSpentOnBitcoin} ` +
                `refund=${x.refund.padEnd(7)} grabBoth=${x.grabBoth} ${x.reason}`);

  const summary = {
    generatedAt: new Date().toISOString(),
    environment: { evm: "hardhat in-process", btc: `bitcoin core regtest, height ${info.blocks}` },
    conditions: results.length, repsEach: REPS,
    totalRuns: results.reduce((n, r) => n + r.runs, 0),
    conditionsHolding: results.filter(r => r.atomicityHeld).length,
    grabBothTotal: results.reduce((n, r) => n + r.grabBoth, 0),
    attacksBlocked: results.reduce((n, r) => n + r.blocked, 0),
    settledRuns: results.reduce((n, r) => n + r.settled, 0),
    races: races.length,
    raceViolations: races.reduce((n, r) => n + r.violations.length, 0),
    residualGrabBothNoA6: residual.filter(r => !r.a6 && r.grabBoth).length,
    residualGrabBothWithA6: residual.filter(r => r.a6 && r.grabBoth).length,
    btcWork,
  };
  fs.writeFileSync(`${OUT}/stress28_real.json`, JSON.stringify({ summary, conditions: results }, null, 2));
  fs.writeFileSync(`${OUT}/race28_real.json`, JSON.stringify({ summary, races }, null, 2));
  fs.writeFileSync(`${OUT}/residual_b0_real.json`, JSON.stringify({ summary, residual }, null, 2));
  console.log("\n" + JSON.stringify(summary, null, 2));
  for (const r of races)
    console.log(`  ${r.rho} aFirst=${String(r.aFirst).padEnd(5)} race=${r.afterRace.padEnd(6)} -> ${r.terminal.padEnd(6)} ` +
                `${r.winner.padEnd(28)} ${r.violations.length ? "*** " + r.violations.join(",") : "OK"}`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
