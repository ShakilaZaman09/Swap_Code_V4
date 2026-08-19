# docs — design & formal analysis

Everything explaining and verifying `SwapStateMachineV2`, in one place.

| File | What it is |
|---|---|
| **[IMPLEMENTATION.pdf](IMPLEMENTATION.pdf)** | full line-by-line implementation guide — every contract, library, and script, with the real code (line-numbered) and a walkthrough of each function (source: `IMPLEMENTATION.tex`) |
| **[DESIGN.md](DESIGN.md)** | protocol design: roles, asymmetric mirroring, both state machines (name + symbol), rollback primitives R1–R5, race table |
| **[state_machines.py](state_machines.py)** | generates the two per-leg state-machine diagrams (traditional `event [guard] / action` transitions) |
| **fsm_ethereum.pdf / .png / .dot** | `M_E` state machine (E0…ES) with labelled transition triggers |
| **fsm_bitcoin.pdf / .png / .dot** | `M_B` state machine (B0…BS) with labelled transition triggers |
| **[formal/](formal/)** | machine-checked verification: explicit-state model checker, TLA+ spec, and `reachable_paths.pdf` (all 75 reachable paths) — see [formal/README.md](formal/README.md) |
| **[deadlock_table.tex](deadlock_table.tex)** | the **28** deadlock conditions across the 7 cause classes, per state, each mapped to its rollback and terminal (paper-format LaTeX; needs `booktabs`, `xcolor[table]`) |
| **[deadlock_conditions.csv](deadlock_conditions.csv)** | the same 28 conditions as data |
| **[reachability.py](reachability.py)** | builds the product automaton `M_E × M_B`, verifies deadlock-freedom, and renders the figure (same analysis as the paper's `reachability_check_v7.py`) |
| **reachability.pdf / .png / .dot** | the reachability figure (green = happy path, green-dashed = direct claim, red = recovery R1–R5) |
| **reachability_report.txt** | machine-checked result |

## The 7 cause classes
`ab` abandon · `ev` evict · `st` stall · `vf` verify · `rg` reorg · `rc` race · `bd` boundary.

## Machine-checked result (`python3 reachability.py`)
```
SwapStateMachineV2: 27 reachable states, sinks=0, diameter k=2
  terminals                       : ['E4/B2', 'E5/B3', 'E5/BS', 'ES/BS']
  grab-both E5/B2 reachable       : False   (structurally excluded by the b!=B2 guard)
  fault-free happy paths to E4/B2 : 2       (mirror route + 1-tx direct route)
```
Every reachable joint `(E,B)` state reaches a terminal in
`T_f = {E4,E5,ES} × {B2,B3,BS}` (a joint state is terminal only when **both** legs
are terminal); no sink; recovery ≤ **k=2** steps.

## Difference from the paper's Figure 4
The paper's refund is timelock-only, so its model *reaches* the grab-both terminal
`E5/B2` (28 states) and excludes it only by timing (`T_B<T_E`). `SwapStateMachineV2`
adds the **`b != B2` refund guard**, which deletes the 4 refund-into-`E5/B2` edges,
so `E5/B2` is **unreachable — 27 states, structurally safe**. See
[../analysis note in DESIGN.md](DESIGN.md).

## Regenerate
```bash
python3 reachability.py                                   # verify + render
# table: \input{deadlock_table.tex} in a doc that loads booktabs + xcolor[table]
```
