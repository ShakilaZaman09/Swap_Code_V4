// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BtcMerkle} from "./libraries/BtcMerkle.sol";

/// @title BTCMirror
/// @notice Minimal Bitcoin SPV relay used to *mirror Bitcoin state into Ethereum*.
///         A relayer submits Bitcoin block headers; anyone can then prove that a
///         Bitcoin transaction was included in a known block via a Merkle proof.
///
/// @dev    SCOPE. Header validation (proof of work, difficulty retargeting,
///         longest-chain selection) is deliberately NOT reimplemented here: the relay
///         is a dependency of this work, not a contribution, and assumption (A3) of
///         the paper already places an honest relayer in the trusted computing base.
///         See BTC-Relay / zkRelay for production-grade validation. The Merkle-proof
///         verification is fully implemented and identical to mainnet behaviour.
///
/// @dev    V4 CHANGES — two, both required by the state machine, neither adding a new
///         trust assumption:
///
///         1. CANONICITY. `canonicalAt[height]` records which block the relayer
///            currently considers canonical at each height, and `isCanonical` reports
///            whether a previously-recorded block still holds that position. This is
///            the only way a Bitcoin reorganisation can be OBSERVED on Ethereum, and
///            it is what makes the Bitcoin recovery hold B_R reachable and
///            evidence-gated instead of a state no code path can write. It is a
///            statement about the relayer's view — the same trust as (A3) — not a
///            new assumption.
///
///         2. CONFIRMATION DEPTH. `verifyTx` admits a transaction only from a block
///            that is canonical and buried under at least `minConf` blocks, so a fact
///            cannot be mirrored out of a block that is one reorganisation deep. This
///            is the k of (A2), previously unenforced.
///
///         Header storage is packed into two slots (from three separate mappings), so
///         the added canonical index costs no extra gas per header.
contract BTCMirror {
    struct BlockData {
        bytes32 merkleRoot; // internal (little-endian) order
        uint32  height;
        bool    known;
    }

    mapping(bytes32 => BlockData) public blocks;   // blockHashLE => header data
    mapping(uint32 => bytes32) public canonicalAt; // height => canonical blockHashLE

    uint32 public bestHeight;
    /// @notice Confirmations required before a transaction may be mirrored.
    uint32 public immutable minConf;

    event HeaderSubmitted(bytes32 indexed blockHashLE, bytes32 merkleRoot, uint32 height);
    event Reorg(bytes32 indexed newBlock, bytes32 indexed displaced, uint32 height);

    constructor(uint32 minConf_) {
        require(minConf_ >= 1, "BTCMirror: minConf");
        minConf = minConf_;
    }

    /// @notice Submit an 80-byte Bitcoin block header at a declared height.
    /// @dev The submitted block becomes canonical at its height; any block previously
    ///      canonical there is displaced, which is precisely the reorg signal that
    ///      `isCanonical` exposes to the swap.
    function submitHeader(bytes calldata header, uint32 height)
        external
        returns (bytes32 blockHashLE)
    {
        require(header.length == 80, "BTCMirror: bad header length");
        bytes memory h = header;
        bytes32 root = BtcMerkle.merkleRootFromHeader(h);
        blockHashLE = BtcMerkle.hash256(h);

        blocks[blockHashLE] = BlockData({merkleRoot: root, height: height, known: true});

        bytes32 displaced = canonicalAt[height];
        if (displaced != bytes32(0) && displaced != blockHashLE) {
            emit Reorg(blockHashLE, displaced, height);
        }
        canonicalAt[height] = blockHashLE;
        if (height > bestHeight) bestHeight = height;

        emit HeaderSubmitted(blockHashLE, root, height);
    }

    /// @notice Is this block known to the relay at all?
    function known(bytes32 blockHashLE) external view returns (bool) {
        return blocks[blockHashLE].known;
    }

    function merkleRootOf(bytes32 blockHashLE) external view returns (bytes32) {
        return blocks[blockHashLE].merkleRoot;
    }

    function heightOf(bytes32 blockHashLE) external view returns (uint32) {
        return blocks[blockHashLE].height;
    }

    /// @notice Does this block still occupy its height on the relayed chain?
    /// @dev False once a reorganisation displaced it. This is the on-chain,
    ///      permissionlessly checkable evidence the Bitcoin recovery hold consumes.
    function isCanonical(bytes32 blockHashLE) public view returns (bool) {
        BlockData storage b = blocks[blockHashLE];
        if (!b.known) return false;
        return canonicalAt[b.height] == blockHashLE;
    }

    /// @notice Confirmations of a canonical block; 0 if unknown or displaced.
    function confirmations(bytes32 blockHashLE) public view returns (uint32) {
        if (!isCanonical(blockHashLE)) return 0;
        uint32 hh = blocks[blockHashLE].height;
        return bestHeight < hh ? 0 : bestHeight - hh + 1;
    }

    /// @notice Verify that a Bitcoin tx is committed in a canonical, buried block.
    /// @param blockHashLE Internal-order block hash (as returned by submitHeader).
    /// @param txidLE      Transaction id in internal (little-endian) order.
    /// @param proof       Merkle sibling hashes (leaf -> root), internal order.
    /// @param index       Leaf index of the tx within the block.
    function verifyTx(
        bytes32 blockHashLE,
        bytes32 txidLE,
        bytes32[] calldata proof,
        uint256 index
    ) external view returns (bool) {
        BlockData storage b = blocks[blockHashLE];
        require(b.known, "BTCMirror: unknown block");
        require(canonicalAt[b.height] == blockHashLE, "BTCMirror: not canonical");
        require(confirmations(blockHashLE) >= minConf, "BTCMirror: too few confirmations");
        return BtcMerkle.verify(txidLE, b.merkleRoot, proof, index);
    }
}
