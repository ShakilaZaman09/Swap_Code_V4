import { expect } from "chai";
import { ethers } from "hardhat";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "./btcFixtures";

/**
 * PROBE: the RESPONDER-side grab-both.
 *
 * Everything measured so far exercised the initiator-side case (Alice spends the
 * redeem leaf, nobody mirrors it, Alice also refunds the escrow). The mirror image was
 * never driven: the preimage can become public WITHOUT the redeem confirming — Alice
 * broadcasts a redeem that never makes it into a block, or the responder fee-bumps his
 * CLTV refund and replaces it — after which the responder holds the secret AND has his
 * bitcoin back. If nobody mirrors the CLTV refund, the dispute verdict's guard
 * (b != B3) has nothing to fire on and the escrow settles to him as well.
 */
describe("PROBE: responder-side grab-both", () => {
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

  /** Drive to E2 and return the funded HTLC. */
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
    const block = w.chain.add([txid(raw)]);
    w.chain.confirm(MIN_CONF);
    await sync(w);
    const p = w.chain.proofFor(block, 0);
    await (await w.swap.mirrorBtcLock(id, hex(raw), hex(script), 0,
      p.blockHashLE, p.proof, p.index)).wait();
    return { id, secret, H, TE, TB, cltv, lockTxid: txid(raw), vout: 0 };
  }

  /** The responder takes his bitcoin back through the CLTV leaf. */
  function btcRefund(w: any, s: any) {
    while (w.chain.tip.height < s.cltv) w.chain.add();
    const raw = buildTx([{ txid: s.lockTxid, vout: s.vout }],
      [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x44)) }],
      s.cltv);
    const block = w.chain.add([txid(raw)]);
    w.chain.confirm(MIN_CONF);
    return { raw, block };
  }

  it("C9 — responder holds the preimage AND his BTC: the escrow is NOT payable to him", async () => {
    const w = await world();
    const s = await toE2(w);

    // The responder takes his bitcoin back on Bitcoin. NOT mirrored to Ethereum.
    btcRefund(w, s);

    // He also holds the preimage (public from a replaced/unconfirmed redeem broadcast).
    await (await w.swap.connect(w.bob).openDispute(s.id)).wait();
    // the preimage is no longer an input to settlement at all, and with the CLTV
    // refund unmirrored there is no evidence either way
    await expect(w.swap.connect(w.mallory).resolveDispute(s.id))
      .to.be.revertedWithCustomError(w.swap, "NoEvidence");
    const e = Number((await w.swap.getSwap(s.id))[7]);
    console.log(`      state = E${e} — escrow unsettled; responder cannot take both`);
    expect(e).to.equal(7);       // still ED
  });

  it("mirroring his own CLTV refund settles the escrow to the INITIATOR, not to him", async () => {
    const w = await world();
    const s = await toE2(w);
    const rf = btcRefund(w, s);
    await sync(w);
    const p = w.chain.proofFor(rf.block, 0);
    await (await w.swap.mirrorBtcRefund(s.id, hex(rf.raw), p.blockHashLE, p.proof, p.index)).wait();
    expect(Number((await w.swap.getSwap(s.id))[8])).to.equal(3); // B3

    await (await w.swap.connect(w.bob).openDispute(s.id)).wait();
    const before = await ethers.provider.getBalance(w.alice.address);
    await (await w.swap.connect(w.mallory).resolveDispute(s.id)).wait();
    expect((await ethers.provider.getBalance(w.alice.address)) - before).to.equal(VE);
    expect(Number((await w.swap.getSwap(s.id))[7])).to.equal(5);   // E5, to the initiator
  });

  it("and without a dispute, the plain settlement path is unavailable at b == B1", async () => {
    const w = await world();
    const s = await toE2(w);
    btcRefund(w, s);
    // no openDispute: finalizeRedeem needs E3, which needs a PROVEN redeem
    await expect(w.swap.finalizeRedeem(s.id))
      .to.be.revertedWithCustomError(w.swap, "NotState");
  });
});
