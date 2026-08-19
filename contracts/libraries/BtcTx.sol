// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title  BtcTx — minimal Bitcoin transaction / HTLC-script parser
/// @notice Lets Ethereum check WHAT a Bitcoin transaction does, not merely that some
///         txid was included in a block.
///
/// @dev    WHY THIS EXISTS
///         An SPV Merkle proof binds a *txid* to a block and says nothing about the
///         transaction's contents. A mirror that proves inclusion and then trusts
///         caller-supplied values for the hashlock and amount is not content-checked:
///         any confirmed transaction can be presented as the lock. This library closes
///         that gap by making the caller supply the transaction bytes, so that
///
///             hash256(rawTx) == the txid that was SPV-proven
///
///         is what binds the bytes to the proof. Every field is then read out of those
///         bytes, so no property of the lock is taken on the caller's word.
///
///         `rawTx` must be the STRIPPED (non-witness) serialization, which is exactly
///         the txid preimage:
///             version(4) | vinCount | vin* | voutCount | vout* | locktime(4)
///         A witness serialization begins its input count with the 0x00 marker and in
///         any case cannot hash to the txid, so it cannot be substituted.
library BtcTx {
    /// @dev Bitcoin's double-SHA256. For a stripped tx this is the txid in internal
    ///      (little-endian) order — the order {BTCMirror.verifyTx} expects.
    function hash256(bytes calldata b) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(b)));
    }

    function _u16(bytes calldata b, uint256 o) private pure returns (uint16 r) {
        r = uint16(uint8(b[o])) | (uint16(uint8(b[o + 1])) << 8);
    }

    function _u32(bytes calldata b, uint256 o) private pure returns (uint32 r) {
        r = uint32(uint8(b[o]))
            | (uint32(uint8(b[o + 1])) << 8)
            | (uint32(uint8(b[o + 2])) << 16)
            | (uint32(uint8(b[o + 3])) << 24);
    }

    function _u64(bytes calldata b, uint256 o) private pure returns (uint64 r) {
        for (uint256 i = 0; i < 8; i++) r |= uint64(uint8(b[o + i])) << uint64(8 * i);
    }

    /// @notice Read a CompactSize integer at `o`; returns it and the offset past it.
    function varInt(bytes calldata b, uint256 o) internal pure returns (uint64 v, uint256 next) {
        uint8 p = uint8(b[o]);
        if (p < 0xfd) return (uint64(p), o + 1);
        if (p == 0xfd) return (uint64(_u16(b, o + 1)), o + 3);
        if (p == 0xfe) return (uint64(_u32(b, o + 1)), o + 5);
        return (_u64(b, o + 1), o + 9);
    }

    /// @notice Value (sats) and scriptPubKey of output `idx` of a stripped transaction.
    function outputAt(bytes calldata rawTx, uint256 idx)
        internal
        pure
        returns (uint64 value, bytes calldata scriptPubKey)
    {
        uint256 o = 4; // skip nVersion
        (uint64 nIn, uint256 p) = varInt(rawTx, o);
        // A stripped tx always has >= 1 input. Zero here is the segwit marker byte,
        // i.e. a witness serialization, which could not have hashed to the txid.
        require(nIn > 0, "BtcTx: not stripped");
        o = p;
        for (uint64 i = 0; i < nIn; i++) {
            o += 36; // prevout hash (32) + prevout index (4)
            (uint64 sl, uint256 q) = varInt(rawTx, o);
            o = q + sl; // scriptSig
            o += 4; // nSequence
        }
        (uint64 nOut, uint256 r) = varInt(rawTx, o);
        require(idx < nOut, "BtcTx: bad vout");
        o = r;
        for (uint64 j = 0; j < nOut; j++) {
            uint64 val = _u64(rawTx, o);
            o += 8;
            (uint64 pl, uint256 t) = varInt(rawTx, o);
            o = t;
            if (uint256(j) == idx) {
                require(o + pl <= rawTx.length, "BtcTx: truncated");
                return (val, rawTx[o:o + pl]);
            }
            o += pl;
        }
        revert("BtcTx: vout not found");
    }

    /// @notice True iff `rawTx` spends the outpoint (`prevTxidLE`, `prevVout`).
    ///
    /// @dev  V4 ADDITION. An SPV proof binds a txid to a block; {outputAt} binds what a
    ///       transaction PAYS. Neither says which coins a transaction SPENDS, so without
    ///       this check any confirmed transaction can be presented as "the redeem" or
    ///       "the refund" of this HTLC. Scanning the input list for the funding outpoint
    ///       is what binds the redeem/refund mirrors to *our* P2WSH output, and is what
    ///       makes the mirrored states B2 and B3 evidence-based rather than asserted.
    ///
    /// @param rawTx      stripped (non-witness) serialization — the txid preimage
    /// @param prevTxidLE funding txid in internal (little-endian) order
    /// @param prevVout   index of the funded output within the funding transaction
    function spendsOutpoint(bytes calldata rawTx, bytes32 prevTxidLE, uint32 prevVout)
        internal
        pure
        returns (bool)
    {
        uint256 o = 4; // skip nVersion
        (uint64 nIn, uint256 p) = varInt(rawTx, o);
        require(nIn > 0, "BtcTx: not stripped");
        o = p;
        for (uint64 i = 0; i < nIn; i++) {
            bytes32 h;
            uint256 off = o;
            assembly ("memory-safe") { h := calldataload(add(rawTx.offset, off)) }
            uint32 v = _u32(rawTx, o + 32);
            if (h == prevTxidLE && v == prevVout) return true;
            o += 36; // prevout hash (32) + prevout index (4)
            (uint64 sl, uint256 q) = varInt(rawTx, o);
            o = q + sl; // scriptSig
            o += 4;     // nSequence
        }
        return false;
    }

    /// @notice nLockTime (last 4 bytes) of a stripped transaction.
    /// @dev The CLTV refund leaf is only spendable by a transaction whose nLockTime is
    ///      at least the CLTV height, so this is the field a refund mirror must check.
    function lockTime(bytes calldata rawTx) internal pure returns (uint32) {
        require(rawTx.length >= 4, "BtcTx: too short");
        return _u32(rawTx, rawTx.length - 4);
    }

    /// @notice True iff `scriptPubKey` is the P2WSH output committing to `witnessScript`,
    ///         i.e. exactly  OP_0 PUSH32 sha256(witnessScript).
    function isP2WSH(bytes calldata scriptPubKey, bytes calldata witnessScript)
        internal
        pure
        returns (bool)
    {
        if (scriptPubKey.length != 34) return false;
        if (uint8(scriptPubKey[0]) != 0x00 || uint8(scriptPubKey[1]) != 0x20) return false;
        // V4 optimisation: one 32-byte calldata load instead of 32 bounds-checked byte
        // reads. Identical semantics — the whole committed hash is compared at once.
        bytes32 got;
        assembly ("memory-safe") { got := calldataload(add(scriptPubKey.offset, 2)) }
        return got == sha256(witnessScript);
    }

    /// @notice Verify the exact HTLC template and extract its hashlock and CLTV height.
    ///
    ///   OP_IF
    ///       OP_SHA256 <32:H> OP_EQUALVERIFY OP_DUP OP_HASH160 <20:redeemerPKH>
    ///   OP_ELSE
    ///       <n:locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP OP_DUP OP_HASH160 <20:refunderPKH>
    ///   OP_ENDIF
    ///   OP_EQUALVERIFY OP_CHECKSIG
    ///
    /// Parsing the template — rather than scanning for 32 bytes — is what makes the
    /// hashlock's position in the spending condition meaningful: H must sit behind
    /// OP_SHA256 on the redeem branch, and the CLTV height on the refund branch.
    function parseHtlc(bytes calldata s)
        internal
        pure
        returns (bytes32 hashlock, uint64 cltvHeight)
    {
        require(s.length >= 62, "htlc: too short");

        // V4 optimisation: the template's fixed bytes are compared as whole words and
        // the hashlock is taken in one load, instead of ~20 bounds-checked byte reads
        // and a 32-iteration shift loop. The bytes checked are exactly the same ones.
        //   [0..2]   OP_IF OP_SHA256 PUSH32
        //   [3..34]  H
        //   [35..38] OP_EQUALVERIFY OP_DUP OP_HASH160 PUSH20
        //   [59]     OP_ELSE
        bytes32 w0;
        assembly ("memory-safe") { w0 := calldataload(s.offset) }
        require(bytes3(w0) == bytes3(hex"63a820"), "htlc: prefix");
        assembly ("memory-safe") { hashlock := calldataload(add(s.offset, 3)) }
        bytes32 w35;
        assembly ("memory-safe") { w35 := calldataload(add(s.offset, 35)) }
        require(bytes4(w35) == bytes4(hex"8876a914"), "htlc: redeem leaf");
        require(uint8(s[59]) == 0x67, "htlc: OP_ELSE");

        uint8 n = uint8(s[60]); // minimal CScriptNum push of the CLTV height
        require(n >= 1 && n <= 5, "htlc: locktime push");
        require(s.length == 89 + uint256(n), "htlc: bad length");
        uint64 lt;
        for (uint8 i = 0; i < n; i++) lt |= uint64(uint8(s[61 + uint256(i)])) << uint64(8 * i);
        cltvHeight = lt;
        uint256 k = 61 + uint256(n);
        require(uint8(s[k]) == 0xb1, "htlc: OP_CLTV");
        require(uint8(s[k + 1]) == 0x75, "htlc: OP_DROP");
        require(uint8(s[k + 2]) == 0x76, "htlc: OP_DUP2");
        require(uint8(s[k + 3]) == 0xa9, "htlc: OP_HASH1602");
        require(uint8(s[k + 4]) == 0x14, "htlc: PUSH202");
        require(uint8(s[k + 25]) == 0x68, "htlc: OP_ENDIF");
        require(uint8(s[k + 26]) == 0x88, "htlc: EQUALVERIFY2");
        require(uint8(s[k + 27]) == 0xac, "htlc: OP_CHECKSIG");
    }
}
