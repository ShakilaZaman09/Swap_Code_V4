// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BTCMirror} from "./BTCMirror.sol";
import {BtcTx} from "./libraries/BtcTx.sol";

/// @title  SwapStateMachineBaseV4 — V4 happy path + ATOMICITY only (ablation baseline).
///
/// @notice This contract exists for ONE purpose: to be differenced against
///         {SwapStateMachineV2} (the full V4 protocol) so that the difference is
///         attributable to the DEPENDABILITY LAYER and to nothing else.
///
///         WHY A NEW BASELINE WAS NEEDED
///         -----------------------------
///         The pre-existing {SwapStateMachineBase} is a V2-era artefact. Its refund
///         rule is TIMEOUT-CARRIED:
///
///             require(t >= T_E); require(b != B2);
///
///         V4-full replaced that with EVIDENCE-CARRIED settlement (correction C9):
///         the escrow is released only on proof of WHICH HTLC LEAF WAS SPENT —
///         responder at b == B2, initiator at b == B3, initiator at b == B0 once
///         t >= T_E, and NO EXIT AT ALL at b == B1. Differencing V4-full against a
///         timeout-carried base would therefore charge the dependability layer with
///         the cost of the C9 protocol change as well, and the ablation would not
///         isolate what it claims to isolate. This baseline carries C9 verbatim, so
///         the residual is the dependability layer alone.
///
/// ============================================================================
///  KEPT — everything V4 uses to obtain ATOMICITY
/// ============================================================================
///   K1 Staggered timelock invariant T_B < T_E, plus the minimum separation
///      T_E - T_B >= minMargin (assumption A4 as an invariant), checked at propose.
///   K2 SPV verification at EVERY mirror: btcMirror.verifyTx against a canonical,
///      minConf-buried header. No Bitcoin fact is admitted on a caller's word.
///   K3 Lock CONTENT check: the funding bytes are bound to the proof by
///      hash256(rawTx) == provenTxid, the output must be the P2WSH commitment to the
///      supplied witnessScript, its value must equal v_B, the hashlock READ from the
///      script must equal H, and the CLTV height is READ from the script and recorded.
///   K4 Outpoint binding (C4) on BOTH spend mirrors: the redeem and the CLTV refund
///      must spend the funding outpoint, so B2 and B3 are evidence about THIS HTLC.
///   K5 CLTV checks on the refund mirror: nLockTime >= the recorded CLTV height AND
///      the confirming block's height >= that CLTV height.
///   K6 C8: no CLTV refund is mirrored after the escrow has settled to the responder,
///      which keeps (E4, B3) out of the reachable joint state space.
///   K7 C9 EVIDENCE-CARRIED SETTLEMENT — `_verdict` is character-for-character the
///      rule in V4-full: b == B2 -> responder; b == B3 -> initiator; b == B0 with
///      t >= T_E -> initiator; b == B1 -> REFUSE. This is the atomicity mechanism of
///      V4 and it belongs in the base.
///   K8 Preimage guard sha256(secret) == H at the redeem mirror, exactly where
///      V4-full has one.
///   K9 Strict per-transition state ordering, and the `exists` guard that stops a
///      second propose from overwriting the terms of a live swap.
///  K10 Checks-effects-interactions: every settlement advances to its TERMINAL state
///      before it transfers, so the absence of the reentrancy guard (below) cannot be
///      turned into a double payout.
///
/// ============================================================================
///  DROPPED — the dependability layer, and only the dependability layer
/// ============================================================================
///   D1 Ethereum reorg hold: ER_REORG_HOLD, flagReorg, reorgResume, reorgEscape, the
///      `_at` hold predicate, `_leave`, reorgPrev, heldE, T_R.
///   D2 Bitcoin reorg hold: BR_REORG_HOLD, flagBtcReorg, resolveBtcReorg, bPrev, T_RB,
///      and with them the `lockBlk` / `spendBlk` provenance slots, which exist ONLY so
///      that a mirrored fact's block can later be re-tested for canonicity.
///   D3 Dispute: ED_DISPUTED, openDispute, resolveDispute.
///   D4 The EIP-1153 transient-storage reentrancy guard (see K10).
///   D5 The deferred-payout fallback (C6): `owed`, `withdraw`, PayoutDeferred, and the
///      50k stipend. The base does a plain transfer and reverts if it fails.
///   D6 The Cause taxonomy and the R1..R5 rollback labels in the transition log.
///
/// ============================================================================
///  BORDERLINE CALLS, each with the bucket it was put in
/// ============================================================================
///   B1 `hashlockActive` registry (C7)  ->  DEPENDABILITY, dropped.
///      It does not carry atomicity in V4. Cross-swap settlement is already
///      impossible without it: `mirrorBtcLock` content-binds the funding output to
///      THIS swap's H and v_B, and `mirrorBtcRedeem`/`mirrorBtcRefund` require the
///      spend to consume THIS swap's funding outpoint (K4), so evidence produced for
///      one swap can never settle another that happens to share H. What the registry
///      actually addresses is the griefing/availability vector C7 itself names — one
///      free transaction reserving a victim's H — which is an availability property,
///      not an atomicity one. It is therefore dependability. (It is also the single
///      largest dropped item on the happy path: a cold SSTORE at lockEth and a second
///      write at settlement.)
///   B2 `cancelAtE0` + `proposalDeadline` (R5)  ->  DEPENDABILITY, dropped.
///      At E0 no ETH is escrowed and no Bitcoin HTLC exists, so no allocation of funds
///      can be wrong there. cancelAtE0 exists to garbage-collect an abandoned proposal
///      and to give E0 a guaranteed terminal — a liveness / deadlock-freedom property.
///      `proposalDeadline` is the same machinery seen from lockEth (it bounds how long
///      a proposal stays fundable); with cancelAtE0 gone it has no atomicity role, and
///      `funded` exists only to stop a cancel racing a funding, so all three go
///      together. Dropping them is what keeps R5 out of the base as a unit.
///   B3 The propose-REJECT path (R5)  ->  DEPENDABILITY, dropped; the CHECKS ARE KEPT.
///      Routing invalid terms to ES_REJECTED instead of reverting is a TOTALITY
///      property of the automaton — every input has a defined transition and every
///      state reaches a terminal — which is deadlock-freedom, not atomicity. The two
///      behaviours are economically identical (no swap comes into existence either
///      way). The base therefore keeps every one of full's admissibility CHECKS,
///      including T_B < T_E and minMargin, and simply reverts instead of recording a
///      rejected terminal.
///   B4 The `b == B2` guard in finalizeRedeem  ->  ATOMICITY, kept.
///      Absent the Bitcoin hold it is implied by e == E3, but it is the guard that
///      makes settlement evidence-carried, so it is kept rather than argued away.
///   B5 `EthStateChanged` (emitted by the V2-era base on EVERY transition, computing a
///      sha256 over the whole record)  ->  NOT EMITTED, because V4-FULL DOES NOT EMIT
///      IT. Keeping it would have made the base look ~1-2k gas per transition more
///      expensive than it is and shrunk the measured dependability delta. The base
///      logs exactly what full logs, minus the two recovery-only fields (D6).
///   B6 `termsHash` / `stateHash` / `getSwap` / `isTerminal`  ->  kept. They are views:
///      zero runtime gas, and `termsHash` is the ETH->BTC commitment side of the
///      asymmetric mirror, which is part of the design under measurement.
///
/// @dev CONSTRUCTOR. (btcMirror, minMargin). `reorgWindow` is NOT taken: it
///      parameterises T_R and T_RB, both of which belong to the reorg holds (D1, D2),
///      so a baseline that accepted it would be storing a constant it cannot use.
contract SwapStateMachineBaseV4 {
    // ------------------------------------------------------------------- types
    // Enum ordinals match {SwapStateMachineV2} for every state the base retains, so a
    // harness reading getSwap() compares the two contracts without translation.
    enum EState {
        E0_PROPOSED,            // 0
        E1_ETH_LOCKED,          // 1
        E2_BTC_LOCK_MIRRORED,   // 2
        E3_BTC_REDEEM_MIRRORED, // 3
        E4_REDEEMED,            // 4  terminal
        E5_REFUNDED             // 5  terminal
    }

    enum BState {
        B0_PROPOSED,     // 0
        B1_BTC_LOCKED,   // 1
        B2_BTC_REDEEMED, // 2
        B3_BTC_REFUNDED  // 3
    }

    // Operation tags: the same byte values full uses, so logs are comparable.
    uint8 constant OP_PROPOSE = 1;        uint8 constant OP_LOCK_ETH = 4;
    uint8 constant OP_MIRROR_LOCK = 5;    uint8 constant OP_MIRROR_REDEEM = 6;
    uint8 constant OP_FINALIZE = 7;       uint8 constant OP_REFUND = 8;
    uint8 constant OP_MIRROR_REFUND = 9;

    /// @dev Six slots. Full needs eight: the two extra are the block-provenance slots
    ///      `lockBlk` / `spendBlk` (D2) and the recovery timers packed beside T_B.
    ///        slot 0  alice | e | b | exists | btcCltvHeight
    ///        slot 1  bob | TE | lockVout
    ///        slot 2  TB
    ///        slot 3  vE | vB
    ///        slot 4  H
    ///        slot 5  lockTxid   (outpoint binding, K4)
    struct Swap {
        address alice;         // initiator (ETH)
        EState  e;
        BState  b;
        bool    exists;
        uint32  btcCltvHeight; // CLTV height READ from the funding script (K3)

        address bob;           // responder
        uint64  TE;
        uint32  lockVout;      // index of the HTLC output in the funding tx

        uint64  TB;

        uint128 vE;
        uint128 vB;

        bytes32 H;
        bytes32 lockTxid;      // funding txid, for the outpoint binding
    }

    // ----------------------------------------------------------------- storage
    BTCMirror public immutable btcMirror;
    /// Minimum enforced separation T_E - T_B (assumption A4, made an invariant).
    uint256 public immutable minMargin;
    mapping(bytes32 => Swap) public swaps;

    // ------------------------------------------------------------------ events
    event Transition(bytes32 indexed swapId, EState e, BState b, uint8 op);
    event SecretRevealed(bytes32 indexed swapId, bytes32 secret);

    error Exists();          error BadTerms();        error NotState();
    error NotAlice();        error BadValue();        error BadSecret();
    error SpvInvalid();      error NotHtlcOutput();   error ValueMismatch();
    error HashlockMismatch(); error NotSpendingLock(); error CltvNotReached();
    error BeforeTE();        error BtcRedeemed();     error NoEvidence();
    error PayFailed();

    constructor(address btcMirror_, uint256 minMargin_) {
        require(btcMirror_ != address(0), "bad mirror");
        require(minMargin_ > 0, "bad margin");
        btcMirror = BTCMirror(btcMirror_);
        minMargin = minMargin_;
    }

    // ============================================================== C9 verdict =

    /// @dev C9, verbatim from {SwapStateMachineV2}: who the EVIDENCE says the escrow
    ///      belongs to. 0 = no evidence yet, 1 = the responder, 2 = the initiator.
    ///      b == B1 deliberately returns 0: it is the one state in which the outcome is
    ///      genuinely unknown, and it has no unproven exit.
    function _verdict(Swap storage s) private view returns (uint8) {
        if (s.b == BState.B2_BTC_REDEEMED) return 1;                        // redeem proven
        if (s.b == BState.B3_BTC_REFUNDED) return 2;                        // CLTV refund proven
        if (s.b == BState.B0_PROPOSED && block.timestamp >= s.TE) return 2; // no HTLC exists
        return 0;                                                           // B1: unknown
    }

    // ================================================================== setup =

    /// @notice Register the swap. Same admissibility checks as full (B3); invalid terms
    ///         revert here instead of being recorded as a rejected terminal.
    function propose(
        bytes32 swapId,
        address alice,
        address bob,
        uint256 vE,
        uint256 vB,
        bytes32 H,
        uint64  TE,
        uint64  TB
    ) external {
        Swap storage s = swaps[swapId];
        if (s.exists) revert Exists();

        if (
            alice == address(0) || bob == address(0) || vE == 0 || vB == 0 ||
            H == bytes32(0) || TE == 0 ||
            vE > type(uint128).max || vB > type(uint128).max
        ) revert BadTerms();
        if (TB >= TE) revert BadTerms();                              // K1 staggered timelock
        if (uint256(TE) - uint256(TB) < minMargin) revert BadTerms();  // K1 minimum separation
        if (TE <= block.timestamp) revert BadTerms();

        s.exists = true;
        s.alice = alice; s.bob = bob;
        s.vE = uint128(vE); s.vB = uint128(vB);
        s.H = H; s.TE = TE; s.TB = TB;
        // e and b are already E0 / B0 (zero values): no SSTORE needed.
        emit Transition(swapId, s.e, s.b, OP_PROPOSE);
    }

    // =========================================================== forward path =

    /// @notice E0 -> E1: Alice escrows exactly v_E.
    function lockEth(bytes32 swapId) external payable {
        Swap storage s = swaps[swapId];
        if (s.e != EState.E0_PROPOSED) revert NotState();
        if (msg.sender != s.alice) revert NotAlice();   // also rejects an unknown swapId
        if (msg.value != uint256(s.vE)) revert BadValue();

        s.e = EState.E1_ETH_LOCKED;
        emit Transition(swapId, s.e, s.b, OP_LOCK_ETH);
    }

    /// @notice E1 -> E2 and B0 -> B1: mirror the responder's BTC lock.
    /// @dev K2 + K3. The transaction bytes are bound to the SPV proof by
    ///      hash256(rawTx) == provenTxid, so the hashlock, the amount and the CLTV
    ///      height are READ OUT of the funding transaction rather than asserted.
    function mirrorBtcLock(
        bytes32 swapId,
        bytes calldata rawTx,
        bytes calldata witnessScript,
        uint32  voutIndex,
        bytes32 blockHashLE,
        bytes32[] calldata proof,
        uint256 index
    ) external {
        Swap storage s = swaps[swapId];
        if (s.e != EState.E1_ETH_LOCKED) revert NotState();
        if (s.b != BState.B0_PROPOSED) revert NotState();

        bytes32 txid = BtcTx.hash256(rawTx);
        if (!btcMirror.verifyTx(blockHashLE, txid, proof, index)) revert SpvInvalid();

        (uint64 value, bytes calldata spk) = BtcTx.outputAt(rawTx, voutIndex);
        if (!BtcTx.isP2WSH(spk, witnessScript)) revert NotHtlcOutput();
        if (uint256(value) != uint256(s.vB)) revert ValueMismatch();
        (bytes32 obsH, uint64 cltv) = BtcTx.parseHtlc(witnessScript);
        if (obsH != s.H) revert HashlockMismatch();

        // The Bitcoin CLTV is a BLOCK HEIGHT while s.TB is unix-comparable, so the two
        // cannot be compared on-chain. The observed height is RECORDED and is what the
        // refund mirror is later checked against (K5).
        s.btcCltvHeight = uint32(cltv);
        s.lockTxid = txid;
        s.lockVout = voutIndex;
        s.b = BState.B1_BTC_LOCKED;
        s.e = EState.E2_BTC_LOCK_MIRRORED;
        emit Transition(swapId, s.e, s.b, OP_MIRROR_LOCK);
    }

    /// @notice E2 -> E3 and B1 -> B2: mirror the initiator's BTC redeem, sync the secret.
    /// @dev K4: the redeem must SPEND THE FUNDING OUTPOINT. K8: preimage guard.
    ///      The secret is not persisted — it is already public in the redeem witness —
    ///      and atomicity is carried by the recorded state b == B2.
    function mirrorBtcRedeem(
        bytes32 swapId,
        bytes32 secret,
        bytes calldata rawTx,
        bytes32 blockHashLE,
        bytes32[] calldata proof,
        uint256 index
    ) external {
        Swap storage s = swaps[swapId];
        if (s.e != EState.E2_BTC_LOCK_MIRRORED) revert NotState();
        if (s.b != BState.B1_BTC_LOCKED) revert NotState();
        if (sha256(abi.encodePacked(secret)) != s.H) revert BadSecret();

        bytes32 txid = BtcTx.hash256(rawTx);
        if (!btcMirror.verifyTx(blockHashLE, txid, proof, index)) revert SpvInvalid();
        if (!BtcTx.spendsOutpoint(rawTx, s.lockTxid, s.lockVout)) revert NotSpendingLock();

        s.b = BState.B2_BTC_REDEEMED;
        s.e = EState.E3_BTC_REDEEM_MIRRORED;
        emit SecretRevealed(swapId, secret);
        emit Transition(swapId, s.e, s.b, OP_MIRROR_REDEEM);
    }

    /// @notice E3 -> E4: settle the mirrored redeem to the responder. Permissionless
    ///         push, payee fixed to `bob`. B4: the b == B2 guard is retained.
    function finalizeRedeem(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        if (s.e != EState.E3_BTC_REDEEM_MIRRORED) revert NotState();
        if (s.b != BState.B2_BTC_REDEEMED) revert NotState();
        s.e = EState.E4_REDEEMED;                     // K10: terminal before transfer
        _pay(s.bob, uint256(s.vE));
        emit Transition(swapId, s.e, s.b, OP_FINALIZE);
    }

    // ================================================================= refund =

    /// @notice E1|E2 -> E5: return the escrow to the initiator, ON EVIDENCE ONLY (K7).
    /// @dev C9. There is no timeout-carried exit: at b == B1 the outcome of the Bitcoin
    ///      HTLC is unknown, so the escrow does not move. A safety failure has become a
    ///      liveness failure, which is precisely the V4 trade this baseline must share
    ///      with full for the ablation to isolate the dependability layer.
    function refund(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        if (s.e != EState.E1_ETH_LOCKED && s.e != EState.E2_BTC_LOCK_MIRRORED)
            revert NotState();

        uint8 v = _verdict(s);
        if (v == 0) {
            if (block.timestamp < s.TE) revert BeforeTE();
            revert NoEvidence();        // b == B1: locked, outcome unproven
        }
        if (v == 1) revert BtcRedeemed();

        s.e = EState.E5_REFUNDED;                     // K10: terminal before transfer
        _pay(s.alice, uint256(s.vE));
        emit Transition(swapId, s.e, s.b, OP_REFUND);
    }

    /// @notice B1 -> B3: mirror the responder's CLTV refund of the HTLC.
    /// @dev K4 outpoint-bound, K5 CLTV-checked against the height READ from the funding
    ///      script, K6 refused once the escrow has settled to the responder. This is the
    ///      transition that MANUFACTURES the evidence `refund` consumes, so under C9 it
    ///      is an atomicity component, not a recovery convenience.
    function mirrorBtcRefund(
        bytes32 swapId,
        bytes calldata rawTx,
        bytes32 blockHashLE,
        bytes32[] calldata proof,
        uint256 index
    ) external {
        Swap storage s = swaps[swapId];
        if (s.b != BState.B1_BTC_LOCKED) revert NotState();
        if (s.e == EState.E4_REDEEMED) revert BtcRedeemed();          // K6 (C8)

        bytes32 txid = BtcTx.hash256(rawTx);
        if (!btcMirror.verifyTx(blockHashLE, txid, proof, index)) revert SpvInvalid();
        if (!BtcTx.spendsOutpoint(rawTx, s.lockTxid, s.lockVout)) revert NotSpendingLock();
        if (BtcTx.lockTime(rawTx) < s.btcCltvHeight) revert CltvNotReached();
        if (btcMirror.heightOf(blockHashLE) < s.btcCltvHeight) revert CltvNotReached();

        s.b = BState.B3_BTC_REFUNDED;
        emit Transition(swapId, s.e, s.b, OP_MIRROR_REFUND);
    }

    // ============================================================= settlement =

    /// @dev D5: a plain transfer. Full defers a rejected payout to `owed` so that no
    ///      counterparty can strand the escrow (C6); the base reverts, which is the
    ///      behaviour the deferred-payout fallback was added to remove.
    function _pay(address to, uint256 v) private {
        (bool ok, ) = to.call{value: v}("");
        if (!ok) revert PayFailed();
    }

    // ================================================================== views =

    /// @notice Commitment over the IMMUTABLE terms — what goes into the Bitcoin
    ///         OP_RETURN. Identical preimage to {SwapStateMachineV2.termsHash}.
    function termsHash(bytes32 swapId) public view returns (bytes32) {
        Swap storage s = swaps[swapId];
        return sha256(abi.encodePacked(
            swapId, s.alice, s.bob, s.vE, s.vB, s.H, s.TE, s.TB
        ));
    }

    /// @notice Live state commitment: terms plus where both automata stand.
    function stateHash(bytes32 swapId) public view returns (bytes32) {
        Swap storage s = swaps[swapId];
        return sha256(abi.encodePacked(
            swapId, uint8(s.e), uint8(s.b), s.alice, s.bob, s.vE, s.vB, s.H, s.TE, s.TB
        ));
    }

    function isTerminal(bytes32 swapId) external view returns (bool) {
        EState st = swaps[swapId].e;
        return st == EState.E4_REDEEMED || st == EState.E5_REFUNDED;
    }

    /// @notice The same ten-tuple shape {SwapStateMachineV2.getSwap} exposes, so the
    ///         measurement harnesses read both contracts with one code path. The secret
    ///         slot is always zero: it is never persisted, in either contract.
    function getSwap(bytes32 swapId)
        external
        view
        returns (
            address alice, address bob, uint256 vE, uint256 vB, bytes32 H,
            uint256 TE, uint256 TB, EState e, BState b, bytes32 secret
        )
    {
        Swap storage s = swaps[swapId];
        return (s.alice, s.bob, s.vE, s.vB, s.H, s.TE, s.TB, s.e, s.b, bytes32(0));
    }
}
