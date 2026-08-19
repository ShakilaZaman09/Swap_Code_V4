/**
 * DEADLOCK-RECOVERY cost profile: the real on-chain gas of each rollback primitive
 * R1..R5 of SwapStateMachineV2, measured by driving a real coupled swap (Hardhat EVM
 * + Bitcoin Core regtest, real SPV proofs) into each recovery scenario.
 *
 *   R1 refund          E2 --(t>=TE, b!=B2)-->        E5     backward recovery
 *   R2 finalizeRedeem  E3 --(permissionless)-->      E4     forward recovery
 *   R3 flagReorg+escape E2 -> ER --(t>=TR)-->        E5     reorg hold
 *   R4 openDispute+resolve E2 -> ED --(verdict)-> E4 | E5   boundary dispute
 *   R5 reject          propose(TB>=TE) -> ES/BS             setup rejection
 *
 * Out: Result/Deadlock/recovery_gas.json
 * Run: npx hardhat run scripts/measureRecoveryGas.ts --network localhost   (needs bitcoind)
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount } from "../src/config";
import { loadDeployments, newSecret } from "./common";

async function main() {
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  const btcMirror: any = await ethers.getContractAt("BTCMirror", dep.btcMirror);
  const verifier: any = await ethers.getContractAt("EthLockVerifier", dep.ethLockVerifier);
  const [, alice, bob] = await ethers.getSigners();
  const rpc = new BtcRpc(btcRpcConfig);
  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const gasOf = async (p: Promise<any>) => Number((await (await p).wait()).gasUsed);
  const now = async () => (await ethers.provider.getBlock("latest"))!.timestamp;
  const warpTo = async (t: number) => { await ethers.provider.send("evm_setNextBlockTimestamp", [t]); await ethers.provider.send("evm_mine", []); };
  const amount = ethers.parseEther("1.0");
  const vBsats = Math.round(btcSwapAmount * 1e8);

  // drive a fresh swap to E2 (propose -> lockEth -> fund BTC HTLC+OP_RETURN -> submitHeader -> mirrorBtcLock)
  async function toE2() {
    const { secret, hashlock } = newSecret();
    const id = ethers.hexlify(ethers.randomBytes(32));
    const base = await now();
    const T_B = base + 5000, T_E = base + 100000;
    const a = htlc.makeKeyPair(), b = htlc.makeKeyPair();
    const lt = (await rpc.getBlockCount()) + 10;
    const script = htlc.buildHtlcScript({ hash: Buffer.from(hashlock.slice(2), "hex"),
      redeemerPub: Buffer.from(a.publicKey), refunderPub: Buffer.from(b.publicKey), locktime: lt });
    const h = htlc.htlcFromScript(script);
    await (await swap.propose(id, alice.address, bob.address, amount, vBsats, hashlock, T_E, T_B)).wait();
    await (await swap.connect(alice).lockEth(id, { value: amount })).wait();
    const fundTxid = await htlc.fundHtlcWithOpReturn(rpc, h.address, btcSwapAmount, await verifier.ethLockCommitment(id));
    await mine(1);
    const o = await htlc.findHtlcOutput(rpc, fundTxid, h.address);
    const lp = await buildMerkleProof(rpc, (await rpc.getTransaction(fundTxid)).blockhash, fundTxid);
    await (await btcMirror.submitHeader(lp.header, lp.height)).wait();
    await (await swap.mirrorBtcLock(id, await htlc.strippedTxHex(rpc, fundTxid), "0x" + script.toString("hex"), o.vout, lp.blockHashLE, lp.proof, lp.index)).wait();
    return { id, secret, hashlock, T_E, T_B, script, fundTxid, o, a };
  }
  // extend a E2 swap to E3 (btcRedeem -> submitHeader -> mirrorBtcRedeem)
  async function toE3(s: any) {
    const hex = htlc.buildRedeemTx({ prevTxid: s.fundTxid, prevVout: s.o.vout, prevValueSats: s.o.valueSats,
      redeemScript: s.script, secret: Buffer.from(s.secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(), feeSats: 2000, signer: s.a });
    const redeemTxid = await rpc.sendRawTransaction(hex); await mine(1);
    const rp = await buildMerkleProof(rpc, (await rpc.getTransaction(redeemTxid)).blockhash, redeemTxid);
    await (await btcMirror.submitHeader(rp.header, rp.height)).wait();
    await (await swap.mirrorBtcRedeem(s.id, s.secret, rp.blockHashLE, rp.txidLE, rp.proof, rp.index)).wait();
  }
  const g: Record<string, number> = {};

  // ---- R1 timelock refund (E2 -> E5) ----
  { const s = await toE2(); await warpTo(s.T_E + 1); g.R1_refund = await gasOf(swap.refund(s.id)); }

  // ---- R2 finalizeRedeem (E3 -> E4) ----
  { const s = await toE2(); await toE3(s); g.R2_finalizeRedeem = await gasOf(swap.finalizeRedeem(s.id)); }

  // ---- R3 reorg hold + escape (E2 -> ER -> E5) ----
  { const s = await toE2();
    g.R3_flagReorg = await gasOf(swap.connect(alice).flagReorg(s.id));
    const TR = Number((await swap.swaps(s.id)).TR);
    await warpTo(TR + 1);
    g.R3_reorgEscape = await gasOf(swap.reorgEscape(s.id)); }

  // ---- R4 dispute + verdict (E2 -> ED -> E4 claim) ----
  { const s = await toE2();
    g.R4_openDispute = await gasOf(swap.connect(alice).openDispute(s.id));
    g.R4_resolveClaim = await gasOf(swap.resolveDispute(s.id, s.secret)); }         // valid secret -> pays Bob (E4)
  // ---- R4 dispute + verdict (E2 -> ED -> E5 refund) ----
  { const s = await toE2();
    await gasOf(swap.connect(alice).openDispute(s.id));
    await warpTo(s.T_E + 1);
    g.R4_resolveRefund = await gasOf(swap.resolveDispute(s.id, ethers.ZeroHash)); }   // no secret, t>=TE -> refund (E5)

  // ---- R5 setup rejection (propose with TB>=TE -> ES/BS) ----
  { const { hashlock } = newSecret(); const id = ethers.hexlify(ethers.randomBytes(32)); const base = await now();
    g.R5_reject = await gasOf(swap.propose(id, alice.address, bob.address, amount, vBsats, hashlock, base + 100, base + 5000)); } // TB>=TE

  const out = {
    generatedAt: new Date().toISOString(),
    network: { evm: "hardhat localhost", btc: "bitcoin core regtest" },
    note: "On-chain gas of each deadlock-recovery primitive R1..R5, measured on a real coupled swap. " +
          "R3/R4 are two-step (open + resolve); totals sum both. All recovery triggers are permissionless " +
          "except flagReorg/openDispute (party-only, anti-griefing); their resolvers are permissionless.",
    gas: g,
    totals: {
      "R1 refund": g.R1_refund,
      "R2 finalize": g.R2_finalizeRedeem,
      "R3 reorg": g.R3_flagReorg + g.R3_reorgEscape,
      "R4 dispute": g.R4_openDispute + g.R4_resolveClaim,
      "R5 reject": g.R5_reject,
    },
  };
  fs.mkdirSync("Result/Deadlock", { recursive: true });
  fs.writeFileSync("Result/Deadlock/recovery_gas.json", JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out.totals, null, 2));
  console.log("wrote Result/Deadlock/recovery_gas.json");
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
