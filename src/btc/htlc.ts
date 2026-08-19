import * as bitcoin from "bitcoinjs-lib";
import { ECPairFactory, ECPairInterface } from "ecpair";
import * as ecc from "tiny-secp256k1";
import { IBtcRpc } from "./iface";

const ECPair = ECPairFactory(ecc);
export const REGTEST = bitcoin.networks.regtest;

export interface HtlcParams {
  hash: Buffer;        // H = SHA256(secret), 32 bytes (matches Solidity sha256)
  redeemerPub: Buffer; // Alice: claims with the secret (IF branch)
  refunderPub: Buffer; // Bob: refunds after timelock (ELSE branch)
  locktime: number;    // absolute block height for CLTV refund
}

export function makeKeyPair(): ECPairInterface {
  return ECPair.makeRandom({ network: REGTEST });
}

/**
 * HTLC redeem script (P2WSH):
 *
 *   OP_IF
 *       OP_SHA256 <H> OP_EQUALVERIFY
 *       OP_DUP OP_HASH160 <redeemerPKH>          // claim with secret
 *   OP_ELSE
 *       <locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP
 *       OP_DUP OP_HASH160 <refunderPKH>          // refund after timelock
 *   OP_ENDIF
 *   OP_EQUALVERIFY OP_CHECKSIG
 */
export function buildHtlcScript(p: HtlcParams): Buffer {
  const OPS = bitcoin.script.OPS;
  return bitcoin.script.compile([
    OPS.OP_IF,
    OPS.OP_SHA256,
    p.hash,
    OPS.OP_EQUALVERIFY,
    OPS.OP_DUP,
    OPS.OP_HASH160,
    bitcoin.crypto.hash160(p.redeemerPub),
    OPS.OP_ELSE,
    bitcoin.script.number.encode(p.locktime),
    OPS.OP_CHECKLOCKTIMEVERIFY,
    OPS.OP_DROP,
    OPS.OP_DUP,
    OPS.OP_HASH160,
    bitcoin.crypto.hash160(p.refunderPub),
    OPS.OP_ENDIF,
    OPS.OP_EQUALVERIFY,
    OPS.OP_CHECKSIG,
  ]);
}

export interface Htlc {
  redeemScript: Buffer;
  address: string;        // bech32 P2WSH address to fund
  scriptPubKey: Buffer;   // P2WSH output script
}

export function htlcFromScript(redeemScript: Buffer): Htlc {
  const p2wsh = bitcoin.payments.p2wsh({
    redeem: { output: redeemScript, network: REGTEST },
    network: REGTEST,
  });
  return {
    redeemScript,
    address: p2wsh.address!,
    scriptPubKey: p2wsh.output!,
  };
}

/** Find the funding vout index + value (sats) that pays the HTLC address. */
export async function findHtlcOutput(
  rpc: IBtcRpc,
  fundingTxid: string,
  htlcAddress: string
): Promise<{ vout: number; valueSats: number }> {
  const tx = await rpc.getTransaction(fundingTxid);
  const decoded = await rpc.decodeRawTransaction(tx.hex);
  for (const out of decoded.vout) {
    const spk = out.scriptPubKey;
    const addresses: string[] = spk.addresses || (spk.address ? [spk.address] : []);
    if (addresses.includes(htlcAddress)) {
      return { vout: out.n, valueSats: Math.round(out.value * 1e8) };
    }
  }
  throw new Error("HTLC output not found in funding tx");
}

interface SpendArgs {
  prevTxid: string;       // funding txid (display order)
  prevVout: number;
  prevValueSats: number;
  redeemScript: Buffer;
  toAddress: string;      // destination of the swept funds
  feeSats: number;
  signer: ECPairInterface;
}

/** Alice claims the HTLC by revealing `secret` (IF / true branch). */
export function buildRedeemTx(args: SpendArgs & { secret: Buffer }): string {
  const tx = new bitcoin.Transaction();
  tx.version = 2;
  const hashBuf = Buffer.from(args.prevTxid, "hex").reverse(); // internal order
  tx.addInput(hashBuf, args.prevVout, 0xffffffff);
  tx.addOutput(
    bitcoin.address.toOutputScript(args.toAddress, REGTEST),
    args.prevValueSats - args.feeSats
  );

  const sighash = tx.hashForWitnessV0(
    0,
    args.redeemScript,
    args.prevValueSats,
    bitcoin.Transaction.SIGHASH_ALL
  );
  const sig = bitcoin.script.signature.encode(
    Buffer.from(args.signer.sign(sighash)),
    bitcoin.Transaction.SIGHASH_ALL
  );

  // stack (top -> bottom must be: selector(1), secret, pubkey, sig)
  // witness order is bottom -> top, last element is the witnessScript:
  tx.setWitness(0, [
    sig,
    Buffer.from(args.signer.publicKey),
    args.secret,
    Buffer.from([0x01]), // OP_IF selector = true
    args.redeemScript,
  ]);
  return tx.toHex();
}

/** Bob refunds the HTLC after the timelock (ELSE / false branch) = ROLLBACK. */
export function buildRefundTx(args: SpendArgs & { locktime: number }): string {
  const tx = new bitcoin.Transaction();
  tx.version = 2;
  tx.locktime = args.locktime;
  const hashBuf = Buffer.from(args.prevTxid, "hex").reverse();
  // sequence must be < 0xffffffff for CLTV to be enforced
  tx.addInput(hashBuf, args.prevVout, 0xfffffffe);
  tx.addOutput(
    bitcoin.address.toOutputScript(args.toAddress, REGTEST),
    args.prevValueSats - args.feeSats
  );

  const sighash = tx.hashForWitnessV0(
    0,
    args.redeemScript,
    args.prevValueSats,
    bitcoin.Transaction.SIGHASH_ALL
  );
  const sig = bitcoin.script.signature.encode(
    Buffer.from(args.signer.sign(sighash)),
    bitcoin.Transaction.SIGHASH_ALL
  );

  // stack (top -> bottom: selector(false), pubkey, sig)
  tx.setWitness(0, [
    sig,
    Buffer.from(args.signer.publicKey),
    Buffer.alloc(0), // OP_IF selector = false (empty)
    args.redeemScript,
  ]);
  return tx.toHex();
}

/** Pull the revealed preimage (secret) out of a broadcast redeem tx. */
export function extractSecretFromRedeem(rawTxHex: string): Buffer {
  const tx = bitcoin.Transaction.fromHex(rawTxHex);
  const witness = tx.ins[0].witness;
  // [sig, pubkey, secret, selector, redeemScript]
  return witness[2];
}

/**
 * Mirror Ethereum state onto Bitcoin: publish a 32-byte ETH stateHash inside an
 * OP_RETURN output, funded/signed by the regtest wallet.
 */
export async function sendOpReturn(rpc: IBtcRpc, data32Hex: string): Promise<string> {
  const data = data32Hex.startsWith("0x") ? data32Hex.slice(2) : data32Hex;
  const raw = await rpc.call<string>("createrawtransaction", [[], [{ data }]], false);
  const funded = await rpc.call<any>("fundrawtransaction", [raw]);
  const signed = await rpc.call<any>("signrawtransactionwithwallet", [funded.hex]);
  return rpc.sendRawTransaction(signed.hex);
}

/** Read back the OP_RETURN data pushed by `sendOpReturn` (verify ETH->BTC mirror). */
export async function readOpReturn(rpc: IBtcRpc, txid: string): Promise<string | null> {
  const tx = await rpc.getRawTransaction(txid, true);
  for (const out of tx.vout) {
    const asm: string = out.scriptPubKey.asm || "";
    if (asm.startsWith("OP_RETURN")) {
      const parts = asm.split(" ");
      return "0x" + parts[parts.length - 1];
    }
  }
  return null;
}

/**
 * FOLDED mirror: build ONE transaction that BOTH funds the P2WSH HTLC AND carries
 * the 32-byte ETH stateHash in an OP_RETURN output. This saves a whole
 * transaction compared with the independent OP_RETURN, at the cost of one extra
 * ~43-vbyte output on the funding tx. Returns the funding txid.
 */
export async function fundHtlcWithOpReturn(
  rpc: IBtcRpc,
  htlcAddress: string,
  amountBtc: number,
  data32Hex: string
): Promise<string> {
  const data = data32Hex.startsWith("0x") ? data32Hex.slice(2) : data32Hex;
  const outputs: any[] = [{ [htlcAddress]: amountBtc }, { data }];
  const raw = await rpc.call<string>("createrawtransaction", [[], outputs], false);
  // lockUnspents stops a long campaign selecting the same still-unconfirmed UTXO for two
  // fundings, which Core rejects as an underpaying BIP125 replacement; the explicit
  // fee_rate keeps every funding above the relay floor regardless of wallet estimation.
  const funded = await rpc.call<any>("fundrawtransaction",
    [raw, { lockUnspents: true, fee_rate: 5 }]);
  const signed = await rpc.call<any>("signrawtransactionwithwallet", [funded.hex]);
  return rpc.sendRawTransaction(signed.hex);
}

/** Virtual size (vbytes) of a known transaction — for the size/fee comparison. */
export async function getTxVsize(rpc: IBtcRpc, txid: string): Promise<number> {
  const t = await rpc.getRawTransaction(txid, true);
  return t.vsize ?? t.size ?? 0;
}

/**
 * STRIPPED (non-witness) serialization of a confirmed transaction. This is exactly the
 * preimage of the txid, so  hash256(strippedTxHex(tx)) == txid  — which is what binds
 * the bytes handed to {SwapStateMachineV2.mirrorBtcLock} to the SPV proof.
 */
export async function strippedTxHex(rpc: IBtcRpc, txid: string): Promise<string> {
  const full = await rpc.getRawTransaction(txid, false);
  const tx = bitcoin.Transaction.fromHex(full as string);
  tx.ins.forEach((i) => { i.witness = []; });   // drop witnesses => legacy serialization
  return "0x" + tx.toHex();
}
