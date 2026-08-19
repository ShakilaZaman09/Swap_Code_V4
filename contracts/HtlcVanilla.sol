// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title  HtlcVanilla — minimal hashed-timelock contract (COST BASELINE ONLY).
/// @notice The classic atomic-swap primitive on Ethereum: lock ETH under a hashlock
///         and a timelock; the recipient redeems with the secret, or the sender
///         refunds after the timeout. NO cross-chain state mirror, NO SPV, NO state
///         machine — this is the bare HTLC that SwapStateMachineV2 is measured
///         against. It is NOT deadlock-analyzed or race-hardened; it exists purely to
///         quantify what our protocol's synchronization + dependability layers add.
contract HtlcVanilla {
    struct Lock {
        address sender;     // refunded after timelock
        address recipient;  // redeems with the secret
        uint256 amount;     // wei
        bytes32 hashlock;   // H = sha256(secret)  (same hash family as Bitcoin OP_SHA256)
        uint256 timelock;   // unix time after which refund is allowed
        bool    spent;
    }
    mapping(bytes32 => Lock) public locks;

    event Locked(bytes32 indexed id, address recipient, bytes32 hashlock, uint256 timelock);
    event Redeemed(bytes32 indexed id, bytes32 secret);
    event Refunded(bytes32 indexed id);

    function lock(bytes32 id, address recipient, bytes32 hashlock, uint256 timelock) external payable {
        require(locks[id].sender == address(0), "exists");
        require(msg.value > 0, "no value");
        require(timelock > block.timestamp, "bad timelock");
        locks[id] = Lock(msg.sender, recipient, msg.value, hashlock, timelock, false);
        emit Locked(id, recipient, hashlock, timelock);
    }

    function redeem(bytes32 id, bytes32 secret) external {
        Lock storage l = locks[id];
        require(l.sender != address(0) && !l.spent, "bad state");
        require(sha256(abi.encodePacked(secret)) == l.hashlock, "bad secret");
        l.spent = true;
        (bool ok, ) = l.recipient.call{value: l.amount}("");
        require(ok, "pay failed");
        emit Redeemed(id, secret);
    }

    function refund(bytes32 id) external {
        Lock storage l = locks[id];
        require(l.sender != address(0) && !l.spent, "bad state");
        require(block.timestamp >= l.timelock, "before timelock");
        l.spent = true;
        (bool ok, ) = l.sender.call{value: l.amount}("");
        require(ok, "refund failed");
        emit Refunded(id);
    }
}
