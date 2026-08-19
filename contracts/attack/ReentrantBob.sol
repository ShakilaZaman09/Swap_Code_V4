// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ReentrantBob — adversarial payout recipient used ONLY in atomicity
///        stress tests. When it receives the ETH payout it tries to reenter the
///        swap to be paid a second time; the swap's guards must block it, leaving
///        exactly one payout (atomicity: no double-spend).
interface ISwapReentry {
    function finalizeRedeem(bytes32 swapId) external;
    function refund(bytes32 swapId) external;
}

contract ReentrantBob {
    ISwapReentry public immutable swap;
    bytes32 public id;
    bytes32 public secret;
    bool public reentered;         // did receive() attempt a reentrant call?
    bool public reentryReverted;   // did that reentrant call revert (guard held)?
    uint256 public payments;       // how many times we were paid

    constructor(address s) { swap = ISwapReentry(s); }

    function arm(bytes32 _id, bytes32 _secret) external { id = _id; secret = _secret; }

    receive() external payable {
        payments += 1;
        if (!reentered) {
            reentered = true;
            // attempt to be paid AGAIN in the same call stack
            try swap.finalizeRedeem(id) {
                // reentrant success would be an atomicity break (double-pay)
            } catch {
                reentryReverted = true;
                // also try a reentrant refund to be thorough (must also revert)
                try swap.refund(id) {} catch {}
            }
        }
    }
}
