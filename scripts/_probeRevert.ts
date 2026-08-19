import { ethers } from "hardhat";

async function main() {
  const [deployer, alice, bob] = await ethers.getSigners();
  const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(3);
  const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
    .deploy(await mirror.getAddress(), 3600, 3600);
  const id = ethers.hexlify(ethers.randomBytes(32));
  const secret = ethers.hexlify(ethers.randomBytes(32));
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  await (await swap.propose(id, alice.address, bob.address, ethers.parseEther("1"),
    1000000, ethers.sha256(secret), now + 100000, now + 5000)).wait();
  await (await swap.connect(alice).lockEth(id, { value: ethers.parseEther("1") })).wait();

  const bn0 = await ethers.provider.getBlockNumber();
  try {
    await swap.refund(id, { gasLimit: 500000 });
    console.log("SEND OK (unexpected)");
  } catch (e: any) {
    console.log("message:", String(e.message).slice(0, 240));
    console.log("e.data:", e.data);
    console.log("parent:", e.parent ? String(e.parent.message || e.parent).slice(0, 200) : "none");
  }
  const bn1 = await ethers.provider.getBlockNumber();
  console.log("blocks", bn0, "->", bn1);
  const blk = await ethers.provider.getBlock(bn1, true);
  console.log("txs in block:", blk!.transactions.length);
  for (const h of blk!.transactions) {
    const rec = await ethers.provider.getTransactionReceipt(h as string);
    console.log("  tx", h, "status", rec!.status, "to", rec!.to, "from", rec!.from, "gasUsed", rec!.gasUsed);
  }
  // decode custom error selector
  try {
    const err = swap.interface.parseError((await (async () => "0x")()) as string);
    void err;
  } catch { /* */ }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
