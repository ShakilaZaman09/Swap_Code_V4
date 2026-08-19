# Deadlock conditions — SwapStateMachineV2 (V4)

Generated from the model in `reachability_v4.py`. **32** non-final reachable states: 19 where the Ethereum axis is waiting, 13 where the mirrored Bitcoin axis is contested. Every one settles the escrow, in at most **2** on-chain steps.

| id | side | state | cause | trigger | recovery | steps | escrow outcome |
|---|---|---|---|---|---|---|---|
| D-E0.1 | ETH | `E0/B0` | ab | initiator never escrows | R5 | 1 | E4|E5|ES |
| D-E1.1 | ETH | `E1/B0` | ab | responder never funds the HTLC, or its lock is never mirrored | R1|R3e | 1 | E4|E5 |
| D-E1.2 | ETH | `E1/B0*` | ab | responder never funds the HTLC, or its lock is never mirrored | R1 | 1 | E4|E5 |
| D-E2.1 | ETH | `E2/B1` | st | initiator never spends the redeem leaf, or the redeem is never mirrored | R1|R3b|R3e|R4 | 2 | E4|E5 |
| D-E2.2 | ETH | `E2/B1*` | st | initiator never spends the redeem leaf, or the redeem is never mirrored | R1|R3b|R4 | 2 | E4|E5 |
| D-E2.3 | ETH | `E2/B3` | st | initiator never spends the redeem leaf, or the redeem is never mirrored | R1|R3b|R3e|R4 | 1 | E4|E5 |
| D-E2.4 | ETH | `E2/B3*` | st | initiator never spends the redeem leaf, or the redeem is never mirrored | R1|R3b|R4 | 1 | E4|E5 |
| D-BR.1 | BTC | `E2/BR[B1]` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b|R3e|R4 | 2 | E4|E5 |
| D-BR.2 | BTC | `E2/BR[B1]*` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b|R4 | 2 | E4|E5 |
| D-BR.3 | BTC | `E2/BR[B3]` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b|R3e|R4 | 2 | E4|E5 |
| D-BR.4 | BTC | `E2/BR[B3]*` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b|R4 | 2 | E4|E5 |
| D-E3.1 | ETH | `E3/B2` | st | nobody calls the permissionless settlement | R2|R3b|R3e | 1 | E4|E5 |
| D-E3.2 | ETH | `E3/B2*` | st | nobody calls the permissionless settlement | R2|R3b | 1 | E4|E5 |
| D-BR.5 | BTC | `E3/BR[B2]` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b|R3e | 2 | E4|E5 |
| D-BR.6 | BTC | `E3/BR[B2]*` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b | 2 | E4|E5 |
| D-ED.1 | ETH | `ED/B0` | rc | dispute open, verdict not yet delivered | - | 1 | E5 |
| D-ED.2 | ETH | `ED/B0*` | rc | dispute open, verdict not yet delivered | - | 1 | E5 |
| D-ED.3 | ETH | `ED/B1` | rc | dispute open, verdict not yet delivered | R1|R3b | 2 | E5 |
| D-ED.4 | ETH | `ED/B1*` | rc | dispute open, verdict not yet delivered | R1|R3b | 2 | E5 |
| D-ED.5 | ETH | `ED/B3` | rc | dispute open, verdict not yet delivered | R3b | 1 | E5 |
| D-ED.6 | ETH | `ED/B3*` | rc | dispute open, verdict not yet delivered | R3b | 1 | E5 |
| D-BR.7 | BTC | `ED/BR[B1]` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b | 2 | E5 |
| D-BR.8 | BTC | `ED/BR[B1]*` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b | 2 | E5 |
| D-BR.9 | BTC | `ED/BR[B3]` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b | 2 | E5 |
| D-BR.10 | BTC | `ED/BR[B3]*` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b | 2 | E5 |
| D-ER.1 | ETH | `ER[E1]/B0*` | rg | Ethereum reorg hold in force | R1|R3e | 1 | E4|E5 |
| D-ER.2 | ETH | `ER[E2]/B1*` | rg | Ethereum reorg hold in force | R1|R3b|R3e | 2 | E4|E5 |
| D-ER.3 | ETH | `ER[E3]/B2*` | rg | Ethereum reorg hold in force | R2|R3b|R3e | 1 | E4|E5 |
| D-ER.4 | ETH | `ER[E2]/B3*` | rg | Ethereum reorg hold in force | R1|R3b|R3e | 1 | E4|E5 |
| D-BR.11 | BTC | `ER[E2]/BR[B1]*` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b|R3e | 2 | E4|E5 |
| D-BR.12 | BTC | `ER[E2]/BR[B3]*` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b|R3e | 2 | E4|E5 |
| D-BR.13 | BTC | `ER[E3]/BR[B2]*` | rg | the block carrying the mirrored Bitcoin fact was orphaned | R3b|R3e | 2 | E4|E5 |

Cause codes: `ab` abandonment, `st` stall, `rg` reorganisation, `rc` race/dispute,
`vf` setup-invariant violation.

## What changed against the previous catalogue

* Conditions on the Bitcoin hold are now **real**. Previously `B_R` appeared in the
  catalogue while no code path could write it, so those rows described a state the
  contract could not enter.
* The `E_R` rows now carry `reorgPrev`, because which transitions a hold preserves
  depends on it. Without that field the catalogue could not distinguish the hold
  that strands the escrow from the hold that does not — which is precisely the
  defect the previous version had.
* Every row's recovery and bound are computed by search over the transition
  relation rather than asserted, so the catalogue cannot disagree with the
  reachability graph.
