import { createHash } from "crypto";
import { IBtcRpc } from "./iface";

function sha256(b: Buffer): Buffer {
  return createHash("sha256").update(b).digest();
}
export function hash256(b: Buffer): Buffer {
  return sha256(sha256(b));
}

/** Reverse a hex string's byte order (display <-> internal). */
export function reverseHex(hex: string): string {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  return Buffer.from(clean, "hex").reverse().toString("hex");
}

export interface MerkleProof {
  blockHashLE: string;   // 0x… internal-order block hash = hash256(header)
  header: string;        // 0x… 80-byte raw header
  height: number;
  txidLE: string;        // 0x… internal-order txid of the proven tx
  proof: string[];       // 0x… internal-order sibling hashes (leaf -> root)
  index: number;         // leaf index
  root: string;          // 0x… computed/expected merkle root (internal order)
}

/**
 * Build a Bitcoin Merkle proof for `txidDisplay` (the human/explorer txid) using
 * the full list of txids in its block. Mirrors Bitcoin's tree exactly:
 *   - leaves are txids in *internal* (little-endian) order
 *   - odd levels duplicate the last node
 *   - parent = hash256(left || right)
 */
export async function buildMerkleProof(
  rpc: IBtcRpc,
  blockHashDisplay: string,
  txidDisplay: string
): Promise<MerkleProof> {
  const block = await rpc.getBlock(blockHashDisplay, 1); // verbosity 1 => tx is a list of txids
  const txids: string[] = block.tx;
  const index = txids.indexOf(txidDisplay);
  if (index < 0) throw new Error(`tx ${txidDisplay} not found in block ${blockHashDisplay}`);

  // internal-order leaves
  let level: Buffer[] = txids.map((t) => Buffer.from(t, "hex").reverse());

  const proof: Buffer[] = [];
  let idx = index;
  while (level.length > 1) {
    if (level.length % 2 === 1) level.push(level[level.length - 1]); // duplicate last
    const siblingIndex = idx ^ 1;
    proof.push(level[siblingIndex]);
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(hash256(Buffer.concat([level[i], level[i + 1]])));
    }
    level = next;
    idx = idx >> 1;
  }
  const root = level[0];

  const headerHex: string = await rpc.getBlockHeader(blockHashDisplay, false); // 80-byte hex
  const header = Buffer.from(headerHex, "hex");
  const blockHashLE = hash256(header);
  const height = (await rpc.getBlockHeader(blockHashDisplay, true)).height;

  const hx = (b: Buffer) => "0x" + b.toString("hex");
  return {
    blockHashLE: hx(blockHashLE),
    header: hx(header),
    height,
    txidLE: hx(Buffer.from(txidDisplay, "hex").reverse()),
    proof: proof.map(hx),
    index,
    root: hx(root),
  };
}
