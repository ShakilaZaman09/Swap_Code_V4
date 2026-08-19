/**
 * BtcSimNode — an in-memory Bitcoin *regtest* node.
 *
 * It implements (structurally) the same surface as the real JSON-RPC client
 * (IBtcRpc), so the production HTLC / Merkle / OP_RETURN code runs against it
 * unmodified — but with NO bitcoind. Transactions, signatures, txids, block
 * headers and double-SHA256 Merkle roots are all real (built with bitcoinjs-lib),
 * so SPV proofs produced here verify on-chain in BTCMirror exactly as mainnet
 * proofs would.
 *
 * Simplifications (it is a simulator, not a validator):
 *   - no proof-of-work, no coinbase maturity, no fee market
 *   - witness/scripts are recorded but not executed (no script interpreter)
 * These do not affect the data the swap relies on (txids, Merkle roots, headers).
 */
import * as bitcoin from "bitcoinjs-lib";
import { ECPairFactory, ECPairInterface } from "ecpair";
import * as ecc from "tiny-secp256k1";
import { createHash } from "crypto";
import { IBtcRpc } from "./iface";

const ECPair = ECPairFactory(ecc);
const REGTEST = bitcoin.networks.regtest;
const OPS = bitcoin.script.OPS;

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();
const hash256 = (b: Buffer) => sha256(sha256(b));
const rev = (hex: string) => Buffer.from(hex, "hex").reverse();

interface Utxo { value: number; script: Buffer }
interface Block {
  height: number;
  header: Buffer;
  hashLE: Buffer;        // hash256(header)  (internal order)
  hashDisplay: string;   // reversed hex
  txids: string[];       // display order, coinbase first
  time: number;
}

const COIN = 100_000_000;

export class BtcSimNode implements IBtcRpc {
  private walletKey: ECPairInterface;
  private walletPub: Buffer;
  private walletScript: Buffer;
  private walletAddress: string;

  private blocks: Block[] = [];
  private utxo = new Map<string, Utxo>();      // "txid:vout" -> utxo
  private txStore = new Map<string, { hex: string; blockhash?: string }>();
  private mempool: { txid: string; hex: string }[] = [];

  constructor(fundBlocks = 101) {
    this.walletKey = ECPair.makeRandom({ network: REGTEST });
    this.walletPub = Buffer.from(this.walletKey.publicKey);
    const p2wpkh = bitcoin.payments.p2wpkh({ pubkey: this.walletPub, network: REGTEST });
    this.walletScript = p2wpkh.output!;
    this.walletAddress = p2wpkh.address!;
    // mine starter blocks so the wallet holds spendable coins
    for (let i = 0; i < fundBlocks; i++) this.mineBlock(this.walletScript);
  }

  // --------------------------------------------------------------- internals
  private merkleRoot(txids: string[]): Buffer {
    let lvl: Buffer[] = txids.map((t) => rev(t));
    while (lvl.length > 1) {
      if (lvl.length % 2 === 1) lvl.push(lvl[lvl.length - 1]);
      const nx: Buffer[] = [];
      for (let i = 0; i < lvl.length; i += 2) nx.push(hash256(Buffer.concat([lvl[i], lvl[i + 1]])));
      lvl = nx as typeof lvl;
    }
    return lvl[0];
  }

  private buildCoinbase(toScript: Buffer, height: number): bitcoin.Transaction {
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    // unique coinbase scriptSig (BIP34-ish: push the height) => unique txid per block
    const scriptSig = bitcoin.script.compile([bitcoin.script.number.encode(height)]);
    tx.addInput(Buffer.alloc(32, 0), 0xffffffff, 0xffffffff, scriptSig);
    tx.addOutput(toScript, 50 * COIN);
    return tx;
  }

  private applyTx(hex: string, blockhash: string) {
    const tx = bitcoin.Transaction.fromHex(hex);
    const txid = tx.getId();
    // add outputs to the utxo set (skip OP_RETURN)
    tx.outs.forEach((o, n) => {
      if (o.script.length > 0 && o.script[0] === OPS.OP_RETURN) return;
      this.utxo.set(`${txid}:${n}`, { value: o.value, script: o.script });
    });
    this.txStore.set(txid, { hex, blockhash });
  }

  private spendInputs(hex: string) {
    const tx = bitcoin.Transaction.fromHex(hex);
    tx.ins.forEach((i) => {
      const prevTxid = Buffer.from(i.hash).reverse().toString("hex");
      this.utxo.delete(`${prevTxid}:${i.index}`);
    });
  }

  private mineBlock(coinbaseScript: Buffer): Block {
    const height = this.blocks.length;
    const coinbase = this.buildCoinbase(coinbaseScript, height);
    const included = [
      { txid: coinbase.getId(), hex: coinbase.toHex() },
      ...this.mempool,
    ];
    const txids = included.map((t) => t.txid);

    const header = Buffer.alloc(80, 0);
    header.writeUInt32LE(0x20000000, 0);
    const prev = this.blocks.length ? this.blocks[this.blocks.length - 1].hashLE : Buffer.alloc(32, 0);
    prev.copy(header, 4);
    this.merkleRoot(txids).copy(header, 36);
    header.writeUInt32LE(1700000000 + height * 600, 68);
    header.writeUInt32LE(0x207fffff, 72);
    header.writeUInt32LE(height, 76);

    const hashLE = hash256(header);
    const block: Block = {
      height,
      header,
      hashLE,
      hashDisplay: Buffer.from(hashLE).reverse().toString("hex"),
      txids,
      time: 1700000000 + height * 600,
    };
    this.blocks.push(block);

    for (const t of included) this.applyTx(t.hex, block.hashDisplay);
    this.mempool = [];
    return block;
  }

  private walletUtxos() {
    const out: { key: string; txid: string; vout: number; value: number }[] = [];
    for (const [key, u] of this.utxo) {
      if (u.script.equals(this.walletScript)) {
        const [txid, vout] = key.split(":");
        out.push({ key, txid, vout: Number(vout), value: u.value });
      }
    }
    return out;
  }

  private signWalletInput(tx: bitcoin.Transaction, index: number, valueSats: number) {
    const scriptCode = bitcoin.payments.p2pkh({ pubkey: this.walletPub, network: REGTEST }).output!;
    const sighash = tx.hashForWitnessV0(index, scriptCode, valueSats, bitcoin.Transaction.SIGHASH_ALL);
    const sig = bitcoin.script.signature.encode(
      Buffer.from(this.walletKey.sign(sighash)),
      bitcoin.Transaction.SIGHASH_ALL
    );
    tx.setWitness(index, [sig, this.walletPub]);
  }

  private broadcast(hex: string): string {
    const tx = bitcoin.Transaction.fromHex(hex);
    const txid = tx.getId();
    this.spendInputs(hex);                       // reserve inputs immediately
    this.txStore.set(txid, { hex, blockhash: undefined });
    this.mempool.push({ txid, hex });
    return txid;
  }

  private decodeTx(hex: string) {
    const tx = bitcoin.Transaction.fromHex(hex);
    const vout = tx.outs.map((o, n) => {
      let address: string | undefined;
      try { address = bitcoin.address.fromOutputScript(o.script, REGTEST); } catch { /* OP_RETURN etc. */ }
      const asm = bitcoin.script.toASM(o.script);
      return {
        n,
        value: o.value / COIN,
        scriptPubKey: { hex: o.script.toString("hex"), asm, ...(address ? { address, addresses: [address] } : {}) },
      };
    });
    return { txid: tx.getId(), hash: tx.getId(), hex, vout, vsize: tx.virtualSize(), size: tx.byteLength() };
  }

  private findBlock(hash: string): Block {
    const b = this.blocks.find((x) => x.hashDisplay === hash);
    if (!b) throw new Error(`sim: unknown block ${hash}`);
    return b;
  }

  // --------------------------------------------------------------- IBtcRpc

  async getBlockCount(): Promise<number> {
    return this.blocks.length - 1;
  }

  async getNewAddress(): Promise<string> {
    return this.walletAddress;
  }

  async getBlockHash(height: number): Promise<string> {
    return this.blocks[height].hashDisplay;
  }

  async getBlock(hash: string, _verbosity = 1): Promise<any> {
    const b = this.findBlock(hash);
    return { hash: b.hashDisplay, height: b.height, tx: b.txids, time: b.time, nTx: b.txids.length };
  }

  async getBlockHeader(hash: string, verbose = false): Promise<any> {
    const b = this.findBlock(hash);
    if (verbose) return { hash: b.hashDisplay, height: b.height, time: b.time };
    return b.header.toString("hex");
  }

  async sendToAddress(addr: string, amount: number): Promise<string> {
    const amountSats = Math.round(amount * COIN);
    const fee = 1000;
    const target = amountSats + fee;
    const sel: { txid: string; vout: number; value: number }[] = [];
    let sum = 0;
    for (const u of this.walletUtxos()) {
      sel.push(u); sum += u.value;
      if (sum >= target) break;
    }
    if (sum < target) throw new Error("sim: insufficient wallet funds");

    const tx = new bitcoin.Transaction();
    tx.version = 2;
    sel.forEach((u) => tx.addInput(rev(u.txid), u.vout, 0xffffffff));
    tx.addOutput(bitcoin.address.toOutputScript(addr, REGTEST), amountSats);
    const change = sum - amountSats - fee;
    if (change > 0) tx.addOutput(this.walletScript, change);
    sel.forEach((u, i) => this.signWalletInput(tx, i, u.value));
    return this.broadcast(tx.toHex());
  }

  async getRawTransaction(txid: string, verbose = false, _blockhash?: string): Promise<any> {
    const rec = this.txStore.get(txid);
    if (!rec) throw new Error(`sim: no such tx ${txid}`);
    if (!verbose) return rec.hex;
    return { ...this.decodeTx(rec.hex), blockhash: rec.blockhash };
  }

  async decodeRawTransaction(hex: string): Promise<any> {
    return this.decodeTx(hex);
  }

  async sendRawTransaction(hex: string): Promise<string> {
    return this.broadcast(hex);
  }

  async generateToAddress(n: number, addr: string): Promise<string[]> {
    const script = addr === this.walletAddress ? this.walletScript : bitcoin.address.toOutputScript(addr, REGTEST);
    const hashes: string[] = [];
    for (let i = 0; i < n; i++) hashes.push(this.mineBlock(script).hashDisplay);
    return hashes;
  }

  async getTransaction(txid: string): Promise<any> {
    const rec = this.txStore.get(txid);
    if (!rec) throw new Error(`sim: no such wallet tx ${txid}`);
    return { txid, hex: rec.hex, blockhash: rec.blockhash, confirmations: rec.blockhash ? 1 : 0 };
  }

  /** Generic RPC dispatch (covers the raw-tx helpers used by sendOpReturn). */
  async call<T = any>(method: string, params: any[] = [], _useWallet = true): Promise<T> {
    switch (method) {
      case "createrawtransaction": {
        const [inputs, outputs] = params as [any[], any[]];
        const tx = new bitcoin.Transaction();
        tx.version = 2;
        for (const inp of inputs) tx.addInput(rev(inp.txid), inp.vout, 0xffffffff);
        for (const o of outputs) {
          if (o.data !== undefined) {
            tx.addOutput(bitcoin.script.compile([OPS.OP_RETURN, Buffer.from(o.data, "hex")]), 0);
          } else {
            const [addr, amt] = Object.entries(o)[0] as [string, number];
            tx.addOutput(bitcoin.address.toOutputScript(addr, REGTEST), Math.round(Number(amt) * COIN));
          }
        }
        // Auto-attach a wallet input + change here (acts as fundraw) so the tx is
        // never 0-input — a 0-input serialization is ambiguous with the segwit
        // marker and cannot be round-tripped through hex. Left unsigned.
        if (inputs.length === 0) {
          const fee = 1000;
          // cover the total value already assigned to outputs (OP_RETURN = 0,
          // but a folded HTLC funding output carries the swap amount).
          let outValue = 0;
          for (const out of tx.outs) outValue += out.value;
          const sel: { txid: string; vout: number; value: number }[] = [];
          let sum = 0;
          for (const u of this.walletUtxos()) {
            sel.push(u); sum += u.value;
            if (sum >= outValue + fee) break;
          }
          if (sum < outValue + fee) throw new Error("sim: insufficient wallet funds for createraw");
          for (const u of sel) tx.addInput(rev(u.txid), u.vout, 0xffffffff);
          const change = sum - outValue - fee;
          if (change > 0) tx.addOutput(this.walletScript, change);
        }
        return tx.toHex() as unknown as T;
      }
      case "fundrawtransaction": {
        // Already funded in createrawtransaction (above) — pass through.
        return { hex: params[0], fee: 1000 / COIN, changepos: -1 } as unknown as T;
      }
      case "signrawtransactionwithwallet": {
        const tx = bitcoin.Transaction.fromHex(params[0]);
        tx.ins.forEach((inp, i) => {
          const prevTxid = Buffer.from(inp.hash).reverse().toString("hex");
          const u = this.utxo.get(`${prevTxid}:${inp.index}`);
          if (u && u.script.equals(this.walletScript)) this.signWalletInput(tx, i, u.value);
        });
        return { hex: tx.toHex(), complete: true } as unknown as T;
      }
      case "getbalance": {
        const sats = this.walletUtxos().reduce((a, u) => a + u.value, 0);
        return (sats / COIN) as unknown as T;
      }
      case "getblockcount":
        return (this.blocks.length - 1) as unknown as T;
      default:
        throw new Error(`sim: unsupported RPC '${method}'`);
    }
  }
}
