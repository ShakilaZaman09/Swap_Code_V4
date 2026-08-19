// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ISwapV2 {
    function stateHash(bytes32 swapId) external view returns (bytes32);
    function getSwap(bytes32 swapId)
        external
        view
        returns (
            address alice,
            address bob,
            uint256 vE,
            uint256 vB,
            bytes32 H,
            uint256 TE,
            uint256 TB,
            uint8 e,
            uint8 b,
            bytes32 secret
        );
}

/// @title  EthLockVerifier
/// @notice The verification endpoint the Bitcoin-side party (Bob) queries BEFORE
///         he locks BTC. Bitcoin is scriptless and cannot verify foreign state, so
///         the ETH -> BTC direction is a *passive* commitment: Bob reads the ETH
///         lock here, embeds its 32-byte commitment in a Bitcoin OP_RETURN, and
///         funds the HTLC. This contract lets him (or any watchtower/auditor)
///         confirm, at the source of truth, that Alice's ETH is genuinely locked
///         and that a commitment decoded from an OP_RETURN matches the live state.
///
///         This is the ETH-lock-mirror endpoint used by the Bitcoin automaton's
///         B0 -> B1 transition. Enforcement of atomicity stays entirely on the
///         BTC -> ETH SPV path (see SwapStateMachineV2); this side is verification
///         and attestation only, and cannot weaken safety.
contract EthLockVerifier {
    ISwapV2 public immutable swap;

    /// State-enum mirror of SwapStateMachineV2 (kept in sync by index).
    uint8 private constant E1_ETH_LOCKED = 1;
    uint8 private constant E2_BTC_LOCK_MIRRORED = 2;
    uint8 private constant E3_BTC_REDEEM_MIRRORED = 3;

    event EthLockAttested(bytes32 indexed swapId, bytes32 commitment, uint256 blockTime);

    constructor(address swap_) {
        require(swap_ != address(0), "bad swap");
        swap = ISwapV2(swap_);
    }

    /// @notice Query used by the BTC user: is Alice's ETH actually escrowed right
    ///         now? True while the ETH is locked (E1) and still locked through the
    ///         BTC-lock/redeem mirrors (E2, E3); false once redeemed (E4) or
    ///         refunded (E5), or before the lock (E0).
    function isEthLocked(bytes32 swapId) public view returns (bool) {
        (, , , , , , , uint8 st, , ) = swap.getSwap(swapId);
        return st == E1_ETH_LOCKED || st == E2_BTC_LOCK_MIRRORED || st == E3_BTC_REDEEM_MIRRORED;
    }

    /// @notice The 32-byte commitment (canonical ETH stateHash) that Bob embeds in
    ///         the Bitcoin OP_RETURN as the ETH-lock mirror.
    function ethLockCommitment(bytes32 swapId) public view returns (bytes32) {
        return swap.stateHash(swapId);
    }

    /// @notice Verify a commitment decoded from an OP_RETURN against the live ETH
    ///         state. Returns true iff it matches the current source of truth.
    function verify(bytes32 swapId, bytes32 claimed) external view returns (bool) {
        return swap.stateHash(swapId) == claimed;
    }

    /// @notice Attest the ETH lock on-chain before Bob carries the commitment to
    ///         Bitcoin, emitting an event so watchtowers can index the timestamp.
    ///         Reverts unless the ETH is actually locked.
    function attest(bytes32 swapId) external returns (bytes32 commitment) {
        require(isEthLocked(swapId), "eth not locked");
        commitment = swap.stateHash(swapId);
        emit EthLockAttested(swapId, commitment, block.timestamp);
    }
}

/*
 * ============================================================================
 *  ETH-REDEEM COMMITMENT ANCHOR  (Bitcoin side, ETH -> BTC direction)
 * ============================================================================
 *
 *  WHY THIS EXISTS
 *  ---------------
 *  The lock mirror (ETH -> BTC) folds Alice's ETH-lock stateHash into the
 *  OP_RETURN of the *HTLC funding tx*. But the ETH *terminal* outcome
 *  (E4_REDEEMED — Bob paid) has no Bitcoin-side reflection: by the time ETH
 *  settles, the P2WSH HTLC output is already spent (B2), so there is NO
 *  remaining script path to carry another OP_RETURN. To timestamp the ETH
 *  redeem on Bitcoin we therefore post an INDEPENDENT, self-funded tx whose
 *  only job is to carry the commitment. It spends any UTXO the committer owns
 *  (NOT the HTLC UTXO) and does not touch the swap script at all.
 *
 *  Precondition (Ethereum, verifiable): SwapStateMachineV2 state == E4, so
 *  commitment := swap.stateHash(swapId) is frozen (E4 is terminal). Any auditor
 *  re-checks a decoded OP_RETURN via EthLockVerifier.verify(swapId, claimed);
 *  a forged anchor fails that check. (Extend the verifier with attestRedeem()
 *  guarded by st == E4 to emit an indexed EthRedeemAttested event.)
 *
 *  BITCOIN TRANSACTION LAYOUT  (1 P2WPKH in, 2 outs)
 *  -------------------------------------------------
 *    nVersion            : 4B
 *    marker+flag         : 2B   (segwit; witness-discounted)
 *    vin count           : 1B
 *    vin[0]                                              // committer's own UTXO
 *      prevout txid      : 32B
 *      prevout vout      : 4B
 *      scriptSig len     : 1B   (0x00 — empty; segwit)
 *      nSequence         : 4B
 *    vout count          : 1B
 *    vout[0]  value      : 8B   (0 sats)
 *             spk len    : 1B   (0x46 = 70)
 *             scriptPubKey: 6a 44 <68-byte payload>      // OP_RETURN | PUSH(68)
 *    vout[1]  value      : 8B   (change)
 *             spk len    : 1B   (0x16 = 22)
 *             scriptPubKey: 00 14 <20-byte keyhash>      // P2WPKH change
 *    nLockTime           : 4B
 *    witness[0]          : 01 <72B sig> <33B pubkey>     // ~108B, discounted
 *
 *  OP_RETURN payload (68 bytes, <= 80B relay limit):
 *    "XSW4"              : 4B   marker: this-swap, terminal E4
 *    swapId              : 32B
 *    commitment          : 32B  = swap.stateHash(swapId) at E4
 *    (drop the 4B marker -> 64B payload -> ~185 vB)
 *
 *  SIZE / FEE
 *  ----------
 *    base size   = 161 B
 *    total size  = 161 + 2 + 108 = 271 B
 *    weight      = 161*3 + 271   = 754 WU
 *    vsize       = ceil(754/4)   = 189 vB
 *    fee @  5 sat/vB ~=   945 sat ;  @ 20 sat/vB ~= 3,780 sat  (per swap)
 *    P2TR input variant ~= 150 vB ; legacy P2PKH input ~= 230 vB
 *
 *  BATCHING (amortize N swaps -> 1 tx): commit a Merkle root of many E4
 *  commitments in a single 32-byte OP_RETURN; auditors verify membership off
 *  chain against per-swap stateHashes. Cost drops from O(N) to O(1) BTC txs.
 *
 *  WHAT IT CONTRIBUTES
 *  -------------------
 *    1. Mirror symmetry: BTC->ETH mirrors lock/redeem/refund under SPV; this
 *       gives the ETH terminal a Bitcoin-side reflection, completing a
 *       bidirectional audit trail even though the HTLC UTXO is spent.
 *    2. PoW timestamp: Bitcoin work orders "ETH reached E4 by block height X"
 *       — censorship-resistant, independently checkable dispute forensics.
 *    3. Non-repudiable receipt: Bob gets a Bitcoin-anchored proof of ETH
 *       settlement, cross-checkable against live ETH via verify().
 *
 *  WHAT IT DOES NOT DO (scope honesty)
 *  -----------------------------------
 *    No enforcement. Bitcoin cannot validate Ethereum; anyone can post bytes.
 *    Meaning comes ONLY from verify() against the ETH source of truth. This is
 *    attestation/timestamping, consistent with "enforcement stays on the
 *    BTC->ETH SPV path" — it cannot strengthen or weaken swap safety.
 * ============================================================================
 */
