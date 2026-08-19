/**
 * Cross-check the healthy vs deadlock concurrent scenarios: run both at N and
 * verify EVERY swap reaches the correct terminal AND that ETH really moves the
 * right way (Bob paid on healthy; Alice refunded, Bob nothing on deadlock).
 * Run: COUNT=25 npx hardhat run scripts/verifyAttack.ts
 */
import { ethers } from "hardhat";
import { BtcSimNode } from "../src/btc/simnode";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";

const N = parseInt(process.env.COUNT || "25", 10);

async function scenario(healthy: boolean) {
  await ethers.provider.send("hardhat_reset", []);
  const [deployer, alice, bob] = await ethers.getSigners();
  const btcMirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy();
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2")).deploy(await btcMirror.getAddress());
  const btc = new BtcSimNode(N + 60);
  const vE = ethers.parseEther("0.001"); const vBsats = 100000; const amtBtc = 0.001;
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const T_B = now + 5000, T_E = now + 100000;

  const S: any[] = [];
  for (let i = 0; i < N; i++) {
    const secret = ethers.hexlify(ethers.randomBytes(32)), hashlock = ethers.sha256(secret);
    const aliceBtc = htlc.makeKeyPair(), bobBtc = htlc.makeKeyPair();
    const locktime = (await btc.getBlockCount()) + 5;
    const script = htlc.buildHtlcScript({ hash: Buffer.from(hashlock.slice(2), "hex"),
      redeemerPub: Buffer.from(aliceBtc.publicKey), refunderPub: Buffer.from(bobBtc.publicKey), locktime });
    S.push({ secret, hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)), h: htlc.htlcFromScript(script), script, aliceBtc, bobBtc, locktime });
  }
  for (const s of S) s.fundTxid = await btc.sendToAddress(s.h.address, amtBtc);
  await btc.generateToAddress(1, await btc.getNewAddress());
  const lb = (await btc.getTransaction(S[0].fundTxid)).blockhash;
  for (const s of S) { s.lockProof = await buildMerkleProof(btc, lb, s.fundTxid);
    const o = await htlc.findHtlcOutput(btc, s.fundTxid, s.h.address); s.vout = o.vout; s.valueSats = o.valueSats;
    s.rawHex = await htlc.strippedTxHex(btc, s.fundTxid); s.scriptHex = "0x" + s.script.toString("hex"); }
  if (healthy) for (const s of S) { const hex = htlc.buildRedeemTx({ prevTxid: s.fundTxid, prevVout: s.vout, prevValueSats: s.valueSats, redeemScript: s.script, secret: Buffer.from(s.secret.slice(2), "hex"), toAddress: await btc.getNewAddress(), feeSats: 2000, signer: s.aliceBtc }); s.spendTxid = await btc.sendRawTransaction(hex); }
  else { const need = S[0].locktime - (await btc.getBlockCount()); if (need > 0) await btc.generateToAddress(need + 1, await btc.getNewAddress());
    for (const s of S) { const hex = htlc.buildRefundTx({ prevTxid: s.fundTxid, prevVout: s.vout, prevValueSats: s.valueSats, redeemScript: s.script, toAddress: await btc.getNewAddress(), feeSats: 2000, signer: s.bobBtc, locktime: s.locktime }); s.spendTxid = await btc.sendRawTransaction(hex); } }
  await btc.generateToAddress(1, await btc.getNewAddress());
  const sb = (await btc.getTransaction(S[0].spendTxid)).blockhash;
  for (const s of S) s.spendProof = await buildMerkleProof(btc, sb, s.spendTxid);

  const bob0 = await ethers.provider.getBalance(bob.address);
  const cbal0 = await ethers.provider.getBalance(await swap.getAddress());
  for (const s of S) await (await swap.propose(s.swapId, alice.address, bob.address, vE, vBsats, s.hashlock, T_E, T_B)).wait();
  for (const s of S) await (await swap.connect(alice).lockEth(s.swapId, { value: vE })).wait();
  await (await btcMirror.submitHeader(S[0].lockProof.header, S[0].lockProof.height)).wait();
  for (const s of S) await (await swap.mirrorBtcLock(s.swapId, s.rawHex, s.scriptHex, s.vout, s.lockProof.blockHashLE, s.lockProof.proof, s.lockProof.index)).wait();
  const cbalLocked = await ethers.provider.getBalance(await swap.getAddress());
  if (healthy) {
    await (await btcMirror.submitHeader(S[0].spendProof.header, S[0].spendProof.height)).wait();
    for (const s of S) await (await swap.mirrorBtcRedeem(s.swapId, s.secret, s.spendProof.blockHashLE, s.spendProof.txidLE, s.spendProof.proof, s.spendProof.index)).wait();
    for (const s of S) await (await swap.finalizeRedeem(s.swapId)).wait();
  } else {
    await ethers.provider.send("evm_increaseTime", [100001]); await ethers.provider.send("evm_mine", []);
    for (const s of S) await (await swap.refund(s.swapId)).wait();
    await (await btcMirror.submitHeader(S[0].spendProof.header, S[0].spendProof.height)).wait();
    for (const s of S) await (await swap.mirrorBtcRefund(s.swapId, s.spendProof.blockHashLE, s.spendProof.txidLE, s.spendProof.proof, s.spendProof.index)).wait();
  }
  // check ALL terminals
  const wantE = healthy ? 4 : 5, wantB = healthy ? 2 : 3;
  let good = 0;
  for (const s of S) { const st = await swap.getSwap(s.swapId); if (Number(st[7]) === wantE && Number(st[8]) === wantB) good++; }
  const bob1 = await ethers.provider.getBalance(bob.address);
  const cbal1 = await ethers.provider.getBalance(await swap.getAddress());
  const bobDelta = bob1 - bob0;
  console.log(`\n== ${healthy ? "HEALTHY" : "DEADLOCK"} (N=${N}) ==`);
  console.log(`  terminals correct: ${good}/${N}  (want E${wantE}/B${wantB})`);
  console.log(`  contract escrow: +${ethers.formatEther(cbalLocked - cbal0)} after lock -> ${ethers.formatEther(cbal1 - cbal0)} after settle (should be ~0)`);
  console.log(`  Bob ETH delta: ${ethers.formatEther(bobDelta)}  (expect ${healthy ? "+" + ethers.formatEther(vE * BigInt(N)) : "0"})`);
  return { good, N, bobDelta, healthy, expectedBob: healthy ? vE * BigInt(N) : 0n };
}

async function main() {
  const h = await scenario(true);
  const d = await scenario(false);
  const pass = h.good === N && d.good === N && h.bobDelta === h.expectedBob && d.bobDelta === 0n;
  console.log(`\n==== VERDICT: ${pass ? "PASS" : "FAIL"} ====`);
  console.log(`  healthy ${h.good}/${N} E4/B2, Bob +${ethers.formatEther(h.bobDelta)} ETH`);
  console.log(`  deadlock ${d.good}/${N} E5/B3, Bob +${ethers.formatEther(d.bobDelta)} ETH (Alice refunded)`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
