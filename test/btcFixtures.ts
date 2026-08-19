/**
 * Bitcoin fixtures for the V4 contract tests.
 *
 * V4's relay validates proof of work, parent links and cumulative work, and V4's mirrors
 * parse real transaction bytes. Tests therefore cannot hand the contracts arbitrary
 * blobs the way the v2 suite did — they must build genuine headers that hash under
 * target, genuine stripped transactions, and genuine Merkle proofs. That is the point:
 * anything these helpers cannot fake, an attacker cannot fake either.
 */
import { ethers } from "ethers";

/** regtest difficulty: target ~ 2**255, so a nonce is found in a couple of tries. */
export const REGTEST_BITS = 0x207fffff;

const sha256 = (b: Uint8Array) => ethers.getBytes(ethers.sha256(b));
export const hash256 = (b: Uint8Array) => sha256(sha256(b));

export const cat = (...xs: Uint8Array[]) => ethers.getBytes(ethers.concat(xs));
export const hex = (b: Uint8Array) => ethers.hexlify(b);

export function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}
export function u64le(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}
export function varint(n: number): Uint8Array {
  if (n < 0xfd) return new Uint8Array([n]);
  if (n <= 0xffff) return cat(new Uint8Array([0xfd]), u32le(n).slice(0, 2));
  return cat(new Uint8Array([0xfe]), u32le(n));
}
export function reverseBytes(b: Uint8Array): Uint8Array {
  return Uint8Array.from(b).reverse();
}

/** Minimal CScriptNum encoding, as Bitcoin pushes a CLTV height. */
export function scriptNum(n: number): Uint8Array {
  if (n === 0) return new Uint8Array([]);
  const out: number[] = [];
  let v = n;
  while (v > 0) {
    out.push(v & 0xff);
    v >>>= 8;
  }
  if (out[out.length - 1] & 0x80) out.push(0x00);
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------- HTLC script

/**
 * The exact template {BtcTx.parseHtlc} accepts:
 *   OP_IF  OP_SHA256 <32:H> OP_EQUALVERIFY OP_DUP OP_HASH160 <20:redeemerPKH>
 *   OP_ELSE <n:cltv> OP_CLTV OP_DROP OP_DUP OP_HASH160 <20:refunderPKH>
 *   OP_ENDIF OP_EQUALVERIFY OP_CHECKSIG
 */
export function htlcScript(H: string, cltvHeight: number, redeemerPKH?: Uint8Array, refunderPKH?: Uint8Array): Uint8Array {
  const rp = redeemerPKH ?? new Uint8Array(20).fill(0x11);
  const fp = refunderPKH ?? new Uint8Array(20).fill(0x22);
  const n = scriptNum(cltvHeight);
  return cat(
    new Uint8Array([0x63, 0xa8, 0x20]), ethers.getBytes(H),
    new Uint8Array([0x88, 0x76, 0xa9, 0x14]), rp,
    new Uint8Array([0x67, n.length]), n,
    new Uint8Array([0xb1, 0x75, 0x76, 0xa9, 0x14]), fp,
    new Uint8Array([0x68, 0x88, 0xac]),
  );
}

export function p2wshScriptPubKey(witnessScript: Uint8Array): Uint8Array {
  return cat(new Uint8Array([0x00, 0x20]), sha256(witnessScript));
}

// ------------------------------------------------------------- transactions

export interface TxIn { txid: Uint8Array; vout: number; }
export interface TxOut { value: bigint; spk: Uint8Array; }

/** Stripped (non-witness) serialization — exactly the txid preimage. */
export function buildTx(ins: TxIn[], outs: TxOut[], locktime = 0): Uint8Array {
  const parts: Uint8Array[] = [u32le(2), varint(ins.length)];
  for (const i of ins) parts.push(i.txid, u32le(i.vout), new Uint8Array([0x00]), u32le(0xfffffffe));
  parts.push(varint(outs.length));
  for (const o of outs) parts.push(u64le(o.value), varint(o.spk.length), o.spk);
  parts.push(u32le(locktime));
  return cat(...parts);
}

export const txid = (rawTx: Uint8Array) => hash256(rawTx);

/** A throwaway funding source so inputs reference something distinct per test. */
export function randomOutpoint(): TxIn {
  return { txid: ethers.getBytes(ethers.hexlify(ethers.randomBytes(32))), vout: 0 };
}

// ------------------------------------------------------------------ merkle

export function merkleRoot(txids: Uint8Array[]): Uint8Array {
  if (txids.length === 1) return txids[0];
  let level = txids.slice();
  while (level.length > 1) {
    if (level.length % 2 === 1) level.push(level[level.length - 1]);
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(hash256(cat(level[i], level[i + 1])));
    level = next;
  }
  return level[0];
}

/** Sibling path for leaf `idx` (leaf -> root), matching BtcMerkle.verify. */
export function merkleProof(txids: Uint8Array[], idx: number): string[] {
  const proof: string[] = [];
  let level = txids.slice();
  let i = idx;
  while (level.length > 1) {
    if (level.length % 2 === 1) level.push(level[level.length - 1]);
    const sib = i % 2 === 0 ? level[i + 1] : level[i - 1];
    proof.push(hex(sib));
    const next: Uint8Array[] = [];
    for (let k = 0; k < level.length; k += 2) next.push(hash256(cat(level[k], level[k + 1])));
    level = next;
    i = Math.floor(i / 2);
  }
  return proof;
}

// ------------------------------------------------------------------- chain

export interface Block {
  header: Uint8Array;
  hash: Uint8Array;      // internal (little-endian) order
  height: number;
  txids: Uint8Array[];
}

function targetFromBits(bits: number): bigint {
  const exponent = BigInt(bits >>> 24);
  const mantissa = BigInt(bits & 0x007fffff);
  return mantissa << (8n * (exponent - 3n));
}

/** Grind a nonce until the header hashes under target. Trivial at regtest difficulty. */
function mine(version: number, prev: Uint8Array, root: Uint8Array, time: number, bits: number): { header: Uint8Array; hash: Uint8Array } {
  const target = targetFromBits(bits);
  for (let nonce = 0; nonce < 1_000_000; nonce++) {
    const header = cat(u32le(version), prev, root, u32le(time), u32le(bits), u32le(nonce));
    const h = hash256(header);
    if (BigInt(hex(reverseBytes(h))) <= target) return { header, hash: h };
  }
  throw new Error("could not mine header");
}

/**
 * An in-memory Bitcoin chain that can fork, so a reorg can be produced for real:
 * build a competing branch of greater cumulative work, submit it, and the relay
 * re-canonicalises — which is the evidence the Bitcoin reorg hold consumes.
 */
export class BtcChain {
  blocks: Block[] = [];
  bits = REGTEST_BITS;
  private t: number;

  constructor(startHeight = 100, startTime = 1_700_000_000) {
    const root = new Uint8Array(32);
    const prev = new Uint8Array(32);
    this.t = startTime;
    const { header, hash } = mine(0x20000000, prev, root, this.t, this.bits);
    this.blocks.push({ header, hash, height: startHeight, txids: [] });
  }

  get anchor(): Block { return this.blocks[0]; }
  get tip(): Block { return this.blocks[this.blocks.length - 1]; }

  /** Append a block containing `txids` (empty = filler block). */
  add(txids: Uint8Array[] = []): Block {
    const leaves = txids.length ? txids : [hash256(u32le(this.blocks.length))];
    const root = merkleRoot(leaves);
    this.t += 600;
    const { header, hash } = mine(0x20000000, this.tip.hash, root, this.t, this.bits);
    const b: Block = { header, hash, height: this.tip.height + 1, txids: leaves };
    this.blocks.push(b);
    return b;
  }

  /** Bury the tip under `n` filler blocks so it satisfies minConf. */
  confirm(n: number): void { for (let i = 0; i < n; i++) this.add(); }

  /**
   * Build a competing branch from `forkAtHeight` that is `extra` blocks longer than the
   * current tip, i.e. of strictly greater cumulative work. Returns the branch headers in
   * parent-first order; submitting them makes the displaced blocks non-canonical.
   */
  buildHeavierFork(forkAtHeight: number, extra = 2): string[] {
    const forkIdx = this.blocks.findIndex((b) => b.height === forkAtHeight);
    if (forkIdx < 0) throw new Error("fork height not on chain");
    const need = this.tip.height - forkAtHeight + extra;
    let prev = this.blocks[forkIdx].hash;
    let t = this.t;
    const out: string[] = [];
    for (let i = 0; i < need; i++) {
      t += 600;
      const root = merkleRoot([hash256(cat(u32le(0xdeadbeef), u32le(i)))]);
      const { header, hash } = mine(0x20000000, prev, root, t, this.bits);
      out.push(hex(header));
      prev = hash;
    }
    return out;
  }

  proofFor(block: Block, leafIdx: number): { blockHashLE: string; proof: string[]; index: number } {
    return { blockHashLE: hex(block.hash), proof: merkleProof(block.txids, leafIdx), index: leafIdx };
  }
}
