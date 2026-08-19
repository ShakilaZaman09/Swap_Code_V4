# Reachability graph of the V4 product automaton — and the proof it is correct

Everything needed to reproduce the reachability graph of `SwapStateMachineV2`
(the deployed V4 contract) and to show, with an independent model checker, that
it has **no deadlock**: from every reachable state the escrow settles, and no
state lets either party hold both legs.

```bash
./verify_all.sh          # nine steps, exits non-zero at the first one that fails
```

There is no path through that script that reports success on a broken model.

## Requirements

| | |
|---|---|
| Java | any JRE 11+. On macOS the Homebrew keg is often unlinked; `run_tlc.sh` falls back to `/opt/homebrew/opt/openjdk/bin/java` |
| TLA+ | `tla2tools.jar` (TLC 2.19 used here). Looked for at `~/tla/tla2tools.jar`; override with `TLA_JAR=/path/to/tla2tools.jar` |
| Python | 3.9+, standard library only |
| Graphviz | `dot`, for the figures |

Nothing here hard-codes a directory depth: `paths.py` locates the checkout, the
python model and `deadlock_suite_v4.json` by searching, so this folder can be
moved or renamed without editing a script. Run `python3 paths.py` to see what it
resolved.

## The result

```
37 reachable states, 93 transitions, 7 final
 0 states with nothing enabled          ← no deadlock
 0 states unable to reach a settled escrow
 0 grab-both states (E5/B2, E4/B3)
guaranteed recovery diameter 3          (2 only if an orphaned block restores)
```

The **guaranteed** diameter is the one a liveness claim may quote. TLC's graph
also contains a shorter route through `R3b restore`, but that edge fires only if
an orphaned block re-enters the canonical chain — an environment event the
protocol cannot force. The bound is recomputed with those edges removed.

## The figures

| file | what it is |
|---|---|
| `fig_reachability_model_v4_annotated.pdf` | **the one to use.** dot's own layout with two extra lines on every state — `d` and `[n cond.]` — bold type, and the legend lifted clear of the drawing. Nothing is moved, so dot routes every edge itself |
| `fig_reachability_model_v4.pdf` | the original, unannotated figure, kept as the audited baseline |
| `fig_reachability_tlc_v4.pdf` | the same automaton drawn **from TLC's own state dump** — a second, independent rendering of the graph the model checker explored |

`d` is a state's distance to a settled escrow over the *guaranteed* edges (`R3b restore`
excluded, since it needs an orphaned block to return). A finite `d` on every state is
exactly deadlock-freedom, and `max d = 3` is the recovery diameter. `[n cond.]` is how many
of the 30 measured deadlock conditions are driven into that state. Both are computed in
`annotate_v4.py` and asserted equal to TLC's own distances before anything is drawn.

Both are projected onto the 19 `(e,b)` pairs observable on-chain. The proof runs
on the full 37-state space, not on the projection.

`edge_catalogue_v4.txt` is the other half of the picture: for each of the 19
contract events that generate the 52 edges — **who** may call it, the **guard**,
what it must **prove**, what is **happening**, and **why the edge exists**.

## What is checked, and by what

Three artefacts built by three different tools, compared mechanically:

| artefact | tool |
|---|---|
| `tlc_states.dot` | TLC's exhaustive state dump |
| `../../docs/reachability_v4.py` | our own forward search over the same relation |
| `../Deadlock/deadlock_suite_v4.json` | 30 deadlock conditions driven on a live Hardhat EVM + Bitcoin Core regtest |

Current result: **identical** — 37 states and 87 state-pairs (93 labelled edges)
on both sides; all 30 measured conditions replay as valid paths inside TLC's
graph; the live run occupied 19/19 of the observable states and took at most 3
steps to a terminal, matching the proven bound.

### The nine steps

| # | step | what would fail it |
|---|---|---|
| 1 | `run_tlc.sh` | TLC finds a deadlock, an invariant violation, or refutes `<>Settled` |
| 2 | `tlc_crosscheck_v4.py` | TLC, the python model and the live run disagree on any state or edge |
| 3 | `plot_reachability_tlc_v4.py` | a state cannot reach a settled escrow, or the diameter disagrees |
| 4 | `gen_edge_catalogue_v4.py` | the graph has an event the catalogue does not describe |
| 5 | `verify_reachability_v4.py` | the run took a transition the model does not have |
| 6 | `audit_model_fig_vs_tlc.py` | either figure draws something TLC did not verify |
| 7 | `audit_figure_vs_table_v4.py` | a transition in the 30-condition table is missing or mislabelled in the figure |
| 8 | `gen_tla_tex.py` | (emits the LaTeX; refuses to run on a failed verification) |
| 9 | `negative_control.sh` | a deliberately broken spec **passes** |

TLC checks, exhaustively: **deadlock** (on by default — we deliberately do *not*
pass `-deadlock`, which would disable it), `TypeOK`, `NoGrabBoth`, `HoldTag`,
`BtcHoldTag`, `NoSettleUnderHold`, `HoldOnce`, plus `<>Settled` and
`SettledIsStable`. Settled states carry an explicit `Done` stuttering step, so a
deadlock report can only mean a **non-settled** state with nothing enabled.

### The fairness assumption, stated plainly

`<>Settled` is checked under **strong fairness on the permissionless exits
only** — `Refund`, `FinalizeRedeem`, the mirror submissions, the reorg escapes,
the dispute verdicts and the R3b rollbacks. Every one of these is callable by
anybody, so assuming they are eventually taken is exactly the permissionless
property V4 provides.

No fairness is assumed for `LockEth`, `ProposeReject`, `OpenDispute`,
`FlagReorg`, `FlagBtcReorg` or `RestoreBtc`. The model therefore does **not**
assume faults stop, that anybody opens a dispute, or that an orphaned block ever
comes back.

### Negative controls

A verification that cannot fail proves nothing. `negative_control.sh` mutates the
spec with one `sed` edit each and **requires TLC to reject both**:

| mutant | change | TLC must report |
|---|---|---|
| `SwapV4NCone` | settled states no longer stutter | `Error: Deadlock reached.` |
| `SwapV4NCtwo` | R3b rollback removed, leaving only the unforceable `restore` | `Error: Temporal properties were violated.` |

Both fire. So the deadlock check is armed, and the liveness result does not
quietly depend on an orphaned block coming back.

## Two things this checking surfaced

**A bug in the first draft of the spec.** `OpenDispute` was defined but left out
of `Next`, so TLC silently never reached any `ED` state and reported 29 states
instead of 37. The cross-check against the python model caught it.

**`R4 verdict → responder` is unreachable.** `ED/B2` cannot occur: the only route
to `b = B2` is `mirrorBtcRedeem`, and that call moves `e` out of `ED` to `E3` in
the same transaction (`_leave`). So a dispute can only ever be resolved **for the
initiator**; the responder's way out is to mirror the redeem and finalize — both
permissionless — not to wait for a verdict. The branch stays in the contract as a
defensive default. The set of unreachable branches is pinned in
`gen_edge_catalogue_v4.py`, so a future change that silently kills a *different*
edge still fails the build.

## For the paper

| file | use |
|---|---|
| `tlc_facts.tex` | `\newcommand` macros — every number read back from the verification JSON, so prose cannot drift |
| `fig_reachability_model_v4_annotated.tex` | the figure block and caption for the annotated figure |
| `fig_reachability_tlc_v4.tex` | the figure block and caption for the TLC-sourced figure |
| `tab_edges_v4.tex` | the edge table: who / guard / must prove / what is happening, plus why each edge exists |

## Files

| file | role |
|---|---|
| `SwapV4.tla`, `SwapV4.cfg` | the spec and its check configuration |
| `paths.py` | locates the checkout, the model and the measured suite by search |
| `run_tlc.sh` | runs TLC → `tlc_run.log`, `tlc_states.dot` |
| `tlc_crosscheck_v4.py` | the three-way comparison → `tlc_crosscheck_v4.{txt,json}`, `tlc_graph_v4.json` |
| `plot_reachability_tlc_v4.py` | the TLC-sourced figure |
| `plot_reachability_model_v4.py` | the original figure |
| `plot_reachability_model_v4_annotated.py` | the annotated figure |
| `annotate_v4.py` | `d` / `[n cond.]`, the type sizes, checked against TLC |
| `gen_figure_caption.py` | the LaTeX caption for the annotated figure |
| `gen_edge_catalogue_v4.py` | what every edge is → `edge_catalogue_v4.txt`, `tab_edges_v4.tex` |
| `verify_reachability_v4.py` | model vs live run → `reachability_v4_verification.{txt,json}` |
| `audit_model_fig_vs_tlc.py` | either figure vs TLC → `audit_model_fig_vs_tlc[_pretty].txt` |
| `audit_figure_vs_table_v4.py` | the paper figure vs the 30-condition table |
| `gen_tla_tex.py` | the LaTeX macros and caption |
| `negative_control.sh` | the two mutants |
| `verify_all.sh` | all of the above, in order |

The 30-condition deadlock suite itself (`deadlockV4Suite.ts`, the measured JSON/CSV,
the suite figures and tables) stays in `../Deadlock/`; this folder consumes its
output but does not duplicate it.
