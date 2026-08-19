# V4 deadlock suite — real execution, merged catalogue

All results are measured on a **live Hardhat EVM + Bitcoin Core regtest**. No modelled numbers.

## Catalogue
Merges the two published v2 tables — the **seven cause classes** and the **28 per-state
conditions** — with V4's state space, giving **30 conditions**. The v2 catalogue is
*fault-driven* (a malformed proof, an evicted transaction and a boundary race are distinct
conditions even in the same state); the auto-generated V4 catalogue was *state-driven* and
collapsed to four causes, losing that distinction. We keep the v2 taxonomy and add the
states V4 introduced: the real Bitcoin hold `B_R` and the Ethereum hold tagged with the
state it suspended.

Causes: `ab` abandon · `ev` evict · `st` stall · `vf` verify · `rg` reorg · `rc` race · `bd` boundary.

## How each fault is injected (all real)
* **verify** — the call is made and must REVERT with V4's own custom error
  (`ValueMismatch`, `HashlockMismatch`, `BadSecret`, `StillCanonical`, too-few-confirmations).
* **evict** — the block is invalidated and the chain rebuilt from **empty blocks**
  (`generateblock` with no transactions), so the funding tx never re-enters the chain.
* **reorg** — `invalidateblock` plus a strictly longer competing chain; `flagBtcReorg`
  accepts only the relay's own `isCanonical` evidence, so the hold cannot be entered otherwise.
* **stall** — headers are simply never anchored, or anchored below `minConf`.
* **abandon / race / boundary** — driven by real timelock advance and a real dispute.

## Discharge is a search
`settle()` reads the live `(e,b)` each round and fires whatever V4 enables, looping to a
terminal. Hard-coding an exit per row would assume the property under test; the measured
step count is the recovery diameter.

## Results
* **30/30** conditions reach a terminal; **30/30** conserve value; **30/30** faults verified
* Steps: 0 (3 rejected at setup), 1 (11), 2 (13), 3 (3) — **measured diameter 3**
* 46 primitive applications: R1 24, R2 9, R3b 6, R3e 4, R4 2, R5 1
* Empirical reachability: **19 states, 19 transitions, 0 sinks** — every observed state
  reaches a terminal (backward BFS from the terminals covers the graph)

## Files
| file | what |
|---|---|
| `deadlockV4Suite.ts` | the harness (also at `scripts/deadlockV4Suite.ts`) |
| `deadlock_suite_v4.json` | per-condition record: per-operation gas and the full state trace |
| `deadlock_suite_v4.csv` | flat table |
| `plot_suite_v4.py` → `fig_deadlock_suite_v4.{pdf,png}` | performance matrix (4 panels) |
| `plot_reachability_v4.py` → `fig_reachability_v4.{pdf,png}` | empirical reachability graph |
| `reachability_v4_report.txt` | the sink/diameter check |

Reproduce: `npx hardhat run scripts/deadlockV4Suite.ts --network localhost`,
then `python3 plot_suite_v4.py && python3 plot_reachability_v4.py`.

---

## Model check + real-run cross-verification

> **Moved.** Everything in this section now lives in **`../Reachability_Graph/`**, together
> with the TLA+ spec, the TLC model check that proves deadlock-freedom independently, and
> the two figure audits. Run `../Reachability_Graph/verify_all.sh` to reproduce all of it.
> This folder keeps the 30-condition suite itself; that folder consumes its output.

`../Reachability_Graph/verify_reachability_v4.py` compares two independent artefacts and
**exits non-zero if any check fails**:

* **MODEL** — `docs/reachability_v4.py`, an exhaustive forward search over V4's transition
  relation carrying the contract's full recovery bookkeeping (`reorgPrev`, `bPrev`, `heldE`).
* **RUN** — `deadlock_suite_v4.json`, 30 conditions driven on live chains, with state traces.

| check | result |
|---|---|
| reachable states / transitions | 37 / 93 |
| states with no enabled transition (sinks) | **0** |
| states that cannot reach a final | **0** |
| grab-both states (`E5/B2`, `E4/B3`) | **0** |
| observed transitions absent from the model | **0** |
| observed states absent from the model | **0** |
| (e,b) projections occupied by the live run | **19 / 19** |
| **VERDICT** | **PASS** |

### The recovery bound: 3, not 2
The model's own report prints diameter **2**. That is the *shortest* path to a final, and for
a Bitcoin hold it uses the `R3b restore` edge — available only if the orphaned block
re-enters the canonical chain, which the protocol cannot force. Recomputing with those
edges removed gives the **guaranteed diameter 3**, attained at
`E2/BR[B3]`, `E3/BR[B2]`, `ED/BR[B3]`, `ER[E2]/BR[B3]*`, `ER[E3]/BR[B2]*` and their starred
variants. The live run built strictly longer competing chains, so restore was never
available — and it measured exactly **3**. Model and measurement agree once the optimistic
edge is excluded. **A liveness claim should quote 3.**

### Figure
`../Reachability_Graph/fig_reachability_model_v4.{pdf,png}` draws the automaton at (e,b) granularity — the same
granularity as the v2 figure and the only one observable on-chain. The 37 model states
differ further by recovery bookkeeping and project onto these 19 pairs; drawing all 37
gives a 6:1 strip that cannot be read in print. No transition is lost: every drawn edge is
the image of a real model edge, and **deadlock-freedom is proven on the full 37-state
model**, not on the projection. Heavy borders mark states the live run occupied (all 19). The figure is audited against TLC and against the table below by `../Reachability_Graph/verify_all.sh`.
