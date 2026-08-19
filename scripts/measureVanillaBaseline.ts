/**
 * Vanilla-HTLC cost baseline for the Scalability figure's LIMITS section.
 *
 * Measures {HtlcVanilla} — the classic single-chain hashed-timelock primitive, with no
 * cross-chain mirror, no SPV verification and no state machine — on the SAME EVM, the
 * SAME solc settings and the SAME escrow value as SwapStateMachineV2, so that the
 * difference is the price of the synchronisation + dependability layers and not of a
 * different compiler or a different amount of ETH.
 *
 * It deploys fresh and does NOT call hardhat_reset, so it is safe to run against the
 * shared standalone node (scripts/measureVanilla.ts resets the chain and must not be).
 *
 * Run: npx hardhat run scripts/measureVanillaBaseline.ts --network localhost
 * Out: Final_Result_For_Paper/Scalability/vanilla_htlc.json
 */
import { ethers } from "hardhat";
import * as fs from "fs";

const OUT_DIR = "Final_Result_For_Paper/Scalability";
const gasOf = async (p: Promise<any>) => Number((await (await p).wait()).gasUsed);
const rnd = () => ethers.hexlify(ethers.randomBytes(32));

async function main() {
  const net = await ethers.provider.getNetwork();
  const [deployer, alice, bob] = await ethers.getSigners();

  const F = await ethers.getContractFactory("HtlcVanilla");
  const htlc: any = await F.deploy();
  await htlc.waitForDeployment();
  const deployGas = Number(
    (await ethers.provider.getTransactionReceipt(htlc.deploymentTransaction()!.hash))!.gasUsed);

  // Same escrow value the Scalability harnesses use for lockEth.
  const vE = ethers.parseEther("1.0");
  const g: Record<string, number> = { deploy: deployGas };

  // ---- happy path: lock + redeem ----
  const secret = rnd(), H = ethers.sha256(secret), id = rnd();
  let now = (await ethers.provider.getBlock("latest"))!.timestamp;
  g.lock = await gasOf(htlc.connect(alice).lock(id, bob.address, H, now + 100000, { value: vE }));
  const bob0 = await ethers.provider.getBalance(bob.address);
  g.redeem = await gasOf(htlc.connect(deployer).redeem(id, secret));
  const redeemOk = (await ethers.provider.getBalance(bob.address)) - bob0 === vE;

  // ---- abort path: lock + refund after the timelock ----
  const id2 = rnd();
  now = (await ethers.provider.getBlock("latest"))!.timestamp;
  await (await htlc.connect(alice).lock(id2, bob.address, ethers.sha256(rnd()), now + 1000, { value: vE })).wait();
  await ethers.provider.send("evm_setNextBlockTimestamp", [now + 1001]);
  await ethers.provider.send("evm_mine", []);
  const a0 = await ethers.provider.getBalance(alice.address);
  g.refund = await gasOf(htlc.connect(deployer).refund(id2));
  const refundOk = (await ethers.provider.getBalance(alice.address)) - a0 === vE;

  if (!redeemOk) throw new Error("vanilla redeem did not pay the recipient");
  if (!refundOk) throw new Error("vanilla refund did not pay the sender");

  const out = {
    generatedAt: new Date().toISOString(),
    network: `chainId ${net.chainId}`,
    contract: "HtlcVanilla",
    purpose:
      "Cost floor for the ETH leg of a classic atomic swap: hashlock + timelock only, " +
      "no cross-chain state mirror, no SPV, no dependability layer. NOT a dependable " +
      "protocol — quoted only to size what V4 buys and what it costs.",
    ethAmountWei: vE.toString(),
    solc: "0.8.24",
    optimizer: { enabled: true, runs: 200, viaIR: true },
    evmVersion: "cancun",
    correctness: { redeemPaidRecipient: redeemOk, refundPaidSender: refundOk },
    gas: g,
    paths: { completion: g.lock + g.redeem, abort: g.lock + g.refund },
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(`${OUT_DIR}/vanilla_htlc.json`, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  console.log(`\nwrote ${OUT_DIR}/vanilla_htlc.json`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
