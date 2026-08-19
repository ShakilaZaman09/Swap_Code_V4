import { expect } from "chai";
import { ethers } from "hardhat";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "./btcFixtures";

/**
 * WHERE DOES THE MONEY GO when the initiator takes the BTC and nobody mirrors it?
 *
 * Under evidence-carried settlement the escrow has no exit at b == B1, so the question
 * is not "who grabs both" but "who can still act, and when". These three tests answer
 * it: the initiator cannot settle; the responder can settle at any time by carrying the
 * proof himself; and there is no deadline on his doing so.
 */
describe("PROBE: initiator redeems on Bitcoin, redeem not mirrored", () => {
  const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
  const VB = 1_000_000n;
  const VE = ethers.parseEther("1");

  async function world() {
    await ethers.provider.send("hardhat_reset", []);
    const [deployer, alice, bob, mallory] = await ethers.getSigners();
    const chain = new BtcChain(100);
    const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
    const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
      .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
    return { deployer, alice, bob, mallory, chain, mirror, swap };
  }
  async function sync(w: any) {
    for (const b of w.chain.blocks.slice(1))
      if (!(await w.mirror.known(hex(b.hash))))
        await (await w.mirror.submitHeader(hex(b.header), b.height)).wait();
  }
  async function toE2(w: any) {
    const secret = ethers.hexlify(ethers.randomBytes(32));
    const H = ethers.sha256(secret);
    const id = ethers.hexlify(ethers.randomBytes(32));
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    const TE = now + 100_000, TB = now + 5_000;
    const cltv = w.chain.tip.height + 20;
    await (await w.swap.propose(id, w.alice.address, w.bob.address, VE, VB, H, TE, TB)).wait();
    await (await w.swap.connect(w.alice).lockEth(id, { value: VE })).wait();
    const script = htlcScript(H, cltv);
    const raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
    const block = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF);
    await sync(w);
    const p = w.chain.proofFor(block, 0);
    await (await w.swap.mirrorBtcLock(id, hex(raw), hex(script), 0,
      p.blockHashLE, p.proof, p.index)).wait();
    return { id, secret, H, TE, TB, cltv, lockTxid: txid(raw), vout: 0 };
  }
  /** The initiator really spends the redeem leaf on Bitcoin. */
  function btcRedeem(w: any, s: any) {
    const raw = buildTx([{ txid: s.lockTxid, vout: s.vout }],
      [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x33)) }]);
    const block = w.chain.add([txid(raw)]); w.chain.confirm(MIN_CONF);
    return { raw, block };
  }
  const warp = async (t: number) => {
    await ethers.provider.send("evm_setNextBlockTimestamp", [t]);
    await ethers.provider.send("evm_mine", []);
  };

  it("the initiator holds the BTC but CANNOT reach the escrow — it stays in the contract", async () => {
    const w = await world();
    const s = await toE2(w);
    btcRedeem(w, s);                       // she takes the bitcoin, nobody mirrors it
    await warp(s.TE + 1);

    await expect(w.swap.connect(w.alice).refund(s.id))
      .to.be.revertedWithCustomError(w.swap, "NoEvidence");
    await expect(w.swap.connect(w.alice).finalizeRedeem(s.id))
      .to.be.revertedWithCustomError(w.swap, "NotState");
    expect(await ethers.provider.getBalance(await w.swap.getAddress())).to.equal(VE);
    console.log("      initiator: holds BTC, escrow unreachable. contract still holds", ethers.formatEther(VE), "ETH");
  });

  it("the responder can carry the proof HIMSELF and collect, with no deadline", async () => {
    const w = await world();
    const s = await toE2(w);
    const rd = btcRedeem(w, s);
    await warp(s.TE + 500_000);            // long past every deadline in the protocol
    await sync(w);
    const p = w.chain.proofFor(rd.block, 0);

    await (await w.swap.connect(w.bob).mirrorBtcRedeem(
      s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();
    const before = await ethers.provider.getBalance(w.bob.address);
    await (await w.swap.connect(w.mallory).finalizeRedeem(s.id)).wait();

    expect((await ethers.provider.getBalance(w.bob.address)) - before).to.equal(VE);
    expect(Number((await w.swap.getSwap(s.id))[7])).to.equal(4);
    console.log("      responder collected", ethers.formatEther(VE), "ETH long after T_E — the swap completed, late");
  });

  it("REGRESSION C1a — a dispute cannot lock the responder out of the redeem mirror", async () => {
    const w = await world();
    const s = await toE2(w);
    const rd = btcRedeem(w, s);
    // the initiator opens a dispute BEFORE the responder mirrors
    await (await w.swap.connect(w.alice).openDispute(s.id)).wait();
    expect(Number((await w.swap.getSwap(s.id))[7])).to.equal(7);   // ED

    await sync(w);
    const p = w.chain.proofFor(rd.block, 0);

    // ED suspends E2, so the redeem mirror is still enabled: the evidence arrives, the
    // dispute clears, and the escrow settles to whoever the Bitcoin chain names
    await (await w.swap.connect(w.bob).mirrorBtcRedeem(
      s.id, s.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();
    expect(Number((await w.swap.getSwap(s.id))[7])).to.equal(3);   // E3, hold cleared
    expect(Number((await w.swap.getSwap(s.id))[8])).to.equal(2);   // B2

    const before = await ethers.provider.getBalance(w.bob.address);
    await (await w.swap.connect(w.mallory).finalizeRedeem(s.id)).wait();
    expect((await ethers.provider.getBalance(w.bob.address)) - before).to.equal(VE);
    expect(await ethers.provider.getBalance(await w.swap.getAddress())).to.equal(0n);
    console.log("      dispute did not lock the responder out; he collected",
                ethers.formatEther(VE), "ETH and the contract drained to 0");
  });
});
