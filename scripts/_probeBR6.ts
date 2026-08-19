import { ethers } from "hardhat";
import { loadDeployments } from "./common";
async function main() {
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  // read getRecovery both by NAME and by INDEX for a swap that is in a hold
  const ids = await swap.queryFilter(swap.filters.Transition(), 0, "latest");
  const seen = new Set<string>();
  for (const ev of ids.reverse()) {
    const id = ev.args[0];
    if (seen.has(id)) continue; seen.add(id);
    const s: any = await swap.swaps(id);
    if (Number(s.e) !== 6) continue;                    // ER only
    const r: any = await swap.getRecovery(id);
    console.log("swap", id.slice(0, 10),
      "| e =", Number(s.e), " b =", Number(s.b),
      "| byName reorgPrev =", String(r.reorgPrev), " bPrev =", String(r.bPrev), " heldE =", String(r.heldE),
      "| byIndex [0]=", String(r[0]), " [1]=", String(r[1]), " [4]=", String(r[4]));
    if (seen.size > 400) break;
  }
  console.log("ER swaps inspected:", [...seen].length);
}
main().catch(e => { console.error(e); process.exit(1); });
