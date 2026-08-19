/**
 * Measure the vanilla HTLC baseline (HtlcVanilla) — lock / redeem / refund gas —
 * on the same EVM. Verifies each path settles correctly. Out: baseline gas map.
 * Run: npx hardhat run scripts/measureVanilla.ts
 */
import { ethers } from "hardhat";

const gasOf = async (p: Promise<any>) => Number((await (await p).wait()).gasUsed);
const rnd = () => ethers.hexlify(ethers.randomBytes(32));

async function main() {
  await ethers.provider.send("hardhat_reset", []);
  const [deployer, alice, bob] = await ethers.getSigners();
  const htlc: any = await (await ethers.getContractFactory("HtlcVanilla")).deploy();
  const vE = ethers.parseEther("0.001");
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const g: Record<string, number> = {};

  // ---- lock + redeem (happy) ----
  const secret = rnd(), H = ethers.sha256(secret);
  const id = rnd();
  g.lock = await gasOf(htlc.connect(alice).lock(id, bob.address, H, now + 100000, { value: vE }));
  const bob0 = await ethers.provider.getBalance(bob.address);
  g.redeem = await gasOf(htlc.connect(deployer).redeem(id, secret));
  const bob1 = await ethers.provider.getBalance(bob.address);
  const redeemOk = (bob1 - bob0) === vE;

  // ---- lock + refund ----
  const id2 = rnd(), H2 = ethers.sha256(rnd());
  await (await htlc.connect(alice).lock(id2, bob.address, H2, now + 100000, { value: vE })).wait();
  await ethers.provider.send("evm_setNextBlockTimestamp", [now + 100001]);
  await ethers.provider.send("evm_mine", []);
  const a0 = await ethers.provider.getBalance(alice.address);
  g.refund = await gasOf(htlc.connect(deployer).refund(id2));
  const a1 = await ethers.provider.getBalance(alice.address);
  const refundOk = (a1 - a0) === vE;

  console.log(JSON.stringify(g, null, 2));
  console.log(`redeem paid Bob: ${redeemOk}  |  refund paid Alice: ${refundOk}`);
  const fs = require("fs");
  fs.writeFileSync("Result/Scalability/vanilla_htlc.json",
    JSON.stringify({ generatedAt: new Date().toISOString(), contract: "HtlcVanilla", gas: g, redeemOk, refundOk }, null, 2));
  console.log("wrote Result/Scalability/vanilla_htlc.json");
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
