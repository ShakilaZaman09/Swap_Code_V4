import { ethers } from "hardhat";
import * as fs from "fs";
const dg = async (c: any) => { await c.waitForDeployment(); return Number((await c.deploymentTransaction().wait()).gasUsed); };
async function main() {
  await ethers.provider.send("hardhat_reset", []);
  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy();
  const gMirror = await dg(mirror);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2")).deploy(await mirror.getAddress());
  const gSwap = await dg(swap);
  const verifier: any = await (await ethers.getContractFactory("EthLockVerifier")).deploy(await swap.getAddress());
  const gVerifier = await dg(verifier);
  const base: any = await (await ethers.getContractFactory("SwapStateMachineBase")).deploy(await mirror.getAddress());
  const gBase = await dg(base);
  const van: any = await (await ethers.getContractFactory("HtlcVanilla")).deploy();
  const gVan = await dg(van);
  const out = { BTCMirror: gMirror, EthLockVerifier: gVerifier, SwapStateMachineV2: gSwap, SwapStateMachineBase: gBase, HtlcVanilla: gVan };
  console.log(JSON.stringify(out, null, 2));
  fs.writeFileSync("Result/Scalability/deploy_cost.json", JSON.stringify({ generatedAt: new Date().toISOString(), gas: out }, null, 2));
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
