import { ethers } from "hardhat";
import { loadDeployments } from "./common";
async function main() {
  const dep = loadDeployments();
  const m: any = await ethers.getContractAt("BTCMirror", dep.btcMirror);
  const reorgs = await m.queryFilter(m.filters.Reorg(), 0, "latest");
  console.log("BTCMirror Reorg events (a block was displaced at its height):", reorgs.length);
  for (const r of reorgs.slice(0, 4))
    console.log(`   height ${r.args[2]}  displaced ${r.args[1].slice(0, 20)}…  by ${r.args[0].slice(0, 20)}…`);
}
main().catch((e) => { console.error(e); process.exit(1); });
