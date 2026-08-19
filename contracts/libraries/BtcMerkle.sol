// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title BtcMerkle
/// @notice Bitcoin-style Merkle proof verification helpers.
/// @dev    Bitcoin hashes are double-SHA256. All 32-byte hashes here are in
///         Bitcoin *internal* (little-endian) byte order — i.e. the natural
///         order used inside block headers, which is the reverse of the
///         human-readable (big-endian) txid/blockhash you see in explorers.
library BtcMerkle {
    /// @notice Bitcoin double SHA-256.
    function hash256(bytes memory data) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(data)));
    }

    /// @notice Combine two 32-byte child hashes the way Bitcoin's Merkle tree does.
    function _parent(bytes32 left, bytes32 right) private pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(abi.encodePacked(left, right))));
    }

    /// @notice Verify that `txidLE` is included under `merkleRoot` using `proof`.
    /// @param txidLE     Transaction id in internal (little-endian) order.
    /// @param merkleRoot Block's Merkle root in internal order (as stored in the header).
    /// @param proof      Sibling hashes from leaf -> root, internal order.
    /// @param index      Position of the leaf in the tree (0-based).
    function verify(
        bytes32 txidLE,
        bytes32 merkleRoot,
        bytes32[] memory proof,
        uint256 index
    ) internal pure returns (bool) {
        // FIX (V4): bound the leaf index by the proof depth. Without this, every index
        // agreeing with the proof on its low `proof.length` bits verifies the same path,
        // so an accepted proof does not pin the transaction to a unique position.
        if (proof.length > 32) return false;
        if ((index >> proof.length) != 0) return false;

        bytes32 h = txidLE;
        for (uint256 i = 0; i < proof.length; i++) {
            if (index & 1 == 1) {
                // current node is a right child
                h = _parent(proof[i], h);
            } else {
                // current node is a left child
                h = _parent(h, proof[i]);
            }
            index >>= 1;
        }
        return h == merkleRoot;
    }

    /// @notice Extract the 32-byte Merkle root from an 80-byte Bitcoin block header.
    /// @dev Header layout: version(4) | prevBlock(32) | merkleRoot(32) | time(4) | bits(4) | nonce(4)
    ///      => merkleRoot starts at byte offset 36.
    function merkleRootFromHeader(bytes memory header) internal pure returns (bytes32 root) {
        require(header.length == 80, "BtcMerkle: header != 80 bytes");
        assembly {
            // header data begins at add(header, 32); root is at +36 within data
            root := mload(add(header, 68))
        }
    }
}
