/**
 * CONTENTION UNDER LOAD for SwapStateMachineV2 (V4) — the performance question the race
 * section leaves open: mutual exclusion is correct, but what does it COST, and does
 * correctness survive concurrency?
 *
 * Real testbed throughout: live Hardhat EVM + Bitcoin Core regtest, real P2WSH HTLCs,
 * real SPV inclusion proofs buried to minConf. No simulated concurrency: every batch is
 * placed in the mempool with automine OFF and mined as ONE block.
 *
 * EXPERIMENT A — swap scaling.  N concurrent swaps, all parked at E3/B2, each attacked in
 * the same block by a conflicting refund (the grab-both attempt):
 *     N x [ finalizeRedeem (HI fee) ,  refund (LO fee) ]  -> one block
 *   measures: settlements committed, attacks blocked, gas per settlement, gas burned by
 *   the blocked attacks, block occupancy, and whether Bob is credited exactly N*vE.
 *
 * EXPERIMENT B — attacker scaling.  ONE swap, k attackers racing the single settlement in
 * the same block:
 *     1 x finalizeRedeem (HI)  +  k x refund (LO)  -> one block
 *   measures: whether exactly one settlement survives regardless of k, and who pays.
 *
 * The claim being tested: the guard is O(1) per swap, its cost is paid by the attacker,
 * and neither fairness nor value conservation degrades with N or k.
 *
 * Out: Result/RaceCondition/concurrency_v4.json
 * Run: NS=1,2,4,8,16,32 KS=1,2,4,8,16 npx hardhat run scripts/concurrencyMatrix.ts --network localhost
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount } from "../src/config";
import { loadDeployments, newSecret } from "./common";

const NS = (process.env.NS || "1,2,4,8,16,32").split(",").map(Number);
const KS = (process.env.KS || "1,2,4,8,16").split(",").map(Number);
const MIN_CONF = Number(process.env.BTC_MIN_CONF || 3);
const BLOCK_GAS_LIMIT = 30_000_000;   // mainnet reference for occupancy

async function main() {
  const p = ethers.provider;
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  const btcMirror: any = await ethers.getContractAt("BTCMirror", dep.btcMirror);
  const verifier: any = await ethers.getContractAt("EthLockVerifier", dep.ethLockVerifier);
  const signers = await ethers.getSigners();
  const [, alice, bob] = signers;
  const attackers = signers.slice(3);            // everyone else races
  const rpc = new BtcRpc(btcRpcConfig);

  const amount = ethers.parseEther("1.0");
  const vBsats = Math.round(btcSwapAmount * 1e8);
  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const now = async () => (await p.getBlock("latest"))!.timestamp;

  const BASE = { maxFeePerGas: 200_000_000_000n, gasLimit: 1_200_000n };
  const HI = { ...BASE, maxPriorityFeePerGas: 60_000_000_000n };
  const LO = { ...BASE, maxPriorityFeePerGas: 1_000_000_000n };

  const tx = async (c: Promise<any>) => (await (await c).wait());
  const proofOf = async (txid: string) => {
    const pr: any = await buildMerkleProof(rpc, (await rpc.getTransaction(txid)).blockhash, txid);
    pr.rawHex = await htlc.strippedTxHex(rpc, txid);
    return pr;
  };
  /** submit a header and bury it to minConf, exactly as a relayer would */
  const header = async (pr: any) => {
    await tx(btcMirror.submitHeader(pr.header, pr.height));
    const target = pr.height + MIN_CONF - 1;
    while ((await rpc.getBlockCount()) < target) await mine(1);
    for (let h = pr.height + 1; h <= target; h++) {
      const hh = await rpc.getBlockHash(h);
      await tx(btcMirror.submitHeader("0x" + (await rpc.getBlockHeader(hh, false)), h));
    }
  };

  /** drive ONE swap all the way to E3/B2 with a real HTLC and a real redeem */
  async function toE3B2() {
    const { secret, hashlock } = newSecret();
    const P = { secret, H: hashlock, swapId: ethers.hexlify(ethers.randomBytes(32)) };
    const n = await now();
    const T = { TE: n + 100000, TB: n + 5000 };
    await tx(swap.propose(P.swapId, alice.address, bob.address, amount, vBsats, P.H, T.TE, T.TB));
    await tx(swap.connect(alice).lockEth(P.swapId, { value: amount }));

    const a = htlc.makeKeyPair(), b = htlc.makeKeyPair();
    const lt = (await rpc.getBlockCount()) + 10;
    const script = htlc.buildHtlcScript({ hash: Buffer.from(P.H.slice(2), "hex"),
      redeemerPub: Buffer.from(a.publicKey), refunderPub: Buffer.from(b.publicKey), locktime: lt });
    const h = htlc.htlcFromScript(script);
    const fundTxid = await htlc.fundHtlcWithOpReturn(rpc, h.address, btcSwapAmount,
      await verifier.ethLockCommitment(P.swapId));
    await mine(1);
    const o = await htlc.findHtlcOutput(rpc, fundTxid, h.address);
    const lp = await proofOf(fundTxid);
    await header(lp);
    await tx(swap.mirrorBtcLock(P.swapId, lp.rawHex, "0x" + script.toString("hex"), o.vout,
      lp.blockHashLE, lp.proof, lp.index));

    const redeemHex = htlc.buildRedeemTx({ prevTxid: fundTxid, prevVout: o.vout,
      prevValueSats: o.valueSats, redeemScript: script,
      secret: Buffer.from(P.secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(),
      feeSats: 2000, signer: a });
    const rtxid = await rpc.sendRawTransaction(redeemHex); await mine(1);
    const rp = await proofOf(rtxid);
    await header(rp);
    await tx(swap.mirrorBtcRedeem(P.swapId, P.secret, rp.rawHex, rp.blockHashLE, rp.proof, rp.index));
    return P;
  }

  const out: any = {
    testbed: "live Hardhat EVM + Bitcoin Core regtest; real P2WSH HTLCs; real SPV proofs buried to minConf",
    method: "automine OFF, whole batch into the mempool, ONE block mined containing all of it; " +
            "settlement in the HI priority lane, conflicting refunds in the LO lane",
    blockGasLimitRef: BLOCK_GAS_LIMIT, swapScaling: [], attackerScaling: [],
  };

  // ------------------------------------------------------------ EXPERIMENT A
  console.log("\nEXPERIMENT A — N concurrent swaps, each attacked in the same block\n");
  console.log("     N   block(s)  settled  attacksBlocked   gas/settle   gasBurnedByAttacks   bobExact");
  for (const N of NS) {
    const Ps: any[] = [];
    for (let i = 0; i < N; i++) Ps.push(await toE3B2());

    const b0 = await p.getBalance(bob.address);
    await p.send("evm_setAutomine", [false]);
    const sent: any[] = [];
    try {
      for (let i = 0; i < N; i++) {
        sent.push(["settle", await swap.connect(attackers[0]).finalizeRedeem(Ps[i].swapId, HI)]);
        sent.push(["attack", await swap.connect(attackers[1]).refund(Ps[i].swapId, LO)]);
      }
      await p.send("evm_mine", []);
    } finally { await p.send("evm_setAutomine", [true]); }

    const blocks = new Set<number>();
    let settled = 0, blocked = 0, gasSettle = 0n, gasAttack = 0n, blockGas = 0n;
    for (const [kind, t] of sent) {
      const r = (await p.getTransactionReceipt(t.hash))!;
      blocks.add(r.blockNumber);
      blockGas += BigInt(r.gasUsed);
      if (kind === "settle") { if (r.status === 1) settled++; gasSettle += BigInt(r.gasUsed); }
      else { if (r.status === 0) blocked++; gasAttack += BigInt(r.gasUsed); }
    }
    const bobNet = (await p.getBalance(bob.address)) - b0;
    const exact = bobNet === amount * BigInt(N);
    const perSettle = Number(gasSettle) / N;
    const row = {
      N, blocksUsed: [...blocks], singleBlock: blocks.size === 1,
      settlementsCommitted: settled, attacksBlocked: blocked,
      gasPerSettlement: Math.round(perSettle),
      gasBurnedByBlockedAttacks: Number(gasAttack),
      wastedGasShare: Number(gasAttack) / Number(gasSettle + gasAttack),
      blockGasUsed: Number(blockGas),
      swapsPerMainnetBlock: Math.floor(BLOCK_GAS_LIMIT / (Number(gasSettle + gasAttack) / N)),
      allFair: settled === N && blocked === N,
      bobCreditedWei: bobNet.toString(), bobCreditedExact: exact,
    };
    out.swapScaling.push(row);
    console.log(`  ${String(N).padStart(4)}   ${String(blocks.size).padStart(6)}   ${String(settled).padStart(6)}  ` +
      `${String(blocked).padStart(13)}   ${String(row.gasPerSettlement).padStart(10)}   ` +
      `${String(row.gasBurnedByBlockedAttacks).padStart(18)}   ${exact ? "yes" : "NO"}`);
  }

  // ------------------------------------------------------------ EXPERIMENT B
  console.log("\nEXPERIMENT B — one swap, k attackers racing the single settlement\n");
  console.log("     k   block(s)  settlements  attacksBlocked   gas/settle   attackerGasBurned");
  for (const k of KS) {
    const P = await toE3B2();
    await p.send("evm_setAutomine", [false]);
    const sent: any[] = [];
    try {
      sent.push(["settle", await swap.connect(attackers[0]).finalizeRedeem(P.swapId, HI)]);
      for (let i = 0; i < k; i++)
        sent.push(["attack", await swap.connect(attackers[1 + (i % (attackers.length - 1))]).refund(P.swapId, LO)]);
      await p.send("evm_mine", []);
    } finally { await p.send("evm_setAutomine", [true]); }

    const blocks = new Set<number>();
    let settled = 0, blocked = 0, gasSettle = 0n, gasAttack = 0n;
    for (const [kind, t] of sent) {
      const r = (await p.getTransactionReceipt(t.hash))!;
      blocks.add(r.blockNumber);
      if (kind === "settle") { if (r.status === 1) settled++; gasSettle += BigInt(r.gasUsed); }
      else { if (r.status === 0) blocked++; gasAttack += BigInt(r.gasUsed); }
    }
    const row = { k, blocksUsed: [...blocks], singleBlock: blocks.size === 1,
      settlementsCommitted: settled, attacksBlocked: blocked,
      exactlyOneSettlement: settled === 1,
      gasPerSettlement: Number(gasSettle), attackerGasBurned: Number(gasAttack),
      attackerCostPerBlockedAttempt: k ? Math.round(Number(gasAttack) / k) : 0 };
    out.attackerScaling.push(row);
    console.log(`  ${String(k).padStart(4)}   ${String(blocks.size).padStart(6)}   ${String(settled).padStart(10)}  ` +
      `${String(blocked).padStart(13)}   ${String(row.gasPerSettlement).padStart(10)}   ${String(row.attackerGasBurned).padStart(16)}`);
  }

  out.summary = {
    swapLevels: NS, attackerLevels: KS,
    allSingleBlock: out.swapScaling.every((r: any) => r.singleBlock) &&
                    out.attackerScaling.every((r: any) => r.singleBlock),
    allSettlementsCorrect: out.swapScaling.every((r: any) => r.allFair && r.bobCreditedExact),
    exactlyOneSettlementAlways: out.attackerScaling.every((r: any) => r.exactlyOneSettlement),
    gasPerSettlementSpread: {
      min: Math.min(...out.swapScaling.map((r: any) => r.gasPerSettlement)),
      max: Math.max(...out.swapScaling.map((r: any) => r.gasPerSettlement)),
    },
  };
  fs.mkdirSync("Result/RaceCondition", { recursive: true });
  fs.writeFileSync("Result/RaceCondition/concurrency_v4.json", JSON.stringify(out, null, 2));
  console.log("\nsummary:", JSON.stringify(out.summary, null, 2));
  console.log("\n  Saved -> Result/RaceCondition/concurrency_v4.json");
}

main().catch((e) => { console.error(e); process.exit(1); });
