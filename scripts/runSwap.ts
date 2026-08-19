/**
 * Coupled end-to-end run of BOTH automata on a real Hardhat EVM + real Bitcoin
 * Core (regtest). M_E is enforced on Ethereum; M_B is the emulated Bitcoin
 * automaton (scriptless: states are evidenced by txs / spending paths / OP_RETURN).
 *
 *   E0 propose      Alice registers terms
 *   E1 lockEth      Alice escrows ETH
 *   B0 propose      Bob derives the P2WSH HTLC address
 *   B1 LOCKED       Bob QUERIES EthLockVerifier (is Alice's ETH locked?),
 *                   commits the ETH-lock stateHash into an OP_RETURN, and funds
 *                   the HTLC (one folded tx) = ETH-lock mirror + BTC lock
 *   E2 mirrorBtcLock    SPV proof of the BTC funding tx -> stored on Ethereum
 *   B2 REDEEMED     Alice spends the redeem-leaf, revealing the secret on Bitcoin
 *   E3 mirrorBtcRedeem  SPV proof of the BTC redeem tx + preimage -> secret stored
 *   E4 ethRedeem    ETH released to Bob
 *
 * Prereqs: `npm run node` (separate shell), `npm run deploy`, and a bitcoind
 * regtest reachable via BTC_RPC_* (see .env.example).
 *
 * Run: npx hardhat run scripts/runSwap.ts --network localhost
 */
import { ethers } from "hardhat";
import { BtcRpc } from "../src/btc/rpc";
import * as htlc from "../src/btc/htlc";
import { buildMerkleProof } from "../src/btc/merkle";
import { btcRpcConfig, btcSwapAmount, ethSwapAmount } from "../src/config";
import { loadDeployments, newSecret, printSwap, section, step } from "./common";

async function main() {
  const dep = loadDeployments();
  const swap: any = await ethers.getContractAt("SwapStateMachineV2", dep.swapStateMachine);
  const btcMirror: any = await ethers.getContractAt("BTCMirror", dep.btcMirror);
  const verifier: any = await ethers.getContractAt("EthLockVerifier", dep.ethLockVerifier);
  const [deployer, alice, bob] = await ethers.getSigners();

  const rpc = new BtcRpc(btcRpcConfig);
  const mine = async (n = 1) => rpc.generateToAddress(n, await rpc.getNewAddress());
  const wait = async (p: Promise<any>) => (await (await p).wait());
  const nowNode = async () => (await ethers.provider.getBlock("latest"))!.timestamp;

  section("SwapStateMachineV2 — coupled ETH-initiated swap (M_E enforced, M_B emulated)");

  const { secret, hashlock } = newSecret();
  const swapId = ethers.hexlify(ethers.randomBytes(32));
  const amount = ethers.parseEther(ethSwapAmount);
  const vBsats = Math.round(btcSwapAmount * 1e8);
  const now = await nowNode();
  const T_B = now + 5000;    // short timelock (BTC leg), unix-comparable
  const T_E = now + 100000;  // long timelock (ETH leg), T_B < T_E

  // ---------------------------- M_E: E0 propose ----------------------------
  step("E0", "propose (register terms; enforces T_B < T_E)");
  await wait(swap.propose(swapId, alice.address, bob.address, amount, vBsats, hashlock, T_E, T_B));
  await printSwap(swap, swapId);

  // ---------------------------- M_E: E1 lockEth ----------------------------
  step("E1", "lockEth (Alice escrows ETH)");
  await wait(swap.connect(alice).lockEth(swapId, { value: amount }));
  await printSwap(swap, swapId);

  // ---------------------------- M_B: B0 propose ----------------------------
  step("B0", "propose (Bob derives the P2WSH HTLC address)");
  const aliceBtc = htlc.makeKeyPair(); // redeemer (claims with secret)
  const bobBtc = htlc.makeKeyPair();   // refunder (CLTV after T_B)
  const btcLocktime = (await rpc.getBlockCount()) + 10; // CLTV height for the refund leaf
  const script = htlc.buildHtlcScript({
    hash: Buffer.from(hashlock.slice(2), "hex"),
    redeemerPub: Buffer.from(aliceBtc.publicKey),
    refunderPub: Buffer.from(bobBtc.publicKey),
    locktime: btcLocktime,
  });
  const h = htlc.htlcFromScript(script);
  console.log("    BTC HTLC addr:", h.address);

  // ------------------- M_B: B1 LOCKED (verify + commit + fund) --------------
  step("B1", "LOCKED = verify ETH lock (EthLockVerifier) + OP_RETURN commit + fund HTLC");
  // (1) query the verifier: is Alice's ETH actually locked?
  const ethLocked = await verifier.isEthLocked(swapId);
  const commitment = await verifier.ethLockCommitment(swapId);
  console.log("    verifier.isEthLocked:", ethLocked);
  if (!ethLocked) throw new Error("ETH not locked — Bob must not fund BTC");
  // (2) fund the HTLC and carry the ETH-lock commitment in an OP_RETURN (folded)
  const fundTxid = await htlc.fundHtlcWithOpReturn(rpc, h.address, btcSwapAmount, commitment);
  await mine(1);
  // (3) read the OP_RETURN back and re-verify it against the live ETH state
  const readBack = await htlc.readOpReturn(rpc, fundTxid);
  const matches = await verifier.verify(swapId, readBack);
  console.log("    OP_RETURN commit:", readBack, matches ? "(verified vs ETH state)" : "(MISMATCH!)");
  const { vout, valueSats } = await htlc.findHtlcOutput(rpc, fundTxid, h.address);
  console.log("    BTC funding txid:", fundTxid);

  // -------------------- M_E: E2 mirrorBtcLock (SPV + content) --------------
  step("E2", "mirrorBtcLock (SPV-verify the funding tx, then READ H and vB out of it)");
  const lockTx = await rpc.getTransaction(fundTxid);
  const lp = await buildMerkleProof(rpc, lockTx.blockhash, fundTxid);
  await wait(btcMirror.connect(deployer).submitHeader(lp.header, lp.height));
  // The transaction bytes are supplied, not the terms: the contract derives the txid
  // from them (binding them to the proof) and reads H / vB / CLTV out of the script.
  const rawHex = await htlc.strippedTxHex(rpc, fundTxid);
  await wait(swap.connect(deployer).mirrorBtcLock(
    swapId, rawHex, "0x" + script.toString("hex"), vout, lp.blockHashLE, lp.proof, lp.index));
  await printSwap(swap, swapId);

  // ------------------- M_B: B2 REDEEMED (reveal secret) --------------------
  step("B2", "REDEEMED (Alice spends the redeem-leaf, revealing the secret)");
  const redeemHex = htlc.buildRedeemTx({
    prevTxid: fundTxid, prevVout: vout, prevValueSats: valueSats, redeemScript: script,
    secret: Buffer.from(secret.slice(2), "hex"), toAddress: await rpc.getNewAddress(),
    feeSats: 2000, signer: aliceBtc,
  });
  const redeemTxid = await rpc.sendRawTransaction(redeemHex);
  await mine(1);
  const revealed = "0x" + htlc.extractSecretFromRedeem(redeemHex).toString("hex");
  console.log("    redeem txid  :", redeemTxid);
  console.log("    secret shown :", revealed, revealed === secret ? "(matches H)" : "(MISMATCH!)");

  // ------------------ M_E: E3 mirrorBtcRedeem (SPV sync) -------------------
  step("E3", "mirrorBtcRedeem (SPV-verify BTC redeem, sync secret + arm refund guard)");
  const rp = await buildMerkleProof(rpc, (await rpc.getTransaction(redeemTxid)).blockhash, redeemTxid);
  await wait(btcMirror.connect(deployer).submitHeader(rp.header, rp.height));
  await wait(swap.connect(deployer).mirrorBtcRedeem(swapId, revealed, rp.blockHashLE, rp.txidLE, rp.proof, rp.index));
  await printSwap(swap, swapId);

  // ---------------------- M_E: E4 finalizeRedeem (pay Bob) -----------------
  step("E4", "finalizeRedeem (R2, release ETH to Bob)");
  const bobBefore = await ethers.provider.getBalance(bob.address);
  await wait(swap.connect(deployer).finalizeRedeem(swapId));
  const bobAfter = await ethers.provider.getBalance(bob.address);
  await printSwap(swap, swapId);
  console.log("    Bob +ETH     :", ethers.formatEther(bobAfter - bobBefore));
  console.log("    (liveness note: Bob could also have claimed in 1 tx via redeemWithSecret)");

  console.log("\nSwap complete:", (await swap.isTerminal(swapId))
    ? "TERMINAL — M_E:E4 (redeemed) / M_B:B2 (BTC redeemed)"
    : "NOT TERMINAL");
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
