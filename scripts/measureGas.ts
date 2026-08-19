/**
 * Measure per-transition EVM gas of the (current) SwapStateMachineV2 on a real EVM
 * with valid SPV proofs (BtcSimNode). EVM gas is deterministic, identical to a
 * bitcoind run. Prints the ethGasByState map. Run: npx hardhat run scripts/measureGas.ts
 */
import { ethers } from "hardhat";
import { BtcSimNode } from "../src/btc/simnode";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";

const gasOf = async (p: Promise<any>) => Number((await (await p).wait()).gasUsed);
const rnd = () => ethers.hexlify(ethers.randomBytes(32));

async function main() {
  await ethers.provider.send("hardhat_reset", []);
  const [, alice, bob] = await ethers.getSigners();
  const btcMirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy();
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2")).deploy(await btcMirror.getAddress());
  const btc = new BtcSimNode(80);
  const vE = ethers.parseEther("0.001"); const vBsats = 100000; const amtBtc = 0.001;
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;
  const g: Record<string, number> = {};

  const secret = rnd(), hashlock = ethers.sha256(secret);
  const a = htlc.makeKeyPair(), b = htlc.makeKeyPair();
  const locktime = (await btc.getBlockCount()) + 5;
  const script = htlc.buildHtlcScript({ hash: Buffer.from(hashlock.slice(2), "hex"),
    redeemerPub: Buffer.from(a.publicKey), refunderPub: Buffer.from(b.publicKey), locktime });
  const h = htlc.htlcFromScript(script);
  const id = rnd();
  g.propose = await gasOf(swap.propose(id, alice.address, bob.address, vE, vBsats, hashlock, T_E, T_B));
  g.lockEth = await gasOf(swap.connect(alice).lockEth(id, { value: vE }));
  const fund = await btc.sendToAddress(h.address, amtBtc);
  await btc.generateToAddress(1, await btc.getNewAddress());
  const lp = await buildMerkleProof(btc, (await btc.getTransaction(fund)).blockhash, fund);
  const o = await htlc.findHtlcOutput(btc, fund, h.address);
  g.submitHeader = await gasOf(btcMirror.submitHeader(lp.header, lp.height));
  g.mirrorBtcLock = await gasOf(swap.mirrorBtcLock(id, await htlc.strippedTxHex(btc, fund), "0x" + script.toString("hex"), o.vout, lp.blockHashLE, lp.proof, lp.index));
  const redeemHex = htlc.buildRedeemTx({ prevTxid: fund, prevVout: o.vout, prevValueSats: o.valueSats,
    redeemScript: script, secret: Buffer.from(secret.slice(2), "hex"), toAddress: await btc.getNewAddress(), feeSats: 2000, signer: a });
  const rtx = await btc.sendRawTransaction(redeemHex);
  await btc.generateToAddress(1, await btc.getNewAddress());
  const rp = await buildMerkleProof(btc, (await btc.getTransaction(rtx)).blockhash, rtx);
  await (await btcMirror.submitHeader(rp.header, rp.height)).wait();
  g.mirrorBtcRedeem = await gasOf(swap.mirrorBtcRedeem(id, secret, rp.blockHashLE, rp.txidLE, rp.proof, rp.index));
  g.finalizeRedeem = await gasOf(swap.finalizeRedeem(id));

  console.log(JSON.stringify(g, null, 2));
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
