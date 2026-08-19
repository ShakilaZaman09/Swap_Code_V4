import { expect } from "chai";
import { ethers } from "hardhat";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "./btcFixtures";

/**
 * SwapStateMachineV2 — V4 corrections.
 *
 *   §1 forward path and rollbacks
 *   §2 content binding (what the mirrors prove about Bitcoin)
 *   §3 relay: canonicity and confirmation depth
 *   §4 Ethereum hold ER — transition preservation
 *   §5 Bitcoin hold BR — reachable, evidence-gated, always resolving
 *   §6 dispute ED
 *   §7 settlement and commitments
 *   §8 regressions for every defect found in the previous version
 *
 * Enum indices unchanged: E0..E5, ER=6, ED=7, ES=8;  B0..B3, BR=4, BS=5.
 */
describe("SwapStateMachineV2 (V4)", () => {
  const MIN_CONF = 3;
  const MIN_MARGIN = 3600;
  const REORG_WINDOW = 3600;
  const VB = 1_000_000n;
  const VE = ethers.parseEther("1");

  const E = { E0: 0, E1: 1, E2: 2, E3: 3, E4: 4, E5: 5, ER: 6, ED: 7, ES: 8 };
  const B = { B0: 0, B1: 1, B2: 2, B3: 3, BR: 4, BS: 5 };

  async function fixture() {
    const [deployer, alice, bob, mallory] = await ethers.getSigners();
    const chain = new BtcChain(100);
    const mirror: any = await (await ethers.getContractFactory("BTCMirror")).deploy(MIN_CONF);
    const swap: any = await (await ethers.getContractFactory("SwapStateMachineV2"))
      .deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);

    const secret = ethers.hexlify(ethers.randomBytes(32));
    const H = ethers.sha256(secret);
    const swapId = ethers.hexlify(ethers.randomBytes(32));
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    const TB = now + 5_000;
    const TE = now + 100_000;              // TB < TE, margin satisfied
    const cltv = chain.anchor.height + 20; // the CLTV height inside the HTLC script
    return { deployer, alice, bob, mallory, chain, mirror, swap, secret, H, swapId, TB, TE, cltv };
  }

  async function sync(mirror: any, chain: BtcChain) {
    for (const b of chain.blocks.slice(1)) {
      if (!(await mirror.known(hex(b.hash)))) {
        await (await mirror.submitHeader(hex(b.header), b.height)).wait();
      }
    }
  }

  const stateOf = async (s: any, id: string) => Number((await s.getSwap(id))[7]);
  const btcOf = async (s: any, id: string) => Number((await s.getSwap(id))[8]);

  function fundHtlc(chain: BtcChain, H: string, cltv: number, value = VB) {
    const script = htlcScript(H, cltv);
    const raw = buildTx([randomOutpoint()], [{ value, spk: p2wshScriptPubKey(script) }]);
    const id = txid(raw);
    const block = chain.add([id]);
    chain.confirm(MIN_CONF);
    return { script, raw, id, block, vout: 0 };
  }

  function spendHtlc(chain: BtcChain, lockTxid: Uint8Array, vout: number, locktime = 0) {
    const raw = buildTx(
      [{ txid: lockTxid, vout }],
      [{ value: VB - 2000n, spk: cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(0x33)) }],
      locktime,
    );
    const block = chain.add([txid(raw)]);
    chain.confirm(MIN_CONF);
    return { raw, id: txid(raw), block };
  }

  async function toE1(f: any) {
    await (await f.swap.propose(f.swapId, f.alice.address, f.bob.address, VE, VB, f.H, f.TE, f.TB)).wait();
    await (await f.swap.connect(f.alice).lockEth(f.swapId, { value: VE })).wait();
  }

  async function toE2(f: any) {
    await toE1(f);
    const lock = fundHtlc(f.chain, f.H, f.cltv);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(lock.block, 0);
    await (await f.swap.mirrorBtcLock(
      f.swapId, hex(lock.raw), hex(lock.script), 0, p.blockHashLE, p.proof, p.index)).wait();
    return lock;
  }

  /** C9: the initiator's exit now needs proof that the CLTV refund was spent. */
  async function mirrorRefund(f: any, lock: any) {
    while (f.chain.tip.height < f.cltv) f.chain.add();
    const rf = spendHtlc(f.chain, lock.id, lock.vout, f.cltv);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(rf.block, 0);
    await (await f.swap.mirrorBtcRefund(f.swapId, hex(rf.raw), p.blockHashLE, p.proof, p.index)).wait();
    return rf;
  }

  async function toE3(f: any) {
    const lock = await toE2(f);
    const rd = spendHtlc(f.chain, lock.id, lock.vout);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(rd.block, 0);
    await (await f.swap.mirrorBtcRedeem(
      f.swapId, f.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();
    return { lock, rd };
  }

  /** Displace a block by submitting a different one at the same height. */
  async function orphan(f: any, block: any) {
    const competing = new BtcChain(block.height, 1_900_000_000).anchor;
    await (await f.mirror.submitHeader(hex(competing.header), block.height)).wait();
  }

  const warpTo = async (t: number) => {
    await ethers.provider.send("evm_setNextBlockTimestamp", [t]);
    await ethers.provider.send("evm_mine", []);
  };

  // ------------------------------------------------------------------- §1
  it("§1 happy path E0->E1->E2->E3->E4 pays Bob", async () => {
    const f = await fixture();
    await toE3(f);
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E3);
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.B2);
    const before = await ethers.provider.getBalance(f.bob.address);
    await (await f.swap.connect(f.mallory).finalizeRedeem(f.swapId)).wait();
    expect((await ethers.provider.getBalance(f.bob.address)) - before).to.equal(VE);
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E4);
  });

  it("§1 C9 — R1 refund needs proof of the CLTV refund, not merely T_E", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    await expect(f.swap.refund(f.swapId)).to.be.revertedWithCustomError(f.swap, "BeforeTE");
    await warpTo(f.TE + 1);
    // at b == B1 the Bitcoin outcome is unknown, so the escrow has no exit at all
    await expect(f.swap.refund(f.swapId)).to.be.revertedWithCustomError(f.swap, "NoEvidence");
    await mirrorRefund(f, lock);
    const before = await ethers.provider.getBalance(f.alice.address);
    await (await f.swap.connect(f.mallory).refund(f.swapId)).wait();
    expect((await ethers.provider.getBalance(f.alice.address)) - before).to.equal(VE);
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E5);
  });

  it("§1 grab-both guard: b==B2 blocks the refund permanently", async () => {
    const f = await fixture();
    await toE3(f);
    await warpTo(f.TE + 1);
    await expect(f.swap.refund(f.swapId)).to.be.revertedWithCustomError(f.swap, "NotState");
    await (await f.swap.finalizeRedeem(f.swapId)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E4);
  });

  it("§1 R5 rejects TB>=TE and an insufficient margin", async () => {
    const f = await fixture();
    const a = ethers.hexlify(ethers.randomBytes(32));
    await (await f.swap.propose(a, f.alice.address, f.bob.address, VE, VB, f.H, f.TE, f.TE + 1)).wait();
    expect(await stateOf(f.swap, a)).to.equal(E.ES);
    expect(await btcOf(f.swap, a)).to.equal(B.BS);
    const b2 = ethers.hexlify(ethers.randomBytes(32));
    await (await f.swap.propose(b2, f.alice.address, f.bob.address, VE, VB, f.H, f.TE, f.TE - 10)).wait();
    expect(await stateOf(f.swap, b2)).to.equal(E.ES);
  });

  it("§1 cancelAtE0 abandons an unfunded proposal", async () => {
    const f = await fixture();
    await (await f.swap.propose(f.swapId, f.alice.address, f.bob.address, VE, VB, f.H, f.TE, f.TB)).wait();
    await expect(f.swap.cancelAtE0(f.swapId)).to.be.revertedWithCustomError(f.swap, "BeforeDeadline");
    await warpTo((await ethers.provider.getBlock("latest"))!.timestamp + 3601);
    await (await f.swap.cancelAtE0(f.swapId)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.ES);
  });

  // ------------------------------------------------------------------- §2
  it("§2 an unrelated confirmed transaction cannot be mirrored as the lock", async () => {
    const f = await fixture();
    await toE1(f);
    const junk = buildTx([randomOutpoint()], [{ value: VB, spk: new Uint8Array([0x6a, 0x01, 0x00]) }]);
    const blk = f.chain.add([txid(junk)]);
    f.chain.confirm(MIN_CONF);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(blk, 0);
    await expect(
      f.swap.mirrorBtcLock(f.swapId, hex(junk), hex(htlcScript(f.H, f.cltv)), 0, p.blockHashLE, p.proof, p.index)
    ).to.be.revertedWithCustomError(f.swap, "NotHtlcOutput");
  });

  it("§2 wrong amount and wrong hashlock are rejected at the lock mirror", async () => {
    const f = await fixture();
    await toE1(f);
    let lock = fundHtlc(f.chain, f.H, f.cltv, VB + 1n);
    await sync(f.mirror, f.chain);
    let p = f.chain.proofFor(lock.block, 0);
    await expect(
      f.swap.mirrorBtcLock(f.swapId, hex(lock.raw), hex(lock.script), 0, p.blockHashLE, p.proof, p.index)
    ).to.be.revertedWithCustomError(f.swap, "ValueMismatch");

    const otherH = ethers.sha256(ethers.hexlify(ethers.randomBytes(32)));
    lock = fundHtlc(f.chain, otherH, f.cltv);
    await sync(f.mirror, f.chain);
    p = f.chain.proofFor(lock.block, 0);
    await expect(
      f.swap.mirrorBtcLock(f.swapId, hex(lock.raw), hex(lock.script), 0, p.blockHashLE, p.proof, p.index)
    ).to.be.revertedWithCustomError(f.swap, "HashlockMismatch");
  });

  it("§2 C4 — a redeem that does not spend the funding outpoint is rejected", async () => {
    const f = await fixture();
    await toE2(f);
    const other = buildTx([randomOutpoint()], [{ value: 1000n, spk: new Uint8Array([0x51]) }]);
    const blk = f.chain.add([txid(other)]);
    f.chain.confirm(MIN_CONF);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(blk, 0);
    await expect(
      f.swap.mirrorBtcRedeem(f.swapId, f.secret, hex(other), p.blockHashLE, p.proof, p.index)
    ).to.be.revertedWithCustomError(f.swap, "NotSpendingLock");
  });

  it("§2 a wrong preimage is rejected at the redeem mirror", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    const rd = spendHtlc(f.chain, lock.id, lock.vout);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(rd.block, 0);
    await expect(
      f.swap.mirrorBtcRedeem(f.swapId, ethers.hexlify(ethers.randomBytes(32)), hex(rd.raw), p.blockHashLE, p.proof, p.index)
    ).to.be.revertedWithCustomError(f.swap, "BadSecret");
  });

  it("§2 C4 — the CLTV refund mirror needs nLockTime and height >= the script's CLTV", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    const early = spendHtlc(f.chain, lock.id, lock.vout, 0);
    await sync(f.mirror, f.chain);
    let p = f.chain.proofFor(early.block, 0);
    await expect(
      f.swap.mirrorBtcRefund(f.swapId, hex(early.raw), p.blockHashLE, p.proof, p.index)
    ).to.be.revertedWithCustomError(f.swap, "CltvNotReached");

    while (f.chain.tip.height < f.cltv) f.chain.add();
    const ok = spendHtlc(f.chain, lock.id, lock.vout, f.cltv);
    await sync(f.mirror, f.chain);
    p = f.chain.proofFor(ok.block, 0);
    await (await f.swap.mirrorBtcRefund(f.swapId, hex(ok.raw), p.blockHashLE, p.proof, p.index)).wait();
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.B3);
  });

  // ------------------------------------------------------------------- §3
  it("§3 a transaction with too few confirmations cannot be mirrored", async () => {
    const f = await fixture();
    await toE1(f);
    const script = htlcScript(f.H, f.cltv);
    const raw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
    const blk = f.chain.add([txid(raw)]);
    f.chain.confirm(MIN_CONF - 2);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(blk, 0);
    await expect(
      f.swap.mirrorBtcLock(f.swapId, hex(raw), hex(script), 0, p.blockHashLE, p.proof, p.index)
    ).to.be.revertedWith("BTCMirror: too few confirmations");
  });

  it("§3 the Merkle index is bounded by the proof depth", async () => {
    const f = await fixture();
    const a = buildTx([randomOutpoint()], [{ value: 1n, spk: new Uint8Array([0x51]) }]);
    const b = buildTx([randomOutpoint()], [{ value: 2n, spk: new Uint8Array([0x51]) }]);
    const blk = f.chain.add([txid(a), txid(b)]);
    f.chain.confirm(MIN_CONF);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(blk, 0);
    expect(await f.mirror.verifyTx(p.blockHashLE, hex(txid(a)), p.proof, 0)).to.equal(true);
    expect(await f.mirror.verifyTx(p.blockHashLE, hex(txid(a)), p.proof, 2)).to.equal(false);
  });

  it("§3 a displaced block is observably non-canonical", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    expect(await f.mirror.isCanonical(hex(lock.block.hash))).to.equal(true);
    await orphan(f, lock.block);
    expect(await f.mirror.isCanonical(hex(lock.block.hash))).to.equal(false);
  });

  // ------------------------------------------------------------------- §4
  it("§4 C1 — ER preserves the redeem mirror, so a hold cannot suppress the counterparty", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    await (await f.swap.connect(f.alice).flagReorg(f.swapId)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.ER);

    const rd = spendHtlc(f.chain, lock.id, lock.vout);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(rd.block, 0);
    await (await f.swap.connect(f.bob).mirrorBtcRedeem(
      f.swapId, f.secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();

    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E3); // hold cleared by completion
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.B2);
    await (await f.swap.finalizeRedeem(f.swapId)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E4);
  });

  it("§4 C1 — ER preserves the lock mirror", async () => {
    const f = await fixture();
    await toE1(f);
    await (await f.swap.connect(f.bob).flagReorg(f.swapId)).wait();
    const lock = fundHtlc(f.chain, f.H, f.cltv);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(lock.block, 0);
    await (await f.swap.mirrorBtcLock(
      f.swapId, hex(lock.raw), hex(lock.script), 0, p.blockHashLE, p.proof, p.index)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E2);
  });

  it("§4 the hold extends T_E by one window and may be entered once", async () => {
    const f = await fixture();
    await toE2(f);
    const before = (await f.swap.getSwap(f.swapId))[5];
    await (await f.swap.connect(f.bob).flagReorg(f.swapId)).wait();
    expect((await f.swap.getSwap(f.swapId))[5]).to.equal(before + BigInt(REORG_WINDOW));
    await (await f.swap.reorgResume(f.swapId)).wait();
    await expect(f.swap.connect(f.bob).flagReorg(f.swapId))
      .to.be.revertedWithCustomError(f.swap, "AlreadyHeld");
  });

  it("§4 C2 — escape needs T_R AND T_E, and completes rather than refunds at b==B2", async () => {
    const f = await fixture();
    await toE3(f);
    await (await f.swap.connect(f.bob).flagReorg(f.swapId)).wait();
    const TR = (await ethers.provider.getBlock("latest"))!.timestamp + REORG_WINDOW;
    await warpTo(TR + 1);
    await expect(f.swap.reorgEscape(f.swapId)).to.be.revertedWithCustomError(f.swap, "BeforeTE");
    const TE = Number((await f.swap.getSwap(f.swapId))[5]);
    await warpTo(TE + 1);
    const before = await ethers.provider.getBalance(f.bob.address);
    await (await f.swap.connect(f.mallory).reorgEscape(f.swapId)).wait();
    expect((await ethers.provider.getBalance(f.bob.address)) - before).to.equal(VE);
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E4);
  });

  it("§4 flagReorg is party-restricted", async () => {
    const f = await fixture();
    await toE2(f);
    await expect(f.swap.connect(f.mallory).flagReorg(f.swapId))
      .to.be.revertedWithCustomError(f.swap, "NotParty");
  });

  // ------------------------------------------------------------------- §5
  it("§5 C3 — BR is REACHABLE on on-chain evidence, permissionlessly", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    await expect(f.swap.flagBtcReorg(f.swapId)).to.be.revertedWithCustomError(f.swap, "StillCanonical");
    await orphan(f, lock.block);
    await (await f.swap.connect(f.mallory).flagBtcReorg(f.swapId)).wait();
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.BR);
  });

  it("§5 an orphaned LOCK rolls back to B0/E1 and the swap still terminates", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    await orphan(f, lock.block);
    await (await f.swap.flagBtcReorg(f.swapId)).wait();

    await warpTo(f.TE + 1);
    await expect(f.swap.refund(f.swapId)).to.be.revertedWithCustomError(f.swap, "BtcContested");

    await warpTo(f.TE + REORG_WINDOW + 10);
    await (await f.swap.resolveBtcReorg(f.swapId)).wait();
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.B0);
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E1);
    await (await f.swap.refund(f.swapId)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E5);
  });

  it("§5 an orphaned REDEEM rolls back to B1/E2 rather than paying Bob", async () => {
    const f = await fixture();
    const { lock, rd } = await toE3(f);
    await orphan(f, rd.block);
    await (await f.swap.flagBtcReorg(f.swapId)).wait();
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.BR);
    await expect(f.swap.finalizeRedeem(f.swapId)).to.be.revertedWithCustomError(f.swap, "BtcContested");

    await warpTo(f.TE + REORG_WINDOW + 10);
    await (await f.swap.resolveBtcReorg(f.swapId)).wait();
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.B1);
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E2);
    // C9: rolling back to B1 restores "outcome unknown" -- still no unproven exit
    await expect(f.swap.refund(f.swapId)).to.be.revertedWithCustomError(f.swap, "NoEvidence");
    await mirrorRefund(f, lock);
    await (await f.swap.refund(f.swapId)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E5);
  });

  it("§5 BR restores immediately if the block returns to the canonical chain", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    await orphan(f, lock.block);
    await (await f.swap.flagBtcReorg(f.swapId)).wait();
    // the original block is re-submitted at its height and wins again
    await (await f.mirror.submitHeader(hex(lock.block.header), lock.block.height)).wait();
    await (await f.swap.resolveBtcReorg(f.swapId)).wait();
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.B1);
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E2);
  });

  // ------------------------------------------------------------------- §6
  it("§6 C9 — a dispute cannot be settled without Bitcoin evidence", async () => {
    const f = await fixture();
    await toE2(f);
    await (await f.swap.connect(f.alice).openDispute(f.swapId)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.ED);
    // the preimage is no longer a settlement input at all
    await expect(f.swap.resolveDispute(f.swapId))
      .to.be.revertedWithCustomError(f.swap, "NoEvidence");
    await warpTo(f.TE + 1);
    await expect(f.swap.resolveDispute(f.swapId))
      .to.be.revertedWithCustomError(f.swap, "NoEvidence");
  });

  it("§6 C9 — the verdict pays the initiator once the CLTV refund is proven", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    await (await f.swap.connect(f.alice).openDispute(f.swapId)).wait();
    await mirrorRefund(f, lock);
    const before = await ethers.provider.getBalance(f.alice.address);
    await (await f.swap.connect(f.mallory).resolveDispute(f.swapId)).wait();
    expect((await ethers.provider.getBalance(f.alice.address)) - before).to.equal(VE);
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E5);
    expect(await btcOf(f.swap, f.swapId)).to.equal(B.B3);
  });

  // ------------------------------------------------------------------- §7
  it("§7 C6 — a payee that rejects ETH cannot strand the machine", async () => {
    const f = await fixture();
    const rejector: any = await (await ethers.getContractFactory("RejectingPayee")).deploy();
    const bobAddr = await rejector.getAddress();
    const id = ethers.hexlify(ethers.randomBytes(32));
    const secret = ethers.hexlify(ethers.randomBytes(32));
    const H = ethers.sha256(secret);

    await (await f.swap.propose(id, f.alice.address, bobAddr, VE, VB, H, f.TE, f.TB)).wait();
    await (await f.swap.connect(f.alice).lockEth(id, { value: VE })).wait();
    const lock = fundHtlc(f.chain, H, f.cltv);
    await sync(f.mirror, f.chain);
    let p = f.chain.proofFor(lock.block, 0);
    await (await f.swap.mirrorBtcLock(id, hex(lock.raw), hex(lock.script), 0, p.blockHashLE, p.proof, p.index)).wait();
    const rd = spendHtlc(f.chain, lock.id, lock.vout);
    await sync(f.mirror, f.chain);
    p = f.chain.proofFor(rd.block, 0);
    await (await f.swap.mirrorBtcRedeem(id, secret, hex(rd.raw), p.blockHashLE, p.proof, p.index)).wait();

    await (await f.swap.finalizeRedeem(id)).wait();       // must not revert
    expect(await stateOf(f.swap, id)).to.equal(E.E4);
    expect(await f.swap.owed(bobAddr)).to.equal(VE);
    await (await rejector.pull(await f.swap.getAddress())).wait();
    expect(await f.swap.owed(bobAddr)).to.equal(0n);
  });

  it("§7 the escrow is paid exactly once and ordering is enforced", async () => {
    const f = await fixture();
    await toE3(f);
    await (await f.swap.finalizeRedeem(f.swapId)).wait();
    await expect(f.swap.finalizeRedeem(f.swapId)).to.be.revertedWithCustomError(f.swap, "NotState");
    await expect(f.swap.refund(f.swapId)).to.be.revertedWithCustomError(f.swap, "NotState");
    expect(await ethers.provider.getBalance(await f.swap.getAddress())).to.equal(0n);
  });

  it("§7 termsHash is stable across transitions, so an OP_RETURN anchor stays valid", async () => {
    const f = await fixture();
    await toE1(f);
    const c = await f.swap.termsHash(f.swapId);
    const s0 = await f.swap.stateHash(f.swapId);

    // advance the SAME swap to E2
    const lock = fundHtlc(f.chain, f.H, f.cltv);
    await sync(f.mirror, f.chain);
    const p = f.chain.proofFor(lock.block, 0);
    await (await f.swap.mirrorBtcLock(
      f.swapId, hex(lock.raw), hex(lock.script), 0, p.blockHashLE, p.proof, p.index)).wait();

    expect(await f.swap.termsHash(f.swapId)).to.equal(c);            // stable
    expect(await f.swap.stateHash(f.swapId)).to.not.equal(s0);       // and state moved
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E2);
  });

  it("§7 C7 — the hashlock is released on a terminal", async () => {
    const f = await fixture();
    const lock = await toE2(f);
    expect(await f.swap.hashlockActive(f.H)).to.equal(true);
    await mirrorRefund(f, lock);
    await warpTo(f.TE + 1);
    await (await f.swap.refund(f.swapId)).wait();
    expect(await f.swap.hashlockActive(f.H)).to.equal(false);
  });

  // ------------------------------------------------------------------- §8
  it("§8 REGRESSION — the initiator can no longer escape to a refund before T_E", async () => {
    const f = await fixture();
    await toE2(f);
    await (await f.swap.connect(f.alice).flagReorg(f.swapId)).wait();
    const TR = (await ethers.provider.getBlock("latest"))!.timestamp + REORG_WINDOW;
    await warpTo(TR + 1);
    await expect(f.swap.connect(f.mallory).reorgEscape(f.swapId))
      .to.be.revertedWithCustomError(f.swap, "BeforeTE");
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.ER);
  });

  it("§8 REGRESSION — ER with b==B2 is no longer a sink", async () => {
    const f = await fixture();
    await toE3(f);
    await (await f.swap.connect(f.alice).flagReorg(f.swapId)).wait();
    const TR = (await ethers.provider.getBlock("latest"))!.timestamp + REORG_WINDOW;
    await warpTo(TR + 1);
    await (await f.swap.finalizeRedeem(f.swapId)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E4);
  });

  it("§8 REGRESSION — a hashlock cannot be burned by a free front-run", async () => {
    const f = await fixture();
    const junk = ethers.hexlify(ethers.randomBytes(32));
    await (await f.swap.connect(f.mallory).propose(
      junk, f.mallory.address, f.mallory.address, VE, VB, f.H, f.TE, f.TB)).wait();
    await (await f.swap.propose(
      f.swapId, f.alice.address, f.bob.address, VE, VB, f.H, f.TE, f.TB)).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E0);
    await (await f.swap.connect(f.alice).lockEth(f.swapId, { value: VE })).wait();
    expect(await stateOf(f.swap, f.swapId)).to.equal(E.E1);
    await expect(f.swap.connect(f.mallory).lockEth(junk, { value: VE }))
      .to.be.revertedWithCustomError(f.swap, "HashlockBusy");
  });
});
