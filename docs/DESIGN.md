# SwapStateMachineV2 — Design

A mirror-synchronized, deadlock-free, race-free cross-chain atomic swap between
**Ethereum** (Alice, initiator) and **Bitcoin** (Bob, responder), coupled by one
hashlock `H = sha256(s)` with the invariant **`T_B < T_E`** enforced at setup.

## 1. Asymmetric state mirroring (the contribution)

Bitcoin cannot verify Ethereum and Ethereum cannot execute on Bitcoin, so
synchronization is **asymmetric**:

| Direction | Mechanism | Guarantee | Where |
|---|---|---|---|
| **BTC → ETH** | SPV Merkle proof against a header in `BTCMirror`; the lock is also **content-checked** (`H, vB, T_B`) | **Enforced** — the mirrored BTC automaton `s.b` is authoritative on-chain | `mirrorBtcLock`, `mirrorBtcRedeem` |
| **ETH → BTC** | `EthLockVerifier.stateHash` queried at the source, folded into a Bitcoin `OP_RETURN` | **Commitment** — auditable, not enforced (Bitcoin is scriptless) | `EthLockVerifier`, `htlc.fundHtlcWithOpReturn` |

**What mirroring buys over a base HTLC**
- **Safety.** Once the BTC redeem is mirrored (`s.b == B2`), *anyone* can block Alice's
  refund — even past `T_E`. A base HTLC has no cross-chain refund guard, so a slow Bob
  can be griefed into a grab-both; here he cannot.
- **Liveness.** Bob refuses to fund BTC until Alice's ETH lock is verified at its
  Ethereum source, so he never locks against a phantom lock.

## 2. State inventory

### Ethereum automaton `M_E`
| Symbol | Name | Type | Meaning |
|---|---|---|---|
| **E0** | `PROPOSED` | initial | terms registered |
| **E1** | `ETH_LOCKED` | intermediate | Alice escrowed `vE` |
| **E2** | `BTC_LOCK_MIRRORED` | intermediate | BTC lock SPV + content verified |
| **E3** | `BTC_REDEEM_MIRRORED` | intermediate | BTC redeem SPV-verified; secret synced |
| **E4** | `REDEEMED` | **terminal ✓** | ETH paid to Bob |
| **E5** | `REFUNDED` | **terminal ↩** | ETH returned to Alice |
| **ER** | `REORG_HOLD` | transient | bounded hold during an ETH reorg (R3) |
| **ED** | `DISPUTED` | transient | evidence-based verdict pending (R4) |
| **ES** | `REJECTED` | **terminal ✗** | setup rejected (R5) |

### Bitcoin automaton `M_B` (emulated; mirrored on-chain as `s.b`)
| Symbol | Name | Type | Evidenced by |
|---|---|---|---|
| **B0** | `PROPOSED` | initial | HTLC address derived |
| **B1** | `BTC_LOCKED` | intermediate | HTLC funded + ETH-lock OP_RETURN |
| **B2** | `BTC_REDEEMED` | **terminal ✓** | redeem-leaf (`OP_IF`) spent → secret revealed |
| **B3** | `BTC_REFUNDED` | **terminal ↩** | refund-leaf (`OP_ELSE`, CLTV) spent |
| **BR** | `REORG_HOLD` | transient | bounded hold during a BTC reorg |
| **BS** | `REJECTED` | **terminal ✗** | setup rejected |

**Terminal set** `T_f = {E4, E5, ES} ∪ {B2, B3, BS}`.

## 3. Rollback primitives

| R | Name | Edge | Resolves |
|---|---|---|---|
| **R1** | timelock refund | `E1\|E2 --(t≥T_E, b≠B2)--> E5` | abandon / stall / verify-fail leaving ETH locked |
| **R2** | complete-via-secret | `E3 --> E4` | Bob's claim stalled after the secret is synced |
| **R3** | reorg hold + escape | `E1\|E2\|E3 -> ER -> {resume \| E5}` | chain reorg of the live action |
| **R4** | dispute → verdict | `E2 -> ED -> {E4 if secret \| E5}` | contested boundary; deterministic verdict |
| **R5** | setup rejection | `E0 -> ES`, `B0 -> BS` | malformed setup / `T_B ≥ T_E` / H-collision |

## 4. Deadlock conditions per state (and the primitive that resolves each)

Every non-terminal state has a bounded escape to `T_f`, so the product automaton is
deadlock-free. `k` = rollback steps.

### Ethereum side `M_E`
| id | state | cause | resolves via | → terminal | k |
|---|---|---|---|---|---|
| D-E0.1 | E0 | malformed setup | R5 | ES | 0 |
| D-E0.2 | E0 | `T_B ≥ T_E` | R5 | ES | 0 |
| D-E0.3 | E0 | hashlock collision | R5 | ES | 0 |
| D-E0.4 | E0 | Alice never funds (abandon) | R5 `cancelAtE0` | ES | 1 |
| D-E1.1 | E1 | counterparty never locks BTC | R1 refund | E5 | 1 |
| D-E1.2 | E1 | reorg of the ETH lock | R3 → R1 | E5 | 1 |
| D-E1.3 | E1 | Alice aborts after lock | R1 refund | E5 | 1 |
| D-E2.1 | E2 | Bob stalls (no redeem) | R1 refund | E5 | 1 |
| D-E2.2 | E2 | wrong preimage at mirror | reverts; R1 refund | E5 | 1 |
| D-E2.3 | E2 | reorg of the lock mirror | R3 → {resume \| R1} | E5 | 1–2 |
| D-E2.4 | E2 | contested boundary race | R4 dispute → verdict | E4/E5 | 1 |
| D-E3.1 | E3 | Bob never finalizes | R2 `finalizeRedeem` (permissionless) | E4 | 1 |
| D-E3.2 | E3 | reorg after redeem mirror | R3 → resume → R2 | E4 | 2 |
| D-ER.1 | ER | reorg never clears | R3 escape (t≥T_R) | E5 | 1 |
| D-ED.1 | ED | dispute unresolved | R4 verdict (secret / t≥T_E) | E4/E5 | 1 |

### Bitcoin side `M_B`
| id | state | cause | resolves via | → terminal | k |
|---|---|---|---|---|---|
| D-B0.1 | B0 | Bob never funds | idle; ETH side R1 | (E5) | 0 |
| D-B0.2 | B0 | bad HTLC script / mismatch | R5 reject | BS | 0 |
| D-B1.1 | B1 | Alice never redeems | native CLTV refund (t≥T_B) | B3 | 1 |
| D-B1.2 | B1 | eviction / RBF of redeem | rebroadcast; else CLTV refund | B3 | 1 |
| D-B1.3 | B1 | reorg of the BTC lock | R3 hold → resume | B1 | 1–2 |
| D-B2.1 | B2 | redeem revealed but ETH claim stalls | mirror → R2 (E3→E4) | B2 | 1 |
| D-B2.2 | B2 | reorg removes the redeem-leaf spend | R3 hold → resume/re-redeem | B2 | 1–2 |
| D-BR.1 | BR | BTC reorg never clears | CLTV refund | B3 | 1 |

## 5. Race conditions (created, and why the protocol stays safe)

| ρ | conflict | where | deciding mechanism | safe? |
|---|---|---|---|---|
| ρ1 | `refund` vs `redeemWithSecret`/`finalizeRedeem` on one swap | ETH | EVM serial execution + per-state guard (`require e==…`) — CAS on `s.e` | ✓ one commits |
| ρ2 | redeem-leaf vs CLTV refund-leaf of the same UTXO | BTC | Bitcoin consensus single-spend | ✓ one confirms |
| ρ3 | late redeem vs opening refund in `[T_B, T_E]` | either | timelock margin `T_B<T_E` + R4 deterministic verdict | ✓ |
| ρ4 | **grab-both**: `refund` races a mirrored/known redeem | BTC→ETH | refund requires `b != B2`; direct `redeemWithSecret` closes the window in 1 tx | ✓ no grab-both |
| ρ5 | reorg reorders/removes an acted-upon step | either | bounded reorg hold R3 (`ER/BR`) + `T_R` escape | ✓ |
| ρ6 | mempool observer front-runs the revealed secret | either | payout fixed to `alice`/`bob`, never `msg.sender` | ✓ |

**Race-freedom argument.** Every conflicting pair has a single arbiter: same-chain
contention is resolved by EVM serialization on the state guard (ρ1), the shared UTXO
by Bitcoin consensus (ρ2), the cross-chain grab-both by the `b != B2` refund guard plus
the 1-tx direct claim (ρ4), and reorgs by the bounded hold (ρ5). Outcomes are therefore
**confluent**: reordering changes execution order but never the final terminal.

## 6. Why this is efficient
- Bob's **critical claim path is 1 transaction** (`redeemWithSecret`) — no SPV/relay
  dependency, no multi-step mirror on the hot path.
- The SPV mirror is **off the hot path**: it runs when convenient and its only jobs are
  (a) content-verify the BTC lock and (b) synchronize "BTC redeemed" to arm the refund
  guard — both of which add safety, not latency.
- Rollback is `O(1)` per swap: each primitive is a bounded, constant-cost transition.
