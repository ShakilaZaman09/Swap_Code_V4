// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BTCMirror} from "./BTCMirror.sol";

/// @title  SwapStateMachineBase — happy-path + ATOMICITY only (ablation baseline).
/// @notice A minimal cross-chain swap state machine that keeps every ATOMICITY
///         guard but drops all DEADLOCK-handling and RACE-handling machinery. It
///         exists to quantify, against the full {SwapStateMachineV2}, the on-chain
///         cost of the dependability layer.
///
///         KEPT (happy path + atomicity):
///           * staggered timelock invariant  T_B < T_E  (grab-both window)
///           * BTC->ETH SPV verification (verifyTx) at both mirrors
///           * lock content-check (H, vB, T_B) binding the BTC lock to the terms
///           * preimage guard sha256(secret)==H at redeem
///           * grab-both refund guard  b != B2
///           * strict per-transition state ordering
///
///         DROPPED (dependability layer):
///           * DEADLOCK: the Cause taxonomy, the R1..R5 rollback labels, reorg
///             recovery (T_R, reorgPrev, flagReorg/reorgEscape), dispute
///             (openDispute/resolveDispute), setup-rejection (E_S, cancelAtE0,
///             proposalDeadline), the H-collision guard.
///           * RACE: the nonReentrant guards.
///           * bookkeeping: cause/secret/txid storage.
contract SwapStateMachineBase {
    enum EState { E0_PROPOSED, E1_ETH_LOCKED, E2_BTC_LOCK_MIRRORED, E3_BTC_REDEEM_MIRRORED, E4_REDEEMED, E5_REFUNDED }
    enum BState { B0_PROPOSED, B1_BTC_LOCKED, B2_BTC_REDEEMED, B3_BTC_REFUNDED }

    struct Swap {
        address alice;
        address bob;
        uint256 vE;
        uint256 vB;
        bytes32 H;
        uint256 TE;
        uint256 TB;
        EState  e;
        BState  b;
    }

    BTCMirror public immutable btcMirror;
    mapping(bytes32 => Swap) public swaps;

    event Transition(bytes32 indexed swapId, EState e, BState b);
    event SecretRevealed(bytes32 indexed swapId, bytes32 secret);
    event EthStateChanged(bytes32 indexed swapId, EState e, bytes32 stateHash);

    constructor(address btcMirror_) {
        require(btcMirror_ != address(0), "bad mirror");
        btcMirror = BTCMirror(btcMirror_);
    }

    function propose(bytes32 swapId, address alice, address bob, uint256 vE, uint256 vB, bytes32 H, uint256 TE, uint256 TB) external {
        Swap storage s = swaps[swapId];
        require(s.e == EState.E0_PROPOSED && s.H == 0, "exists");
        require(TB < TE, "TB>=TE");   // staggered timelock invariant (atomicity)
        s.alice = alice; s.bob = bob; s.vE = vE; s.vB = vB; s.H = H; s.TE = TE; s.TB = TB;
        emit Transition(swapId, s.e, s.b);
        emit EthStateChanged(swapId, s.e, stateHash(swapId));
    }

    function lockEth(bytes32 swapId) external payable {
        Swap storage s = swaps[swapId];
        require(s.e == EState.E0_PROPOSED, "not E0");
        require(msg.sender == s.alice, "not alice");
        require(msg.value == s.vE, "bad value");
        s.e = EState.E1_ETH_LOCKED;
        emit Transition(swapId, s.e, s.b);
        emit EthStateChanged(swapId, s.e, stateHash(swapId));
    }

    function mirrorBtcLock(bytes32 swapId, bytes32 obsH, uint256 obsVB, uint256 obsTB, bytes32 blockHashLE, bytes32 btcTxidLE, bytes32[] calldata proof, uint256 index) external {
        Swap storage s = swaps[swapId];
        require(s.e == EState.E1_ETH_LOCKED, "not E1");
        require(btcTxidLE != bytes32(0), "bad txid");
        require(btcMirror.verifyTx(blockHashLE, btcTxidLE, proof, index), "SPV invalid");
        require(obsH == s.H && obsVB == s.vB && obsTB == s.TB, "lock mismatch");
        s.e = EState.E2_BTC_LOCK_MIRRORED;
        s.b = BState.B1_BTC_LOCKED;
        emit Transition(swapId, s.e, s.b);
        emit EthStateChanged(swapId, s.e, stateHash(swapId));
    }

    function mirrorBtcRedeem(bytes32 swapId, bytes32 secret, bytes32 blockHashLE, bytes32 btcTxidLE, bytes32[] calldata proof, uint256 index) external {
        Swap storage s = swaps[swapId];
        require(s.e == EState.E2_BTC_LOCK_MIRRORED, "not E2");
        require(sha256(abi.encodePacked(secret)) == s.H, "bad secret");
        require(btcTxidLE != bytes32(0), "bad txid");
        require(btcMirror.verifyTx(blockHashLE, btcTxidLE, proof, index), "SPV invalid");
        s.e = EState.E3_BTC_REDEEM_MIRRORED;
        s.b = BState.B2_BTC_REDEEMED;
        emit SecretRevealed(swapId, secret);
        emit Transition(swapId, s.e, s.b);
        emit EthStateChanged(swapId, s.e, stateHash(swapId));
    }

    function finalizeRedeem(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        require(s.e == EState.E3_BTC_REDEEM_MIRRORED, "not E3");
        s.e = EState.E4_REDEEMED;
        (bool ok, ) = s.bob.call{value: s.vE}("");
        require(ok, "pay failed");
        emit Transition(swapId, s.e, s.b);
        emit EthStateChanged(swapId, s.e, stateHash(swapId));
    }

    function refund(bytes32 swapId) external {
        Swap storage s = swaps[swapId];
        require(s.e == EState.E1_ETH_LOCKED || s.e == EState.E2_BTC_LOCK_MIRRORED, "not refundable");
        require(block.timestamp >= s.TE, "before TE");
        require(s.b != BState.B2_BTC_REDEEMED, "btc redeemed");   // grab-both guard (atomicity)
        s.e = EState.E5_REFUNDED;
        (bool ok, ) = s.alice.call{value: s.vE}("");
        require(ok, "refund failed");
        emit Transition(swapId, s.e, s.b);
        emit EthStateChanged(swapId, s.e, stateHash(swapId));
    }

    function stateHash(bytes32 swapId) public view returns (bytes32) {
        Swap storage s = swaps[swapId];
        return sha256(abi.encodePacked(swapId, uint8(s.e), uint8(s.b), s.alice, s.bob, s.vE, s.vB, s.H, s.TE, s.TB));
    }

    /// @dev Same 10-tuple shape as SwapStateMachineV2.getSwap (secret slot is 0).
    function getSwap(bytes32 swapId)
        external view
        returns (address alice, address bob, uint256 vE, uint256 vB, bytes32 H, uint256 TE, uint256 TB, EState e, BState b, bytes32 secret)
    {
        Swap storage s = swaps[swapId];
        return (s.alice, s.bob, s.vE, s.vB, s.H, s.TE, s.TB, s.e, s.b, bytes32(0));
    }
}
