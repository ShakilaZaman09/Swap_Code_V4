// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ISwapWithdraw {
    function withdraw() external;
}

/// @title RejectingPayee — a payee that refuses the push payment.
/// @notice Used to show that settlement cannot be blocked by the recipient. In v2 the
///         push was wrapped in `require(ok)`, so such a payee left the swap in E3 with
///         no enabled transition — a deadlock sink outside the published model. V4
///         credits the amount instead, advances to the terminal, and lets the payee pull
///         it later.
contract RejectingPayee {
    bool public accept;

    /// Reject plain transfers while `accept` is false.
    receive() external payable {
        require(accept, "RejectingPayee: no");
    }

    /// Pull a deferred payout; accepts ETH for the duration of this call only.
    function pull(address swap) external {
        accept = true;
        ISwapWithdraw(swap).withdraw();
        accept = false;
    }
}
