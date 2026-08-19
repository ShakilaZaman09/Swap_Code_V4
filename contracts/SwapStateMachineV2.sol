// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BTCMirror} from "./BTCMirror.sol";
import {BtcTx} from "./libraries/BtcTx.sol";

/// @title  SwapStateMachineV2  —  mirror-synchronized, deadlock-free, race-free
///         cross-chain atomic swap between Ethereum and Bitcoin.
///
/// @notice Alice is the INITIATOR on Ethereum (locks ETH, holds secret s,
///         H = sha256(s), wants BTC, long timelock T_E). Bob is the RESPONDER on
///         Bitcoin (locks BTC in a P2WSH HTLC, wants ETH, short timelock T_B).
///         The single hashlock H couples both legs, and the invariant T_B < T_E is
///         enforced at setup.
///
///         ASYMMETRIC STATE MIRRORING (the contribution)
///         ---------------------------------------------
///           * BTC -> ETH is ENFORCED. Every Bitcoin fact is admitted only after an
///             SPV Merkle proof against a canonical, minConf-buried header in
///             {BTCMirror}, and is CONTENT-BOUND to this swap: the lock by parsing
///             the funding transaction, the redeem and refund by requiring that they
///             spend the funding outpoint.
///           * ETH -> BTC is a COMMITMENT. `termsHash` is queried through the
///             verifier contract and folded into a Bitcoin OP_RETURN.
///
///         WHAT MIRRORING BUYS OVER A BASE HTLC
///         ------------------------------------
///           * Safety: once the BTC redeem is mirrored (s.b == B2), ANYONE can block
///             Alice's refund — even past T_E — so a slow Bob cannot be griefed into
///             a grab-both.
///           * Liveness: Bob refuses to lock BTC until Alice's ETH lock is verified
///             at its Ethereum source, so he never funds against a phantom lock.
///
///         REDEEM ROUTE (single, SPV-mirrored)
///         -----------------------------------
///           mirrorBtcRedeem (E2 -> E3) then finalizeRedeem (E3 -> E4). There is no
///           secret-only side entry.
///
///         ROLLBACK PRIMITIVES
///         -------------------
///           R1 timelock refund     : E1|E2 --(t>=T_E, b notin {B2,BR})--> E5  (Alice)
///           R2 complete-via-mirror : E3 --(b==B2)--> E4                       (Bob)
///           R3 reorg hold + escape : E1|E2|E3 -> ER -> {resume | escape}
///                                    B1|B2|B3 -> BR -> {restore | roll back}
///           R4 dispute -> verdict  : E2 -> ED -> {E4 if secret | E5 after T_E}
///           R5 setup rejection     : E0 -> ES   /   B0 -> BS
///
///         Every reachable state provably reaches a terminal in
///           T_f = { E4, E5, ES ; B2, B3, BS }   (deadlock-free).
///
/// ============================================================================
///  V4 CORRECTIONS  (state-machine only; no protocol redesign)
/// ============================================================================
///  C1 HOLDS ARE TRANSITION-PRESERVING. A hold may add transitions, never remove
///     one. All guarded actions now go through `_at`, which accepts a state either
///     directly or as the state suspended by the Ethereum hold; completing a held
///     action clears the hold. This removes two defects at once: the initiator can
///     no longer suppress the redeem mirror by entering ER (so the b != B2 guard
///     always arms), and ER with b == B2 is no longer a state in which nothing is
///     enabled.
///  C2 ESCAPE IS NOT A SHORTCUT. `reorgEscape` now requires t >= T_E as well as
///     t >= T_R, so the hold cannot reach an outcome earlier than R1 would.
///  C3 THE BITCOIN HOLD IS REAL. BR was declared but unwritable. It is now entered
///     by `flagBtcReorg` on on-chain evidence (the block carrying the mirrored fact
///     is no longer canonical) and always leaves within one window, either restoring
///     the fact or rolling the mirrored axis back to the state that preceded it.
///  C4 REDEEM AND REFUND ARE OUTPOINT-BOUND. Both previously accepted any proven
///     txid. They must now spend the funding outpoint, so B2 and B3 are evidence.
///  C5 THE VERDICT DOES NOT FALSIFY THE MIRROR. R4 pays Bob without writing
///     b = B2; (E4, B1) is an honest terminal meaning "escrow settled, redeem not
///     yet mirrored". Writing an unproven Bitcoin state is exactly what the mirror
///     exists to prevent.
///  C6 SETTLEMENT CANNOT REVERT. A payee that rejects the transfer is credited and
///     the terminal is still reached, so no counterparty can strand the escrow.
///  C7 THE HASHLOCK IS RESERVED AT FUNDING, not at proposal, so reserving it costs
///     v_E and a busy hashlock reverts instead of rejecting the victim's swap.
///  C8 A CLTV REFUND IS NOT MIRRORED AFTER THE ESCROW HAS SETTLED TO THE RESPONDER.
///  C9 SETTLEMENT IS EVIDENCE-CARRIED, NEVER TIMEOUT-CARRIED.
///     Every previous grab-both, in both directions, came from settling the escrow
///     without knowing which HTLC leaf was spent:
///       * the initiator spends the redeem leaf, nobody mirrors it, and the T_E
///         timeout pays her the escrow as well;
///       * the responder recovers his bitcoin through the CLTV leaf, holds a preimage
///         that became public without a confirmed redeem, and the dispute verdict pays
///         him the escrow as well.
///     Neither is a failure of a guard. Both are settlements decided by a clock rather
///     than by evidence. A public preimage cannot distinguish them either: it is
///     consistent BOTH with a redeem that confirmed and with one the responder replaced.
///     Only proof of WHICH LEAF WAS SPENT separates the two outcomes, so that is now
///     the only thing the escrow settles on:
///
///         b == B2  (redeem proven)          -> responder
///         b == B3  (CLTV refund proven)     -> initiator
///         b == B0  (no HTLC ever mirrored)  -> initiator, after T_E; sound because
///                                              with no Bitcoin HTLC in existence the
///                                              initiator cannot have taken anything
///         b == B1  (locked, outcome unknown) -> NO SETTLEMENT. This is the only state
///                                              in which the outcome is genuinely
///                                              unknown, and it is the only one that
///                                              loses its unproven exit.
///
///     This is sound because the Bitcoin HTLC output is money: it is always spent, by
///     the initiator with the preimage or by the responder after CLTV, and never both.
///     A proof therefore always comes to exist, and each proof is submitted by the
///     party it pays -- so neither party depends on the other acting, which is exactly
///     the dependency that produced both grab-both directions.
///
///     The cost is that a safety failure becomes a LIVENESS failure: if no party ever
///     carries a proof the escrow rests at B1 rather than settling wrongly. Atomicity
///     no longer rests on assumption (A5); only liveness does.
contract SwapStateMachineV2 {
    // ------------------------------------------------------------------- types
    enum EState {
        E0_PROPOSED,            // 0  terms registered
        E1_ETH_LOCKED,          // 1  Alice escrowed ETH
        E2_BTC_LOCK_MIRRORED,   // 2  BTC lock SPV+content verified on Ethereum
        E3_BTC_REDEEM_MIRRORED, // 3  BTC redeem SPV verified; secret revealed
        E4_REDEEMED,            // 4  terminal: ETH paid to Bob
        E5_REFUNDED,            // 5  terminal: ETH returned to Alice
        ER_REORG_HOLD,          // 6  transient: Ethereum reorg hold (R3)
        ED_DISPUTED,            // 7  transient: dispute open (R4)
        ES_REJECTED             // 8  terminal: setup rejected (R5)
    }

    /// Mirrored Bitcoin automaton M_B (updated only under SPV proof).
    enum BState {
        B0_PROPOSED,     // 0
        B1_BTC_LOCKED,   // 1  HTLC funded (SPV + content verified)
        B2_BTC_REDEEMED, // 2  redeem-leaf spent (secret revealed)
        B3_BTC_REFUNDED, // 3  refund-leaf spent (CLTV)
        BR_REORG_HOLD,   // 4  transient: mirrored fact orphaned, contested (R3)
        BS_REJECTED      // 5  terminal: setup rejected
    }

    /// Recovery-cause tags for auditability (mirrors the paper's cause classes).
    enum Cause { NONE, ABANDON, REORG, RACE, EVICT, STALL, VERIFY, BOUNDARY }

    // Operation / rollback tags for the transition log. V4 replaces the two dynamic
    // `string` parameters, which cost ~1-2k gas on every transition, with one byte each.
    uint8 constant OP_PROPOSE = 1;  uint8 constant OP_REJECT = 2;
    uint8 constant OP_CANCEL = 3;   uint8 constant OP_LOCK_ETH = 4;
    uint8 constant OP_MIRROR_LOCK = 5;   uint8 constant OP_MIRROR_REDEEM = 6;
    uint8 constant OP_FINALIZE = 7;      uint8 constant OP_REFUND = 8;
    uint8 constant OP_MIRROR_REFUND = 9; uint8 constant OP_FLAG_REORG_E = 10;
    uint8 constant OP_RESUME_E = 11;     uint8 constant OP_ESCAPE_E = 12;
    uint8 constant OP_FLAG_REORG_B = 13; uint8 constant OP_RESTORE_B = 14;
    uint8 constant OP_ROLLBACK_B = 15;   uint8 constant OP_OPEN_DISPUTE = 16;
    uint8 constant OP_CLAIM = 17;        uint8 constant OP_VERDICT_REFUND = 18;

    uint8 constant R_NONE = 0; uint8 constant R1 = 1; uint8 constant R2 = 2;
    uint8 constant R3 = 3; uint8 constant R4 = 4; uint8 constant R5 = 5;

    /// @dev V4 packs the record from thirteen slots to eight, and every field that
    ///      remains is READ by some transition. The previous version stored two txids
    ///      that nothing ever read and spent four whole slots on timestamps.
    ///        slot 0  alice | e | b | reorgPrev | bPrev | funded | heldE | exists
    ///                      | cause | btcCltvHeight
    ///        slot 1  bob | TE | lockVout
    ///        slot 2  TB | TR | TRB | proposalDeadline
    ///        slot 3  vE | vB
    ///        slot 4  H
    ///        slot 5  lockTxid   (redeem/refund outpoint binding)
    ///        slot 6  lockBlk    (Bitcoin reorg hold)
    ///        slot 7  spendBlk   (Bitcoin reorg hold; B2 and B3 are exclusive)
    struct Swap {
        address alice;      // initiator (ETH), refunded on rollback
        EState  e;
        BState  b;
        EState  reorgPrev;  // state to resume after an Ethereum reorg clears
        BState  bPrev;      // state to restore after a Bitcoin reorg clears
        bool    funded;
        bool    heldE;      // the Ethereum hold may be entered once
        bool    exists;
        Cause   cause;
        uint32  btcCltvHeight; // CLTV height READ from the funding script

        address bob;        // responder, receives ETH via the mirrored redeem
        uint64  TE;         // ETH refund timelock (unix)
        uint32  lockVout;   // index of the HTLC output in the funding tx

        uint64  TB;         // BTC refund timelock (unix-comparable), invariant TB<TE
        uint64  TR;         // Ethereum reorg-hold escape deadline
        uint64  TRB;        // Bitcoin reorg-hold resolution deadline
        uint64  proposalDeadline;

        uint128 vE;         // wei escrowed by Alice
        uint128 vB;         // agreed BTC amount (sats)

        bytes32 H;          // hashlock = sha256(secret)
        bytes32 lockTxid;   // proven at the lock mirror
        bytes32 lockBlk;    // block that carried the lock
        bytes32 spendBlk;   // block that carried the redeem or the refund
    }

    // ----------------------------------------------------------------- storage
    BTCMirror public immutable btcMirror;
    mapping(bytes32 => Swap) public swaps;
    mapping(bytes32 => bool) public hashlockActive; // H-collision guard (see C7)
    mapping(address => uint256) public owed;        // deferred payouts (see C6)
    uint256 public immutable reorgWindow;
    /// Minimum enforced separation T_E - T_B (assumption A4, made an invariant).
    uint256 public immutable minMargin;

    // ------------------------------------------------------------------ events
    event Transition(bytes32 indexed swapId, EState e, BState b, Cause cause, uint8 rollback, uint8 op);
    event EthStateChanged(bytes32 indexed swapId, EState e, bytes32 stateHash);
    event SecretRevealed(bytes32 indexed swapId, bytes32 secret);
    event PayoutDeferred(bytes32 indexed swapId, address indexed to, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);

    error Exists();      error NotState();   error NotParty();      error NotAlice();
    error BadValue();    error Expired();    error BeforeDeadline(); error HashlockBusy();
    error BadSecret();   error SpvInvalid(); error NotHtlcOutput();  error ValueMismatch();
    error HashlockMismatch(); error NotSpendingLock(); error CltvNotReached();
    error BeforeTE();    error BtcRedeemed(); error BtcRefunded();   error BtcContested();
    error StillCanonical(); error HoldActive(); error AlreadyHeld(); error Reentrancy();
    error NothingOwed(); error NoEvidence();

    /// @dev Transient storage (EIP-1153): the reentrancy guard no longer pays ~2.9k
    ///      gas of SSTORE per guarded call.
    uint256 private constant _LOCK =
        0x1c1cd0f9e7b2e2b0f9a1d4c73f4b7c8e2a5d6f1b3c8e9a0d2f4b6c8e0a2d4f6b;

    modifier nonReentrant() {
        assembly ("memory-safe") {
            if tload(_LOCK) { mstore(0x00, 0xab143c06) revert(0x1c, 0x04) }
            tstore(_LOCK, 1)
        }
        _;
        assembly ("memory-safe") { tstore(_LOCK, 0) }
    }

    constructor(address btcMirror_, uint256 minMargin_, uint256 reorgWindow_) {
        require(btcMirror_ != address(0), "bad mirror");
        require(minMargin_ > 0, "bad margin");
        require(reorgWindow_ > 0, "bad reorg window");
        btcMirror = BTCMirror(btcMirror_);
        minMargin = minMargin_;
        reorgWindow = reorgWindow_;
    }

    // ============================================ C1: the hold predicate ======

    /// @dev The transition-preservation rule in code: an action guarded on state
    ///      `want` is equally enabled while a TRANSIENT state suspends `want`.
    ///
    ///      C1a: this covers BOTH transients, not just the reorg hold. A dispute is
    ///      enterable only from E2, so ED suspends E2 exactly as ER suspends
    ///      `reorgPrev`. Omitting it left a genuine sink: with the initiator's redeem
    ///      spent on Bitcoin but not yet mirrored, opening a dispute locked the
    ///      responder out of `mirrorBtcRedeem` -- his only route to the escrow -- while
    ///      the refund leaf was already unspendable, so the verdict could never acquire
    ///      evidence and nothing at all was enabled. Preserving E2's transitions through
    ///      ED removes it: the evidence arrives, the dispute clears, and the escrow
    ///      settles to whoever the Bitcoin chain names.
    function _at(Swap storage s, EState want) private view returns (bool) {
        return s.e == want
            || (s.e == EState.ER_REORG_HOLD && s.reorgPrev == want)
            || (s.e == EState.ED_DISPUTED && want == EState.E2_BTC_LOCK_MIRRORED);
    }

    /// @dev C9: who the evidence says the escrow belongs to.
    ///      0 = no evidence yet, 1 = the responder, 2 = the initiator.
    function _verdict(Swap storage s) private view returns (uint8) {
        if (s.b == BState.B2_BTC_REDEEMED) return 1;                 // redeem proven
        if (s.b == BState.B3_BTC_REFUNDED) return 2;                 // CLTV refund proven
        if (s.b == BState.B0_PROPOSED && block.timestamp >= s.TE) return 2; // no HTLC exists
        return 0;                                                    // B1 or BR: unknown
    }

    /// @dev Completing a held action clears the hold.
    function _leave(Swap storage s, EState next) private {
        s.e = next;
        if (s.reorgPrev != EState.E0_PROPOSED) s.reorgPrev = EState.E0_PROPOSED;
    }

    // ================================================= setup (E0 / R5) ========

    /// @notice Register the swap. Invariant violations route to ES via R5.
    /// @dev V4: nothing is written before validation, so a rejected swapId no longer
    ///      leaves behind the terms of a swap that was never accepted.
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
        ) return _reject(swapId, s);
        if (TB >= TE) return _reject(swapId, s);                              // R5
        if (uint256(TE) - uint256(TB) < minMargin) return _reject(swapId, s); // R5
        if (TE <= block.timestamp) return _reject(swapId, s);                 // R5

        s.exists = true;
        s.alice = alice; s.bob = bob;
        s.vE = uint128(vE); s.vB = uint128(vB);
        s.H = H; s.TE = TE; s.TB = TB;
        s.proposalDeadline = uint64(block.timestamp + 1 hours);
        // e and b are already E0 / B0 (zero values): no SSTORE needed.
        _log(swapId, s, Cause.NONE, R_NONE, OP_PROPOSE);
    }

    function _reject(bytes32 swapId, Swap storage s) private {
        s.exists = true;
        s.e = EState.ES_REJECTED;
        s.b = BState.BS_REJECTED;
        s.cause = Cause.VERIFY;
        _log(swapId, s, Cause.VERIFY, R5, OP_REJECT);
    }

    /// @notice E0 -> ES (R5): Alice never funds; cancel after the proposal deadline.
    function cancelAtE0(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        if (s.e != EState.E0_PROPOSED || s.funded) revert NotState();
        if (block.timestamp < s.proposalDeadline) revert BeforeDeadline();
        s.e = EState.ES_REJECTED;
        s.b = BState.BS_REJECTED;
        s.cause = Cause.ABANDON;
        _log(swapId, s, Cause.ABANDON, R5, OP_CANCEL);
    }

    // ================================================= forward path ===========

    /// @notice E0 -> E1: Alice escrows exactly vE.
    /// @dev C7: the hashlock is reserved HERE. Reserving it at `propose` let one free
    ///      transaction permanently reject a victim's swap by front-running its H.
    function lockEth(bytes32 swapId) external payable {
        Swap storage s = swaps[swapId];
        if (s.e != EState.E0_PROPOSED || s.funded) revert NotState();
        if (msg.sender != s.alice) revert NotAlice();
        if (msg.value != uint256(s.vE)) revert BadValue();
        if (block.timestamp >= s.proposalDeadline) revert Expired();
        if (hashlockActive[s.H]) revert HashlockBusy();

        hashlockActive[s.H] = true;
        s.funded = true;
        s.e = EState.E1_ETH_LOCKED;
        _log(swapId, s, Cause.NONE, R_NONE, OP_LOCK_ETH);
    }

    /// @notice E1 -> E2 and B0 -> B1: mirror Bob's BTC lock. The transaction bytes are
    ///         supplied and bound to the SPV proof by hash256(rawTx) == provenTxid, so
    ///         the hashlock, the amount and the CLTV height are READ OUT of the funding
    ///         transaction rather than asserted by the caller.
    /// @dev C1: enabled inside the Ethereum hold.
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
        if (!_at(s, EState.E1_ETH_LOCKED)) revert NotState();
        if (s.b != BState.B0_PROPOSED) revert NotState();

        bytes32 txid = BtcTx.hash256(rawTx);
        if (!btcMirror.verifyTx(blockHashLE, txid, proof, index)) revert SpvInvalid();

        (uint64 value, bytes calldata spk) = BtcTx.outputAt(rawTx, voutIndex);
        if (!BtcTx.isP2WSH(spk, witnessScript)) revert NotHtlcOutput();
        if (uint256(value) != uint256(s.vB)) revert ValueMismatch();
        (bytes32 obsH, uint64 cltv) = BtcTx.parseHtlc(witnessScript);
        if (obsH != s.H) revert HashlockMismatch();

        // The Bitcoin CLTV is a BLOCK HEIGHT while s.TB is unix-comparable, so the two
        // cannot be compared on-chain. The observed height is RECORDED, and it is what
        // the refund mirror is later checked against.
        s.btcCltvHeight = uint32(cltv);
        s.lockTxid = txid;
        s.lockVout = voutIndex;
        s.lockBlk = blockHashLE;
        s.b = BState.B1_BTC_LOCKED;
        _leave(s, EState.E2_BTC_LOCK_MIRRORED);
        _log(swapId, s, Cause.NONE, R_NONE, OP_MIRROR_LOCK);
    }

    /// @notice E2 -> E3 and B1 -> B2: mirror Alice's BTC redeem and sync the secret.
    /// @dev C4: the redeem must SPEND THE FUNDING OUTPOINT. The previous version
    ///      accepted any proven txid, so "the redeem" was bound to this swap only by
    ///      the preimage.
    /// @dev C1: enabled inside the Ethereum hold. This is the transition the old hold
    ///      removed, which is what let the initiator escape while holding the BTC.
    function mirrorBtcRedeem(
        bytes32 swapId,
        bytes32 secret,
        bytes calldata rawTx,
        bytes32 blockHashLE,
        bytes32[] calldata proof,
        uint256 index
    ) external {
        Swap storage s = swaps[swapId];
        if (!_at(s, EState.E2_BTC_LOCK_MIRRORED)) revert NotState();
        if (s.b != BState.B1_BTC_LOCKED) revert NotState();
        if (sha256(abi.encodePacked(secret)) != s.H) revert BadSecret();

        bytes32 txid = BtcTx.hash256(rawTx);
        if (!btcMirror.verifyTx(blockHashLE, txid, proof, index)) revert SpvInvalid();
        if (!BtcTx.spendsOutpoint(rawTx, s.lockTxid, s.lockVout)) revert NotSpendingLock();

        // The secret is NOT persisted: it is already public on Bitcoin in the redeem
        // witness and is published here. Atomicity is carried by the recorded state
        // b == B2, which blocks the conflicting refund permissionlessly.
        s.spendBlk = blockHashLE;
        s.b = BState.B2_BTC_REDEEMED;
        _leave(s, EState.E3_BTC_REDEEM_MIRRORED);
        emit SecretRevealed(swapId, secret);
        _log(swapId, s, Cause.NONE, R_NONE, OP_MIRROR_REDEEM);
    }

    /// @notice E3 -> E4 (R2): finalize the mirrored redeem; pays Bob. Permissionless
    ///         push; payout fixed to `bob` (front-run safe).
    /// @dev C1: enabled inside the Ethereum hold — this is what removes the ER/B2 sink.
    ///      Requires b == B2 so a redeem under Bitcoin reorg dispute cannot settle.
    function finalizeRedeem(bytes32 swapId) external nonReentrant {
        Swap storage s = swaps[swapId];
        if (!_at(s, EState.E3_BTC_REDEEM_MIRRORED)) revert NotState();
        if (s.b != BState.B2_BTC_REDEEMED) revert BtcContested();
        _leave(s, EState.E4_REDEEMED);
        s.cause = Cause.STALL;
        _settle(swapId, s, s.bob, R2, OP_FINALIZE);
    }

    // ================================================= rollback (R1) ==========

    /// @notice E1|E2 -> E5 (R1): timelock refund to Alice. Blocked once the BTC redeem
    ///         is mirrored (b == B2) — the cross-chain grab-both guard — and while the
    ///         Bitcoin axis is contested (b == BR), since an orphaned redeem may yet
    ///         re-confirm. The Bitcoin hold always resolves within one window, so this
    ///         cannot stall.
    /// @dev C1: enabled inside the Ethereum hold, under identical guards.
    function refund(bytes32 swapId) external nonReentrant {
        Swap storage s = swaps[swapId];
        if (!_at(s, EState.E1_ETH_LOCKED) && !_at(s, EState.E2_BTC_LOCK_MIRRORED))
            revert NotState();
        // C9: the escrow returns to the initiator only on evidence that she did NOT
        // take the bitcoin -- either the CLTV refund is proven, or no HTLC was ever
        // mirrored at all. At B1 the outcome is unknown and there is no exit.
        uint8 v = _verdict(s);
        if (v == 0) {
            if (s.b == BState.BR_REORG_HOLD) revert BtcContested();
            if (block.timestamp < s.TE) revert BeforeTE();
            revert NoEvidence();
        }
        if (v == 1) revert BtcRedeemed();
        _leave(s, EState.E5_REFUNDED);
        s.cause = Cause.ABANDON;
        _settle(swapId, s, s.alice, R1, OP_REFUND);
    }

    /// @notice B1 -> B3 (R1, BTC side): mirror Bob's CLTV refund of the HTLC.
    /// @dev C4: outpoint-bound, and the CLTV is checked against the height READ from
    ///      the funding script rather than against a unix timestamp Bitcoin never
    ///      enforced. This matters because the R4 verdict reads b == B3 to refuse a
    ///      claim, so an unbound B3 would be a griefing vector.
    function mirrorBtcRefund(
        bytes32 swapId,
        bytes calldata rawTx,
        bytes32 blockHashLE,
        bytes32[] calldata proof,
        uint256 index
    ) external {
        Swap storage s = swaps[swapId];
        if (s.b != BState.B1_BTC_LOCKED) revert NotState();
        // C8: once the escrow has settled TO BOB, a CLTV refund of the same HTLC would
        // put both legs in his hands. On Bitcoin the two are mutually exclusive (the
        // redeem leaf and the refund leaf spend the same output), so recording B3 here
        // could only ever mirror a state that did not happen. Refusing it keeps the
        // joint terminal set exactly {E4,E5,ES} x {B2,B3,BS} and removes (E4,B3) from
        // the reachable space rather than leaving it to an assumption.
        if (s.e == EState.E4_REDEEMED) revert BtcRedeemed();

        bytes32 txid = BtcTx.hash256(rawTx);
        if (!btcMirror.verifyTx(blockHashLE, txid, proof, index)) revert SpvInvalid();
        if (!BtcTx.spendsOutpoint(rawTx, s.lockTxid, s.lockVout)) revert NotSpendingLock();
        if (BtcTx.lockTime(rawTx) < s.btcCltvHeight) revert CltvNotReached();
        if (btcMirror.heightOf(blockHashLE) < s.btcCltvHeight) revert CltvNotReached();

        s.spendBlk = blockHashLE;
        s.b = BState.B3_BTC_REFUNDED;
        _log(swapId, s, Cause.ABANDON, R1, OP_MIRROR_REFUND);
    }

    // =========================================== reorg hold, ETH side (R3) ====

    /// @notice E1|E2|E3 -> ER (R3 enter). Party-restricted, enterable once.
    /// @dev A contract cannot observe a reorganisation of its own chain — such a reorg
    ///      rewinds contract state atomically with the chain — so this hold takes no
    ///      evidence and is safe by CONSTRUCTION instead. It only EXTENDS T_E, so it
    ///      can never remove the initiator's refund and can only buy the responder
    ///      time: the initiator has no incentive to call it, and the responder may
    ///      call it once. That bounds liveness without an oracle.
    function flagReorg(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        if (msg.sender != s.alice && msg.sender != s.bob) revert NotParty();
        if (s.heldE) revert AlreadyHeld();
        if (
            s.e != EState.E1_ETH_LOCKED && s.e != EState.E2_BTC_LOCK_MIRRORED &&
            s.e != EState.E3_BTC_REDEEM_MIRRORED
        ) revert NotState();

        s.heldE = true;
        s.reorgPrev = s.e;
        s.e = EState.ER_REORG_HOLD;
        s.TR = uint64(block.timestamp + reorgWindow);
        s.TE = uint64(uint256(s.TE) + reorgWindow); // the hold BUYS time
        s.cause = Cause.REORG;
        _log(swapId, s, Cause.REORG, R3, OP_FLAG_REORG_E);
    }

    /// @notice ER -> reorgPrev (R3 resume): the reorg cleared before TR.
    function reorgResume(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        if (s.e != EState.ER_REORG_HOLD) revert NotState();
        if (block.timestamp >= s.TR) revert HoldActive();
        s.e = s.reorgPrev;
        s.reorgPrev = EState.E0_PROPOSED;
        _log(swapId, s, Cause.NONE, R3, OP_RESUME_E);
    }

    /// @notice ER -> E4|E5 (R3 escape): the hold expired.
    /// @dev C2: requires t >= T_E as well as t >= T_R, so the hold is strictly harder
    ///      to exit than R1 and cannot produce an outcome the suspended state could
    ///      not. At b == B2 it COMPLETES rather than refunding: refunding there would
    ///      be the grab-both edge ER/B2 -> E5/B2.
    function reorgEscape(bytes32 swapId) external nonReentrant {
        Swap storage s = swaps[swapId];
        if (s.e != EState.ER_REORG_HOLD) revert NotState();
        if (block.timestamp < s.TR) revert HoldActive();
        if (block.timestamp < s.TE) revert BeforeTE();
        if (s.b == BState.BR_REORG_HOLD) revert BtcContested();

        // C9: the escape settles on the same evidence as every other exit. Expiry of a
        // hold is not itself evidence about the Bitcoin leg.
        uint8 v = _verdict(s);
        if (v == 0) revert NoEvidence();
        s.cause = Cause.REORG;
        if (v == 1) {
            _leave(s, EState.E4_REDEEMED);
            _settle(swapId, s, s.bob, R3, OP_ESCAPE_E);
        } else {
            _leave(s, EState.E5_REFUNDED);
            _settle(swapId, s, s.alice, R3, OP_ESCAPE_E);
        }
    }

    // =========================================== reorg hold, BTC side (R3) ====

    /// @notice B1|B2|B3 -> BR (R3 enter, Bitcoin side).
    /// @dev C3: unlike an Ethereum reorg, a Bitcoin reorg IS verifiable here, because
    ///      the relay reports which block holds each height. Permissionless: the
    ///      evidence is on-chain, not a party's claim. In the previous version BR
    ///      appeared in the enum and in one guard while no code path could write it.
    function flagBtcReorg(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        if (
            s.e == EState.E4_REDEEMED || s.e == EState.E5_REFUNDED ||
            s.e == EState.ES_REJECTED
        ) revert NotState(); // the escrow already settled; nothing left to repair

        bytes32 blk;
        if (s.b == BState.B1_BTC_LOCKED) blk = s.lockBlk;
        else if (s.b == BState.B2_BTC_REDEEMED || s.b == BState.B3_BTC_REFUNDED) blk = s.spendBlk;
        else revert NotState();

        if (btcMirror.isCanonical(blk)) revert StillCanonical();

        s.bPrev = s.b;
        s.b = BState.BR_REORG_HOLD;
        s.TRB = uint64(block.timestamp + reorgWindow);
        s.cause = Cause.REORG;
        _log(swapId, s, Cause.REORG, R3, OP_FLAG_REORG_B);
    }

    /// @notice BR -> bPrev, or BR -> the state preceding the orphaned fact.
    /// @dev Two exits, one of which is always enabled, so the hold cannot stall:
    ///      RESTORE when the block re-enters the canonical chain, or ROLL BACK once
    ///      the window expires. The Ethereum axis is rolled back in step so the two
    ///      never disagree. Neither direction writes an unproven state.
    function resolveBtcReorg(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        if (s.b != BState.BR_REORG_HOLD) revert NotState();

        bytes32 blk = (s.bPrev == BState.B1_BTC_LOCKED) ? s.lockBlk : s.spendBlk;
        if (btcMirror.isCanonical(blk)) {
            s.b = s.bPrev;                       // the reorg reversed itself
            s.bPrev = BState.B0_PROPOSED;
            _log(swapId, s, Cause.REORG, R3, OP_RESTORE_B);
            return;
        }
        if (block.timestamp < s.TRB) revert HoldActive();

        if (s.bPrev == BState.B1_BTC_LOCKED) {
            s.b = BState.B0_PROPOSED;            // the funding is gone
            s.lockTxid = bytes32(0);
            s.lockBlk = bytes32(0);
            if (_at(s, EState.E2_BTC_LOCK_MIRRORED)) _rollbackE(s, EState.E1_ETH_LOCKED);
        } else {
            s.b = BState.B1_BTC_LOCKED;          // the spend is gone; coins locked again
            s.spendBlk = bytes32(0);
            if (_at(s, EState.E3_BTC_REDEEM_MIRRORED)) _rollbackE(s, EState.E2_BTC_LOCK_MIRRORED);
        }
        s.bPrev = BState.B0_PROPOSED;
        _log(swapId, s, Cause.REORG, R3, OP_ROLLBACK_B);
    }

    function _rollbackE(Swap storage s, EState to) private {
        if (s.e == EState.ER_REORG_HOLD) s.reorgPrev = to;
        else s.e = to;
    }

    // ================================================= dispute (R4) ===========

    /// @notice E2 -> ED (R4): open a dispute. Party-only.
    function openDispute(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        if (msg.sender != s.alice && msg.sender != s.bob) revert NotParty();
        if (s.e != EState.E2_BTC_LOCK_MIRRORED) revert NotState();
        s.e = EState.ED_DISPUTED;
        s.cause = Cause.RACE;
        _log(swapId, s, Cause.RACE, R4, OP_OPEN_DISPUTE);
    }

    /// @notice ED -> E4|E5 (R4 verdict): deterministic and evidence-based.
    ///
    /// @dev C9: the verdict no longer takes a preimage. The previous claim branch paid
    ///      the responder on a preimage alone -- a secret-only settlement route, exactly
    ///      the one this design removed from the forward path, and it carried the same
    ///      exposure: a preimage can become public without the redeem ever confirming
    ///      (a fee-bumped CLTV refund can replace a broadcast redeem), after which the
    ///      responder holds his bitcoin AND the preimage. A public preimage is therefore
    ///      consistent with both outcomes and cannot decide between them. The verdict
    ///      now reads the same evidence every other exit reads.
    function resolveDispute(bytes32 swapId) external nonReentrant {
        Swap storage s = swaps[swapId];
        if (s.e != EState.ED_DISPUTED) revert NotState();
        if (s.b == BState.BR_REORG_HOLD) revert BtcContested();

        uint8 v = _verdict(s);
        if (v == 0) revert NoEvidence();
        s.cause = Cause.RACE;
        if (v == 1) {
            s.e = EState.E4_REDEEMED;
            _settle(swapId, s, s.bob, R4, OP_CLAIM);
        } else {
            s.e = EState.E5_REFUNDED;
            _settle(swapId, s, s.alice, R4, OP_VERDICT_REFUND);
        }
    }

    // ================================================= settlement =============

    /// @dev C6: settlement can never revert. The previous version wrapped the push in
    ///      `require(ok)`, so a payee that rejects ETH left the swap in E3 with no
    ///      enabled transition — a sink outside the model. Here the state advances
    ///      first and a failed push is credited for later withdrawal. The stipend
    ///      bounds the callee so it cannot burn the caller's gas.
    function _settle(bytes32 swapId, Swap storage s, address to, uint8 rb, uint8 op) private {
        uint256 v = uint256(s.vE);
        hashlockActive[s.H] = false;  // terminal: release the hashlock for reuse
        (bool ok, ) = to.call{value: v, gas: 50_000}("");
        if (!ok) {
            owed[to] += v;
            emit PayoutDeferred(swapId, to, v);
        }
        _log(swapId, s, s.cause, rb, op);
    }

    /// @notice Withdraw escrow credited by a failed push payment.
    function withdraw() external nonReentrant {
        uint256 v = owed[msg.sender];
        if (v == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        (bool ok, ) = msg.sender.call{value: v}("");
        require(ok, "withdraw failed");
        emit Withdrawn(msg.sender, v);
    }

    function _log(bytes32 swapId, Swap storage s, Cause c, uint8 rb, uint8 op) private {
        emit Transition(swapId, s.e, s.b, c, rb, op);
    }

    // ================================================= views ==================

    /// @notice Commitment over the IMMUTABLE terms — this is what goes into the
    ///         Bitcoin OP_RETURN.
    /// @dev The previous commitment included the live automaton state, so an anchor
    ///      published at E1 stopped verifying as soon as the swap advanced and every
    ///      later audit returned false. The terms never change.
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
        return st == EState.E4_REDEEMED || st == EState.E5_REFUNDED || st == EState.ES_REJECTED;
    }

    /// @notice Same ten-tuple shape the previous version exposed, so existing harnesses
    ///         read the state unchanged. The secret slot is always zero: never persisted.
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

    /// @notice Recovery bookkeeping, for harnesses and the model checker.
    function getRecovery(bytes32 swapId)
        external
        view
        returns (EState reorgPrev, BState bPrev, uint64 TR, uint64 TRB, bool heldE, Cause cause)
    {
        Swap storage s = swaps[swapId];
        return (s.reorgPrev, s.bPrev, s.TR, s.TRB, s.heldE, s.cause);
    }
}
