# Deadlock-freedom, V4 — real execution

Everything here is measured on a **live Hardhat EVM + Bitcoin Core regtest**. No modelled
or hand-written numbers.

## What was run
`deadlockMetricsV4.ts` drives each of the **30 reachable non-final states** of the V4
catalogue (`docs/deadlock_conditions_v4.csv`) into existence and then discharges it.

* The 13 `D-BR.*` rows use a **real Bitcoin reorganisation** — `invalidateblock` plus a
  strictly longer competing chain — so the block carrying the mirrored fact is genuinely
  orphaned and `BTCMirror.isCanonical` returns false on-chain. That is the evidence
  `flagBtcReorg` requires (C3); nothing is simulated.
* Discharge is a **search, not a script**: `settle()` reads the live `(e,b)` each round and
  fires whatever V4 enables, looping to a terminal. The step count is therefore the measured
  recovery diameter, not an assumed constant.

## Results
* **30/30 states reached exactly** as the catalogue specifies (`stateMatches` all true)
* **30/30 discharged** to a terminal; **30/30 conserve funds**
* Terminals: `E5/B3` 15, `E5/B0` 8, `E4/B2` 6, `ES/BS` 1
* Steps: 1 (12 rows), 2 (10), 3 (8) — **measured diameter 3**
* 56 primitive applications: R1 22, R3b 16, R4 6, R3e 6, R2 5, R5 1

## Discrepancy against the catalogue
Eight `D-BR.*` rows measure **3 steps where the catalogue asserts 2**:
`D-BR.3, .4, .5, .6, .9, .10, .12, .13`. All are states whose orphaned fact was a *spend*
(`B2`/`B3`). `resolveBtcReorg` has two exits — RESTORE if the block re-enters the canonical
chain, ROLLBACK once `T_RB` expires. A genuinely orphaned block cannot restore, so the run
takes ROLLBACK, which drops `b` one level and requires the canonical transaction to be
**re-mirrored** before settlement. That re-mirror is the third step. The catalogue's bound
of 2 appears to count the RESTORE path only.

## Files
| file | what |
|---|---|
| `deadlockMetricsV4.ts` | the harness (also at `scripts/deadlockMetricsV4.ts`) |
| `deadlock_v4.json` | full per-condition record incl. per-operation gas |
| `deadlock_v4.csv` | flat table |
| `plot_deadlock_v4.py` | figure generator; contains no data literal |
| `fig_deadlock_v4.{pdf,png}` | the four-panel figure |

Reproduce: `npx hardhat run scripts/deadlockMetricsV4.ts --network localhost`
then `python3 plot_deadlock_v4.py`.
