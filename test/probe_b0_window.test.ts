import { expect } from "chai";
import { ethers } from "hardhat";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "./btcFixtures";

/**
 * PROBE: the b == B0 branch of the evidence rule.
 *
 * C9 permits the initiator to refund at b == B0 after T_E, justified as "with no HTLC
 * in existence she cannot have taken anything". But b == B0 does not mean NO HTLC
 * EXISTS -- it means NO LOCK WAS MIRRORED. The lock mirror can lag exactly as the
 * redeem mirror can. So: the responder really funds the HTLC, nobody mirrors the lock,
 * the initiator really spends the redeem leaf, and then claims the escrow at T_E.
 */
describe("PROBE: the b == B0 window", () => {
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

  it("responder funds the HTLC, lock never mirrored, initiator takes the BTC and the escrow", async () => {
    const w = await world();
    const secret = ethers.hexlify(ethers.randomBytes(32));
    const H = ethers.sha256(secret);
    const id = ethers.hexlify(ethers.randomBytes(32));
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    const TE = now + 100_000, TB = now + 5_000;
    const cltv = w.chain.tip.height + 20;

    await (await w.swap.propose(id, w.alice.address, w.bob.address, VE, VB, H, TE, TB)).wait();
    await (await w.swap.connect(w.alice).lockEth(id, { value: VE })).wait();

    // the responder REALLY funds the HTLC on Bitcoin -- but nobody mirrors the lock
    const script = htlcScript(H, cltv);
    const fund = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
    const fundBlk = w.chain.add([txid(fund)]);
    w.chain.confirm(MIN_CONF);

    // the initiator REALLY spends the redeem leaf -- she now holds the bitcoin
    const redeem = buildTx([{ txid: txid(fund), vout: 0 }],
      [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x33)) }]);
    w.chain.add([txid(redeem)]);
    w.chain.confirm(MIN_CONF);
    await sync(w);

    expect(Number((await w.swap.getSwap(id))[8])).to.equal(0);   // b is still B0

    await ethers.provider.send("evm_setNextBlockTimestamp", [TE + 1]);
    await ethers.provider.send("evm_mine", []);

    const before = await ethers.provider.getBalance(w.alice.address);
    const r = await w.swap.connect(w.mallory).refund(id)
      .then((t: any) => t.wait().then(() => "ALLOWED"))
      .catch((e: any) => "BLOCKED: " + String(e.shortMessage || e).slice(0, 45));
    const gained = (await ethers.provider.getBalance(w.alice.address)) - before;

    console.log(`      refund at b == B0 -> ${r}`);
    console.log(`      initiator gained ${ethers.formatEther(gained)} ETH, and already holds the BTC`);
    console.log(`      state = E${Number((await w.swap.getSwap(id))[7])}/B${Number((await w.swap.getSwap(id))[8])}`);
  });

  it("but the responder can still mirror the lock at any time, which closes it", async () => {
    const w = await world();
    const secret = ethers.hexlify(ethers.randomBytes(32));
    const H = ethers.sha256(secret);
    const id = ethers.hexlify(ethers.randomBytes(32));
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    const TE = now + 100_000, TB = now + 5_000;
    const cltv = w.chain.tip.height + 20;

    await (await w.swap.propose(id, w.alice.address, w.bob.address, VE, VB, H, TE, TB)).wait();
    await (await w.swap.connect(w.alice).lockEth(id, { value: VE })).wait();

    const script = htlcScript(H, cltv);
    const fund = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
    const fundBlk = w.chain.add([txid(fund)]);
    w.chain.confirm(MIN_CONF);
    await sync(w);

    // the responder mirrors his OWN lock -- his own protection, and he can do it himself
    const p = w.chain.proofFor(fundBlk, 0);
    await (await w.swap.connect(w.bob).mirrorBtcLock(
      id, hex(fund), hex(script), 0, p.blockHashLE, p.proof, p.index)).wait();
    expect(Number((await w.swap.getSwap(id))[8])).to.equal(1);   // B1

    await ethers.provider.send("evm_setNextBlockTimestamp", [TE + 1]);
    await ethers.provider.send("evm_mine", []);
    await expect(w.swap.connect(w.mallory).refund(id))
      .to.be.revertedWithCustomError(w.swap, "NoEvidence");
    console.log("      once the lock is mirrored, the initiator is blocked again");
  });
});
