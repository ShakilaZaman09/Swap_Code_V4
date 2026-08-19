/**
 * REAL BITCOIN PLUMBING for the V4 atomicity harnesses.
 *
 * Everything here talks to a LIVE bitcoind (regtest). There is no simulated chain, no
 * fixture and no predicted outcome: a P2WSH HTLC is funded by the wallet, its leaves are
 * spent with signatures Bitcoin Core validates, the spends confirm in real blocks, and
 * the inclusion proofs are Merkle paths read out of those blocks. The relay is fed the
 * node's own canonical headers, which is the only way BTCMirror.confirmations() can see
 * a fact being buried.
 *
 * Deliberately NOT imported anywhere: src/btc/simnode.ts, test/btcFixtures.ts.
 */
import { ethers } from "hardhat";
import * as bitcoin from "bitcoinjs-lib";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof, hash256, MerkleProof } from "../src/btc/merkle";
import { btcRpcConfig } from "../src/config";

export const MIN_CONF = 3;          // BTCMirror constructor arg
export const MIN_MARGIN = 3600;     // SwapStateMachineV2 constructor arg
export const REORG_WINDOW = 3600;   // SwapStateMachineV2 constructor arg
export const FEE_SATS = 2000;

export const rpc = new BtcRpc(btcRpcConfig);

/** Real Bitcoin work performed, reported in every output file. */
export const btcWork = {
  p2wshFunded: 0, redeemLeafSpent: 0, cltvLeafSpent: 0, otherTxs: 0,
  blocksMined: 0, headersSubmitted: 0, merkleProofs: 0, reorgs: 0,
};

// ------------------------------------------------------------------ relay state
let mirror: any = null;
let syncedTo = 0;
let mineAddr = "";

/** Bind the relay and take the chain tip as the sync baseline (no ancient history). */
export async function initRealBtc(m: any) {
  mirror = m;
  syncedTo = await rpc.getBlockCount();
  mineAddr = await rpc.getNewAddress();
  return { startHeight: syncedTo };
}

export const hx = (b: Buffer | Uint8Array) => "0x" + Buffer.from(b).toString("hex");

/** Strip the witness so the bytes are exactly the txid preimage BtcTx parses. */
export function strip(rawHex: string): string {
  const tx = bitcoin.Transaction.fromHex(rawHex);
  for (let i = 0; i < tx.ins.length; i++) tx.ins[i].witness = [];
  return "0x" + tx.toHex();
}

export async function mine(n = 1): Promise<string[]> {
  btcWork.blocksMined += n;
  return rpc.generateToAddress(n, mineAddr);
}

/** Ethereum time only ever moves forward on a shared node. */
export async function jumpTo(t: number) {
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  await ethers.provider.send("evm_setNextBlockTimestamp", [Math.max(t, now + 1)]);
  await ethers.provider.send("evm_mine", []);
}
export const nowNode = async () => (await ethers.provider.getBlock("latest"))!.timestamp;

/**
 * Fire a transaction and report WHAT THE CHAIN DID WITH IT.
 *
 * Attacks are sent with an explicit gas limit so they are actually BROADCAST AND MINED
 * instead of being turned away by eth_estimateGas. A rejected attack therefore comes
 * back with a real transaction hash and a receipt whose status is 0 — "rejected
 * on-chain" is then a fact read from a block, not a prediction. `minedReverted` is what
 * the harnesses count; `ok` alone would also be true for a transaction the node refused
 * to broadcast at all.
 */
export const GAS = { gasLimit: 3_000_000 };

export interface Fired {
  ok: boolean;            // mined with status 1
  minedReverted: boolean; // mined with status 0 — a real on-chain rejection
  mined: boolean;
  status: number | null;
  txHash: string | null;
  gasUsed: number;
  reason: string;         // decoded custom error / revert string
  error: string;          // raw message, truncated
}

let errIfaces: any[] = [];
export function setErrorInterfaces(ifaces: any[]) { errIfaces = ifaces; }

function decodeErr(data?: string): string {
  if (!data || typeof data !== "string" || !data.startsWith("0x") || data.length < 10) return "";
  for (const i of errIfaces) {
    try {
      const p = i.parseError(data);
      // Carry the ARGUMENTS too. Solidity `require(cond, "msg")` reverts as Error(string),
      // and reporting it as a bare "Error()" throws away the only part that says which
      // check refused the transaction — e.g. BTCMirror's "unknown block" versus its
      // "too few confirmations", which are two different defences.
      if (p) return p.args?.length ? `${p.name}(${p.args.map(String).join(", ")})` : `${p.name}()`;
    } catch { /* next */ }
  }
  return "";
}
function extractReason(msg: string): string {
  const m = /reverted with custom error '([^']+)'|reverted with reason string '([^']+)'|reverted with panic code (\S+)|reason="([^"]+)"/.exec(msg);
  return (m && (m[1] || m[2] || m[3] || m[4])) || msg.slice(0, 90);
}

export async function tryTx(p: Promise<any>): Promise<Fired> {
  let resp: any = null;
  try { resp = await p; }
  catch (e: any) {
    const d = e?.data ?? e?.info?.error?.data;
    const txHash: string | null =
      (d && typeof d === "object" && d.txHash) || e?.transactionHash || null;
    let status: number | null = null, gasUsed = 0;
    if (txHash) {
      const rec = await ethers.provider.getTransactionReceipt(txHash).catch(() => null);
      if (rec) { status = rec.status; gasUsed = Number(rec.gasUsed); }
    }
    const sel = (d && typeof d === "object") ? d.data : (typeof d === "string" ? d : undefined);
    const msg = String(e?.shortMessage || e?.message || e);
    return { ok: false, minedReverted: status === 0, mined: status !== null, status, txHash,
             gasUsed, reason: decodeErr(sel) || extractReason(msg), error: msg.slice(0, 160) };
  }
  try {
    const rec = await resp.wait();
    return { ok: true, minedReverted: false, mined: true, status: Number(rec.status),
             txHash: resp.hash, gasUsed: Number(rec.gasUsed), reason: "", error: "" };
  } catch (e: any) {
    const rec = await ethers.provider.getTransactionReceipt(resp.hash).catch(() => null);
    const msg = String(e?.shortMessage || e?.message || e);
    return { ok: false, minedReverted: !!rec && rec.status === 0, mined: !!rec,
             status: rec ? Number(rec.status) : null, txHash: resp.hash,
             gasUsed: rec ? Number(rec.gasUsed) : 0,
             reason: extractReason(msg), error: msg.slice(0, 160) };
  }
}

/** Gas actually charged by a successful transaction. */
export async function gasOf(p: Promise<any>): Promise<number> {
  const r = await (await p).wait();
  return Number(r.gasUsed);
}

// ------------------------------------------------------------------ header relay

/**
 * Feed the relay the node's canonical headers from `from` to the tip. This is what
 * BURIES a block: confirmations() = bestHeight - height + 1, so without this the
 * minConf gate can never open. Cached by height; a real reorg rewinds the cache.
 */
export async function syncFrom(from: number): Promise<number> {
  const tip = await rpc.getBlockCount();
  let gas = 0;
  for (let h = Math.max(1, from, syncedTo + 1); h <= tip; h++) {
    const bh = await rpc.getBlockHash(h);
    const hdr = (await rpc.getBlockHeader(bh, false)) as string;
    const le = "0x" + hash256(Buffer.from(hdr, "hex")).toString("hex");
    if (await mirror.known(le)) { if (await mirror.isCanonical(le)) continue; }
    gas += await gasOf(mirror.submitHeader("0x" + hdr, h));
    btcWork.headersSubmitted++;
  }
  syncedTo = Math.max(syncedTo, tip);
  return gas;
}

export async function proofOf(txid: string): Promise<MerkleProof> {
  const blockhash = (await rpc.getTransaction(txid)).blockhash;
  btcWork.merkleProofs++;
  return buildMerkleProof(rpc, blockhash, txid);
}

/** Submit the proof's own header (if new) and then bury it up to the current tip. */
export async function submitHeadersFor(p: MerkleProof) {
  let firstGas = 0;
  if (!(await mirror.known(p.blockHashLE))) {
    firstGas = await gasOf(mirror.submitHeader(p.header, p.height));
    btcWork.headersSubmitted++;
  }
  const burialGas = await syncFrom(p.height + 1);
  return { firstGas, burialGas };
}

/** Submit ONLY the proof's header, leaving it unburied — used to probe the minConf gate. */
export async function submitHeaderUnburied(p: MerkleProof) {
  if (!(await mirror.known(p.blockHashLE))) {
    await gasOf(mirror.submitHeader(p.header, p.height));
    btcWork.headersSubmitted++;
  }
}

// ------------------------------------------------------------------ HTLC helpers

export interface HtlcCtx {
  aKey: any; bKey: any; script: Buffer; scriptHex: string; address: string;
  cltv: number; fundTxid: string; vout: number; valueSats: number; rawHex: string;
  redeemTxid?: string; refundTxid?: string;
}

export function buildScript(H: string, cltv: number, aKey: any, bKey: any): Buffer {
  return htlc.buildHtlcScript({
    hash: Buffer.from(H.slice(2), "hex"),
    redeemerPub: Buffer.from(aKey.publicKey),
    refunderPub: Buffer.from(bKey.publicKey),
    locktime: cltv,
  });
}

/**
 * Build a REAL P2WSH HTLC and fund it from the wallet, folding `data32` (the swap's
 * termsHash) into an OP_RETURN of the same transaction. Confirms it in a real block.
 */
export async function fundRealHtlc(
  H: string, data32: string, amountBtc: number, cltvOffset = 8
): Promise<HtlcCtx> {
  const aKey = htlc.makeKeyPair(), bKey = htlc.makeKeyPair();
  const cltv = (await rpc.getBlockCount()) + cltvOffset;
  const script = buildScript(H, cltv, aKey, bKey);
  const h = htlc.htlcFromScript(script);
  const fundTxid = await htlc.fundHtlcWithOpReturn(rpc, h.address, amountBtc, data32);
  btcWork.p2wshFunded++;
  await mine(1);
  const o = await htlc.findHtlcOutput(rpc, fundTxid, h.address);
  const rawHex = strip((await rpc.getRawTransaction(fundTxid, false)) as string);
  return { aKey, bKey, script, scriptHex: hx(script), address: h.address, cltv,
           fundTxid, vout: o.vout, valueSats: o.valueSats, rawHex };
}

/** Spend the REDEEM leaf for real: Core validates OP_SHA256 <H> against the preimage. */
export async function spendRedeemLeaf(ctx: HtlcCtx, secret: string): Promise<string> {
  const hex = htlc.buildRedeemTx({
    prevTxid: ctx.fundTxid, prevVout: ctx.vout, prevValueSats: ctx.valueSats,
    redeemScript: ctx.script, secret: Buffer.from(secret.slice(2), "hex"),
    toAddress: await rpc.getNewAddress(), feeSats: FEE_SATS, signer: ctx.aKey,
  });
  const txid = await rpc.sendRawTransaction(hex);
  await mine(1);
  btcWork.redeemLeafSpent++;
  ctx.redeemTxid = txid;
  return txid;
}

/** Spend the CLTV REFUND leaf for real: Core enforces OP_CHECKLOCKTIMEVERIFY. */
export async function spendRefundLeaf(ctx: HtlcCtx): Promise<string> {
  const need = ctx.cltv - (await rpc.getBlockCount());
  if (need >= 0) await mine(need + 1);
  const hex = htlc.buildRefundTx({
    prevTxid: ctx.fundTxid, prevVout: ctx.vout, prevValueSats: ctx.valueSats,
    redeemScript: ctx.script, toAddress: await rpc.getNewAddress(),
    feeSats: FEE_SATS, signer: ctx.bKey, locktime: ctx.cltv,
  });
  const txid = await rpc.sendRawTransaction(hex);
  await mine(1);
  btcWork.cltvLeafSpent++;
  ctx.refundTxid = txid;
  return txid;
}

export async function rawStripped(txid: string): Promise<string> {
  return strip((await rpc.getRawTransaction(txid, false)) as string);
}

/** An unrelated confirmed wallet transaction — used as a "wrong tx" inclusion probe. */
export async function unrelatedTx(amountBtc = 0.0005): Promise<string> {
  const txid = await rpc.sendToAddress(await rpc.getNewAddress(), amountBtc);
  btcWork.otherTxs++;
  await mine(1);
  return txid;
}

// ------------------------------------------------------- Bitcoin ground truth

/**
 * THE ORACLE'S EYES. `gettxout` returns null once an output has been spent, so this is
 * the chain's own answer to "does the HTLC still hold the coin?" — never inferred from
 * the mirrored state, because the whole b == B0 defect lives in exactly that gap.
 */
export async function htlcOutputSpent(ctx: HtlcCtx): Promise<boolean> {
  const o = await rpc.call<any>("gettxout", [ctx.fundTxid, ctx.vout, true], false);
  return o === null;
}

/** Which leaf really took the coin, read back from the chain. */
export async function whoSpentHtlc(ctx: HtlcCtx): Promise<"redeem" | "refund" | "unspent"> {
  if (!(await htlcOutputSpent(ctx))) return "unspent";
  const confirmed = async (txid?: string) => {
    if (!txid) return false;
    try {
      const t = await rpc.call<any>("getrawtransaction", [txid, true], false);
      return !!t.blockhash;
    } catch { return false; }
  };
  if (await confirmed(ctx.redeemTxid)) return "redeem";
  if (await confirmed(ctx.refundTxid)) return "refund";
  return "unspent";
}

// ------------------------------------------------------------------ real reorg

/**
 * A REAL Bitcoin reorganisation. `invalidateblock` orphans the block carrying `txid`
 * and a new branch is mined over it with `generateblock` (coinbase only), so the
 * orphaned transaction genuinely leaves the chain. Resyncing the relay from the
 * orphaned height overwrites canonicalAt[height], which is how the swap contract can
 * OBSERVE the reorg.
 */
export async function realReorg(txid: string, depth = 4) {
  const orphan = (await rpc.getTransaction(txid)).blockhash;
  const orphanHeight = ((await rpc.getBlockHeader(orphan, true)) as any).height;
  const before = await rpc.call<string>("getbestblockhash", [], false);
  await rpc.call("invalidateblock", [orphan], false);
  for (let i = 0; i < depth; i++) await rpc.call("generateblock", [mineAddr, []], false);
  btcWork.blocksMined += depth;
  syncedTo = orphanHeight - 1;              // force the relay to relearn the branch
  await syncFrom(orphanHeight);
  const after = await rpc.call<string>("getbestblockhash", [], false);
  btcWork.reorgs++;
  return { reorged: before !== after, orphan, orphanHeight };
}

// ------------------------------------------------------------------ misc

export const rand32 = () => ethers.hexlify(ethers.randomBytes(32));
export function newSecret() {
  const secret = rand32();
  return { secret, hashlock: ethers.sha256(secret) };
}

/** Automaton labels. NOTE: scripts/common.ts BSTATE omits BR and is wrong for V4. */
export const EN = ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"];
export const BN = ["B0", "B1", "B2", "B3", "BR", "BS"];
export const E = { E0: 0, E1: 1, E2: 2, E3: 3, E4: 4, E5: 5, ER: 6, ED: 7, ES: 8 };
export const B = { B0: 0, B1: 1, B2: 2, B3: 3, BR: 4, BS: 5 };
