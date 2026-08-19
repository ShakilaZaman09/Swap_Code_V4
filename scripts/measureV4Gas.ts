/**
 * Per-transition gas for SwapStateMachineV4 on the happy path, plus deploy cost.
 * Deterministic and reproducible: same solc, same optimiser settings, synthetic
 * regtest-difficulty Bitcoin data built by test/btcFixtures.ts.
 *
 * Run: npx hardhat run scripts/measureV4Gas.ts
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "../test/btcFixtures";

const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
const VB = 1_000_000n;
const VE = ethers.parseEther("1");

async function main() {
  const [deployer, alice, bob] = await ethers.getSigners();
  const chain = new BtcChain(100);

  const Mirror = await ethers.getContractFactory("BTCMirror");
  const mirror: any = await Mirror.deploy(MIN_CONF);
  const mirrorGas = (await ethers.provider.getTransactionReceipt(
    mirror.deploymentTransaction()!.hash))!.gasUsed;

  const Swap = await ethers.getContractFactory("SwapStateMachineV2");
  const swap: any = await Swap.deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  const swapGas = (await ethers.provider.getTransactionReceipt(
    swap.deploymentTransaction()!.hash))!.gasUsed;

  const Base = await ethers.getContractFactory("SwapStateMachineBase");
  const base: any = await Base.deploy(await mirror.getAddress());
  const baseGas = (await ethers.provider.getTransactionReceipt(
    base.deploymentTransaction()!.hash))!.gasUsed;

  const g: Record<string, number> = {};
  const rec = async (name: string, p: Promise<any>) => {
    const r = await (await p).wait();
    g[name] = Number(r.gasUsed);
    return r;
  };
  const sync = async () => {
    for (const b of chain.blocks.slice(1)) {
      if (!(await mirror.known(hex(b.hash)))) {
        const r = await (await (mirror as any).submitHeader(hex(b.header), b.height)).wait();
        g.submitHeader = Number(r.gasUsed); // last one wins; all are equivalent
      }
    }
  };

  const secret = ethers.hexlify(ethers.randomBytes(32));
  const H = ethers.sha256(secret);
  const swapId = ethers.hexlify(ethers.randomBytes(32));
  const cltv = chain.anchor.height + 20;
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const TE = now + 100_000;
  const TB = now + 5_000;

  await rec("propose", swap.propose(swapId, alice.address, bob.address, VE, VB, H, TE, TB));
  await rec("lockEth", swap.connect(alice).lockEth(swapId, { value: VE }));

  const script = htlcScript(H, cltv);
  const lockRaw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
  const lockId = txid(lockRaw);
  const lockBlk = chain.add([lockId]);
  chain.confirm(MIN_CONF);
  await sync();
  let p = chain.proofFor(lockBlk, 0);
  await rec("mirrorBtcLock",
    swap.mirrorBtcLock(swapId, hex(lockRaw), hex(script), 0, p.blockHashLE, p.proof, p.index));

  const rdRaw = buildTx([{ txid: lockId, vout: 0 }],
    [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x33)) }]);
  const rdBlk = chain.add([txid(rdRaw)]);
  chain.confirm(MIN_CONF);
  await sync();
  p = chain.proofFor(rdBlk, 0);
  await rec("mirrorBtcRedeem",
    swap.mirrorBtcRedeem(swapId, secret, hex(rdRaw), p.blockHashLE, p.proof, p.index));

  await rec("finalizeRedeem", swap.finalizeRedeem(swapId));

  // refund measured on a second swap that never sees a Bitcoin redeem
  const id2 = ethers.hexlify(ethers.randomBytes(32));
  const s2 = ethers.hexlify(ethers.randomBytes(32));
  const H2 = ethers.sha256(s2);
  await (await swap.propose(id2, alice.address, bob.address, VE, VB, H2, TE, TB)).wait();
  await (await swap.connect(alice).lockEth(id2, { value: VE })).wait();
  await ethers.provider.send("evm_setNextBlockTimestamp", [TE + 1]);
  await ethers.provider.send("evm_mine", []);
  await rec("refund", swap.refund(id2));

  const swapTotal = g.propose + g.lockEth + g.submitHeader * 2 + g.mirrorBtcLock
                  + g.mirrorBtcRedeem + g.finalizeRedeem;

  const out = {
    generatedAt: new Date().toISOString(),
    solc: "0.8.24", optimizer: { enabled: true, runs: 200, viaIR: true }, evmVersion: "cancun",
    minConf: MIN_CONF,
    deploy: {
      BTCMirror: Number(mirrorGas),
      SwapStateMachineV2: Number(swapGas),
      SwapStateMachineBase: Number(baseGas),
    },
    ethGasByState: g,
    fullSwapTotal: swapTotal,
    fullSwapTotalExcludingHeaders: swapTotal - g.submitHeader * 2,
  };
  fs.mkdirSync("New_Result_V4", { recursive: true });
  fs.writeFileSync("New_Result_V4/per_state_cost_v4.json", JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
