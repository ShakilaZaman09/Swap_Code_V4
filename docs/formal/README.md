# formal — machine-checked verification (SwapStateMachineV2)

Explicit-state model checking of the product automaton `M_E × M_B`, plus a TLA+
spec for independent re-checking, and a full enumeration of reachable paths.

| File | What |
|---|---|
| **model_check.py** | explicit-state CTL model checker over all reachable product states |
| **model_check.txt / .json** | the machine-checked result |
| **make_paths_pdf.py** | renders every reachable simple path to `reachable_paths.pdf` |
| **reachable_paths.pdf** | all 75 reachable simple paths, grouped by terminal, with labelled transitions |
| **SwapFSM.tla / .cfg** | TLA+ specification + TLC config (independent re-verification) |

## Result (`python3 model_check.py`)
```
reachable states |S|                    : 27
transitions |R|                         : 63
(P1) AG EF Terminal  (deadlock-freedom) : HOLDS
(P2) AG (~Terminal => EX true)          : HOLDS
(P3) AG ~Contradictory (state sync)     : HOLDS
(P4) bounded recovery: diameter k       : 2
(P5) AG ~Inconsistent (atomicity)       : HOLDS
(RF) race-freedom (P5 over all schedules): HOLDS
reachable simple paths to terminals     : 75  (E4/B2=12, E5/B3=53, E5/BS=8, ES/BS=2)
RESULT: atomicity + deadlock-freedom + race-freedom VERIFIED over all 27 reachable states.
```

The four properties correspond to the paper's theorems (Sec. Formal Guarantees):
atomicity (Thm.), state synchronization (Thm. + Lemmas), deadlock-freedom
(Thm., `AG EF Terminal`, `k=2`), and race-freedom (Thm., safety under all
interleavings).

## Key difference from the baseline
Unlike the timelock-only baseline, **atomicity is a genuine invariant here**:
the grab-both terminal `E5/B2` is **unreachable** (structurally excluded by the
`b != B2` refund guard), so `AG ~Inconsistent` *holds* rather than being
timing-excluded. The TLA+ spec encodes this as `INVARIANT Atomicity`.

## Reproduce
```bash
python3 model_check.py        # verify + write model_check.{txt,json}
python3 make_paths_pdf.py     # write reachable_paths.pdf (needs tectonic)
# TLA+ (needs a JRE + tla2tools.jar):
java -jar tla2tools.jar -config SwapFSM.cfg SwapFSM.tla
```
