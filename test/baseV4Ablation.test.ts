/**
 * SwapStateMachineBaseV4 — correctness of the V4 ablation BASELINE.
 *
 * The baseline is only a legitimate ablation if it settles the measured paths
 * IDENTICALLY to the full V4 contract. Every scenario below is therefore run twice,
 * once against SwapStateMachineBaseV4 and once against SwapStateMachineV2, and both
 * must land in the same joint state with the same party paid.
 *
 * Bitcoin data is genuine: mined headers, stripped (txid-preimage) transaction bytes,
 * real double-SHA256 Merkle proofs, verified by the real BTCMirror at minConf = 3.
 *
 * Run: npx hardhat test test/baseV4Ablation.test.ts
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import {
  BtcChain, buildTx, txid, htlcScript, p2wshScriptPubKey, randomOutpoint, hex, cat,
} from "./btcFixtures";

const MIN_CONF = 3, MIN_MARGIN = 3600, REORG_WINDOW = 3600;
const VB = 1_000_000n;
const VE = ethers.parseEther("1");

const VARIANTS = ["SwapStateMachineBaseV4", "SwapStateMachineV2"] as const;

async function deploy(variant: string) {
  const Mirror = await ethers.getContractFactory("BTCMirror");
  const mirror: any = await Mirror.deploy(MIN_CONF);
  const F = await ethers.getContractFactory(variant);
  // The baseline does not take reorgWindow: T_R / T_RB belong to the dropped holds.
  const swap: any = variant === "SwapStateMachineBaseV4"
    ? await F.deploy(await mirror.getAddress(), MIN_MARGIN)
    : await F.deploy(await mirror.getAddress(), MIN_MARGIN, REORG_WINDOW);
  return { mirror, swap };
}

/** Push every fixture block the relay has not seen yet. */
async function sync(mirror: any, chain: BtcChain) {
  for (const b of chain.blocks) {
    if (!(await mirror.known(hex(b.hash)))) {
      await (await mirror.submitHeader(hex(b.header), b.height)).wait();
    }
  }
}

const rnd = () => ethers.hexlify(ethers.randomBytes(32));
const P2WPKH = (fill: number) => cat(new Uint8Array([0x00, 0x14]), new Uint8Array(20).fill(fill));

for (const variant of VARIANTS) {
  describe(`${variant} — settlement paths`, function () {
    this.timeout(300_000);

    let mirror: any, swap: any, alice: any, bob: any, chain: BtcChain;

    beforeEach(async () => {
      [, alice, bob] = await ethers.getSigners();
      ({ mirror, swap } = await deploy(variant));
      chain = new BtcChain(100);
    });

    async function terms() {
      const t = (await ethers.provider.getBlock("latest"))!.timestamp;
      return { TE: t + 100_000, TB: t + 5_000 };
    }

    /** propose + lockEth + a mined, SPV-proven, content-checked BTC lock. */
    async function upToE2(cltv: number) {
      const secret = rnd(), H = ethers.sha256(secret), id = rnd();
      const { TE, TB } = await terms();
      await (await swap.propose(id, alice.address, bob.address, VE, VB, H, TE, TB)).wait();
      await (await swap.connect(alice).lockEth(id, { value: VE })).wait();

      const script = htlcScript(H, cltv);
      const lockRaw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
      const lockId = txid(lockRaw);
      const lockBlk = chain.add([lockId]);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      const p = chain.proofFor(lockBlk, 0);
      await (await swap.mirrorBtcLock(
        id, hex(lockRaw), hex(script), 0, p.blockHashLE, p.proof, p.index)).wait();

      const st = await swap.getSwap(id);
      expect([Number(st[7]), Number(st[8])]).to.deep.equal([2, 1]); // E2 / B1
      return { id, secret, H, lockRaw, lockId, TE };
    }

    it("happy path: real SPV redeem settles the escrow to the responder (E4/B2)", async () => {
      const { id, secret, lockId } = await upToE2(chain.anchor.height + 5);

      const rdRaw = buildTx([{ txid: lockId, vout: 0 }], [{ value: VB - 2000n, spk: P2WPKH(0x33) }]);
      const rdBlk = chain.add([txid(rdRaw)]);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      const p = chain.proofFor(rdBlk, 0);
      await (await swap.mirrorBtcRedeem(id, secret, hex(rdRaw), p.blockHashLE, p.proof, p.index)).wait();

      const before = await ethers.provider.getBalance(bob.address);
      await (await swap.finalizeRedeem(id)).wait();
      const after = await ethers.provider.getBalance(bob.address);

      const st = await swap.getSwap(id);
      expect([Number(st[7]), Number(st[8])]).to.deep.equal([4, 2]); // E4 / B2
      expect(after - before).to.equal(VE);
      expect(await ethers.provider.getBalance(await swap.getAddress())).to.equal(0n);
    });

    it("abort path: a real SPV-proven CLTV refund (B3) returns the escrow to the initiator (E5)", async () => {
      const cltv = chain.anchor.height + 5;
      const { id, lockId } = await upToE2(cltv);

      // Refund leaf: spends the funding outpoint, nLockTime >= CLTV, confirmed in a
      // block whose height >= CLTV — all three are checked on-chain.
      const rfRaw = buildTx([{ txid: lockId, vout: 0 }], [{ value: VB - 2000n, spk: P2WPKH(0x44) }], cltv);
      const rfBlk = chain.add([txid(rfRaw)]);
      expect(rfBlk.height).to.be.gte(cltv);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      const p = chain.proofFor(rfBlk, 0);
      await (await swap.mirrorBtcRefund(id, hex(rfRaw), p.blockHashLE, p.proof, p.index)).wait();
      expect(Number((await swap.getSwap(id))[8])).to.equal(3); // B3

      const before = await ethers.provider.getBalance(alice.address);
      await (await swap.refund(id)).wait();          // permissionless, pays alice
      const after = await ethers.provider.getBalance(alice.address);

      const st = await swap.getSwap(id);
      expect([Number(st[7]), Number(st[8])]).to.deep.equal([5, 3]); // E5 / B3
      expect(after - before).to.equal(VE);
      expect(await ethers.provider.getBalance(await swap.getAddress())).to.equal(0n);
    });

    it("abort path: no BTC HTLC ever mirrored (B0) refunds the initiator after T_E", async () => {
      const secret = rnd(), H = ethers.sha256(secret), id = rnd();
      const { TE, TB } = await terms();
      await (await swap.propose(id, alice.address, bob.address, VE, VB, H, TE, TB)).wait();
      await (await swap.connect(alice).lockEth(id, { value: VE })).wait();

      await expect(swap.refund(id)).to.be.reverted;   // before T_E

      await ethers.provider.send("evm_setNextBlockTimestamp", [TE + 1]);
      await ethers.provider.send("evm_mine", []);

      const before = await ethers.provider.getBalance(alice.address);
      await (await swap.refund(id)).wait();
      const after = await ethers.provider.getBalance(alice.address);

      const st = await swap.getSwap(id);
      expect([Number(st[7]), Number(st[8])]).to.deep.equal([5, 0]); // E5 / B0
      expect(after - before).to.equal(VE);
    });

    it("C9: at b == B1 the escrow has NO exit, even past T_E (evidence-carried, not timeout-carried)", async () => {
      const { id, TE } = await upToE2(chain.anchor.height + 5);
      await ethers.provider.send("evm_setNextBlockTimestamp", [TE + 1]);
      await ethers.provider.send("evm_mine", []);
      await expect(swap.refund(id)).to.be.revertedWithCustomError(swap, "NoEvidence");
      expect(Number((await swap.getSwap(id))[7])).to.equal(2); // still E2
    });

    it("no grab-both: once the redeem is mirrored the refund is refused past T_E and the escrow still pays the responder", async () => {
      const { id, secret, lockId, TE } = await upToE2(chain.anchor.height + 5);
      const rdRaw = buildTx([{ txid: lockId, vout: 0 }], [{ value: VB - 2000n, spk: P2WPKH(0x33) }]);
      const rdBlk = chain.add([txid(rdRaw)]);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      const p = chain.proofFor(rdBlk, 0);
      await (await swap.mirrorBtcRedeem(id, secret, hex(rdRaw), p.blockHashLE, p.proof, p.index)).wait();

      await ethers.provider.send("evm_setNextBlockTimestamp", [TE + 1]);
      await ethers.provider.send("evm_mine", []);
      // Both contracts refuse identically, and for the same reason: the mirrored redeem
      // has already advanced the escrow to E3, which is outside refund's E1|E2 domain,
      // so the ordering guard fires before the C9 verdict is even consulted.
      await expect(swap.refund(id)).to.be.revertedWithCustomError(swap, "NotState");

      const before = await ethers.provider.getBalance(bob.address);
      await (await swap.finalizeRedeem(id)).wait();
      expect((await ethers.provider.getBalance(bob.address)) - before).to.equal(VE);
      const st = await swap.getSwap(id);
      expect([Number(st[7]), Number(st[8])]).to.deep.equal([4, 2]);
    });

    it("no double payout under a reentrant payee, even with the transient guard dropped", async () => {
      // The baseline drops the EIP-1153 reentrancy guard, so this checks the claim that
      // replaces it: every settlement writes its TERMINAL state before it transfers, so a
      // reentrant callee finds E4/E5 and is refused. The baseline also uses a plain call
      // (no 50k stipend), i.e. the attacker gets the whole remaining gas to try with.
      const bobC: any = await (await ethers.getContractFactory("ReentrantBob"))
        .deploy(await swap.getAddress());
      const bobAddr = await bobC.getAddress();

      const secret = rnd(), H = ethers.sha256(secret), id = rnd();
      const { TE, TB } = await terms();
      await (await swap.propose(id, alice.address, bobAddr, VE, VB, H, TE, TB)).wait();
      await (await swap.connect(alice).lockEth(id, { value: VE })).wait();
      await (await bobC.arm(id, secret)).wait();

      const cltv = chain.anchor.height + 5;
      const script = htlcScript(H, cltv);
      const lockRaw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
      const lockId = txid(lockRaw);
      const lockBlk = chain.add([lockId]);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      let p = chain.proofFor(lockBlk, 0);
      await (await swap.mirrorBtcLock(id, hex(lockRaw), hex(script), 0, p.blockHashLE, p.proof, p.index)).wait();

      const rdRaw = buildTx([{ txid: lockId, vout: 0 }], [{ value: VB - 2000n, spk: P2WPKH(0x33) }]);
      const rdBlk = chain.add([txid(rdRaw)]);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      p = chain.proofFor(rdBlk, 0);
      await (await swap.mirrorBtcRedeem(id, secret, hex(rdRaw), p.blockHashLE, p.proof, p.index)).wait();

      await (await swap.finalizeRedeem(id)).wait();

      // Exactly one escrow's worth of value left, whether it was pushed or (full only)
      // credited for withdrawal, and the reentrant attempt bought nothing.
      const paid = await ethers.provider.getBalance(bobAddr);
      const credited = variant === "SwapStateMachineV2" ? await swap.owed(bobAddr) : 0n;
      expect(paid + credited).to.equal(VE);
      expect(await ethers.provider.getBalance(await swap.getAddress())).to.equal(credited);
      expect(Number(await bobC.payments())).to.be.lte(1);
      expect(Number((await swap.getSwap(id))[7])).to.equal(4);
    });

    it("atomicity guards survive: bad preimage, unbound spend, wrong value, T_B >= T_E", async () => {
      // T_B >= T_E is refused at propose (full records ES_REJECTED, base reverts;
      // either way no fundable swap comes into existence).
      const idBad = rnd(), Hb = ethers.sha256(rnd());
      const t = (await ethers.provider.getBlock("latest"))!.timestamp;
      if (variant === "SwapStateMachineBaseV4") {
        await expect(swap.propose(idBad, alice.address, bob.address, VE, VB, Hb, t + 9000, t + 9000))
          .to.be.revertedWithCustomError(swap, "BadTerms");
      } else {
        await (await swap.propose(idBad, alice.address, bob.address, VE, VB, Hb, t + 9000, t + 9000)).wait();
        expect(Number((await swap.getSwap(idBad))[7])).to.equal(8); // ES_REJECTED
      }
      await expect(swap.connect(alice).lockEth(idBad, { value: VE })).to.be.reverted;

      // Wrong locked value is refused at the lock mirror.
      const secret = rnd(), H = ethers.sha256(secret), id = rnd();
      const { TE, TB } = await terms();
      await (await swap.propose(id, alice.address, bob.address, VE, VB, H, TE, TB)).wait();
      await (await swap.connect(alice).lockEth(id, { value: VE })).wait();
      const cltv = chain.anchor.height + 5;
      const script = htlcScript(H, cltv);
      const shortRaw = buildTx([randomOutpoint()], [{ value: VB - 1n, spk: p2wshScriptPubKey(script) }]);
      const shortBlk = chain.add([txid(shortRaw)]);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      let p = chain.proofFor(shortBlk, 0);
      await expect(swap.mirrorBtcLock(id, hex(shortRaw), hex(script), 0, p.blockHashLE, p.proof, p.index))
        .to.be.revertedWithCustomError(swap, "ValueMismatch");

      // A correct lock, then two rejected redeems: wrong preimage, and a proven
      // transaction that does not spend the funding outpoint.
      const lockRaw = buildTx([randomOutpoint()], [{ value: VB, spk: p2wshScriptPubKey(script) }]);
      const lockId = txid(lockRaw);
      const lockBlk = chain.add([lockId]);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      p = chain.proofFor(lockBlk, 0);
      await (await swap.mirrorBtcLock(id, hex(lockRaw), hex(script), 0, p.blockHashLE, p.proof, p.index)).wait();

      const strayRaw = buildTx([randomOutpoint()], [{ value: VB - 2000n, spk: P2WPKH(0x55) }]);
      const strayBlk = chain.add([txid(strayRaw)]);
      chain.confirm(MIN_CONF);
      await sync(mirror, chain);
      p = chain.proofFor(strayBlk, 0);
      await expect(swap.mirrorBtcRedeem(id, rnd(), hex(strayRaw), p.blockHashLE, p.proof, p.index))
        .to.be.revertedWithCustomError(swap, "BadSecret");
      await expect(swap.mirrorBtcRedeem(id, secret, hex(strayRaw), p.blockHashLE, p.proof, p.index))
        .to.be.revertedWithCustomError(swap, "NotSpendingLock");
    });
  });
}
