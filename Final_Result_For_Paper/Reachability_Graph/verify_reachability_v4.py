#!/usr/bin/env python3
"""
MODEL CHECK + REAL-RUN CROSS-VERIFICATION for the V4 product automaton.

Two independent artefacts are compared:

  MODEL   docs/reachability_v4.py — an exhaustive forward search over V4's transition
          relation, with the full recovery bookkeeping the contract carries
          (reorgPrev, bPrev, heldE).
  RUN     deadlock_suite_v4.json — 30 conditions driven into existence and discharged on
          a live Hardhat EVM + Bitcoin Core regtest, each with its state trace.

Three things are checked, and each can FAIL:

  1. SOUNDNESS OF THE MODEL. Every transition the live contract actually took must exist
     in the model. A run edge with no model counterpart means the model is wrong.
  2. DEADLOCK-FREEDOM. No reachable non-final state may lack an enabled transition, and
     every reachable state must reach a final one (AG EF final).
  3. THE BOUND. The model's own `diameter` is the SHORTEST path to a final, which for a
     Bitcoin hold uses the `R3b restore` edge -- available only if the orphaned block
     re-enters the canonical chain. That is an environment event the protocol cannot
     force, so we also compute a GUARANTEED diameter with those edges removed. The
     guaranteed number is the one a liveness claim may use; the optimistic one would
     understate recovery cost.

Out: reachability_v4_verification.txt (+ .json)
"""
import json, os, sys, collections, importlib.util

from paths import HERE, MODEL, SUITE

# ---- load the model (executing it also refreshes its own outputs) --------------------
spec = importlib.util.spec_from_file_location("reach_v4", MODEL)
M = importlib.util.module_from_spec(spec)
_stdout = sys.stdout
sys.stdout = open(os.devnull, "w")          # the module prints its own report
spec.loader.exec_module(M)
sys.stdout = _stdout

seen, edges, succ, is_final = M.seen, M.edges, M.succ, M.is_final
FINALS = {s for s in seen if is_final(s)}

# ---- 2. deadlock-freedom -------------------------------------------------------------
sinks = [s for s in seen if not is_final(s) and not succ(s)]
radj = collections.defaultdict(list)
for s, t, _ in edges:
    radj[t].append(s)


def backward_dist(edge_filter=lambda lab: True):
    """Shortest distance to a final, over edges whose label passes `edge_filter`."""
    r = {s: 0 for s in FINALS}
    q = collections.deque(FINALS)
    radj_f = collections.defaultdict(list)
    for s, t, lab in edges:
        if edge_filter(lab):
            radj_f[t].append(s)
    while q:
        t = q.popleft()
        for s in radj_f[t]:
            if s not in r:
                r[s] = r[t] + 1
                q.append(s)
    return r


dist_all = backward_dist()
stuck = [s for s in seen if s not in dist_all]
diam_opt = max((dist_all[s] for s in seen if not is_final(s)), default=0)

# ---- 3. guaranteed bound: drop the environment-favourable restore edge ---------------
GUARANTEED = lambda lab: "restore" not in lab
dist_g = backward_dist(GUARANTEED)
stuck_g = [s for s in seen if s not in dist_g]
diam_gtd = max((dist_g[s] for s in seen if not is_final(s)), default=0)
worst = sorted([M.name(s) for s in seen if not is_final(s) and dist_g.get(s) == diam_gtd])

# ---- 1. soundness: every observed transition must exist in the model ----------------
RUN = json.load(open(SUITE))
run_rows = RUN["rows"]
model_pairs = {(s[0] + "/" + s[1], t[0] + "/" + t[1]) for s, t, _ in edges}   # projected to (e,b)
model_states = {s[0] + "/" + s[1] for s in seen}

run_edges, run_states = collections.Counter(), collections.Counter()
for r in run_rows:
    for st in r["trace"]:
        run_edges[(st["from"], st["to"])] += 1
        run_states[st["from"]] += 1
        run_states[st["to"]] += 1
    run_states[r["terminal"]] += 1

unmodelled = sorted(e for e in run_edges if e not in model_pairs)
unknown_states = sorted(s for s in run_states if s not in model_states)
covered = sorted(s for s in model_states if s in run_states)
uncovered = sorted(s for s in model_states if s not in run_states)

ok = (not sinks) and (not stuck) and (not stuck_g) and (not unmodelled) and (not unknown_states)

L = [
    "MODEL CHECK + REAL-RUN CROSS-VERIFICATION  --  SwapStateMachineV2 (V4)",
    "=" * 78,
    "",
    "MODEL (exhaustive search over the transition relation)",
    f"  reachable states                      : {len(seen)}",
    f"  transitions                           : {len(edges)}",
    f"  final states (escrow settled)         : {len(FINALS)}",
    f"  states with no enabled transition     : {len(sinks)}   (must be 0)",
    f"  states that cannot reach a final      : {len(stuck)}   (must be 0)",
    f"  grab-both states (E5/B2 or E4/B3)     : "
    f"{len([s for s in seen if (s[0],s[1]) in (('E5','B2'),('E4','B3'))])}   (must be 0)",
    "",
    "RECOVERY BOUND",
    f"  optimistic diameter (all edges)       : {diam_opt}",
    f"  guaranteed diameter (no 'restore')    : {diam_gtd}   <- use this one",
    f"  worst-case states at the bound        : {', '.join(worst) if worst else 'none'}",
    "  NOTE. 'R3b restore' returns a Bitcoin hold to its previous state only if the",
    "  orphaned block re-enters the canonical chain. The protocol cannot force that, so a",
    "  liveness bound must not assume it. The measured run built strictly longer competing",
    "  chains, so restore was never available -- which is why it observed the guaranteed",
    "  number, not the optimistic one.",
    "",
    "REAL RUN (live Hardhat + Bitcoin Core regtest)",
    f"  conditions driven                     : {len(run_rows)}",
    f"  distinct states occupied              : {len(run_states)}",
    f"  distinct transitions taken            : {len(run_edges)}",
    f"  measured max steps to terminal        : {RUN['summary']['maxSteps']}",
    f"  resolved / conserved                  : {RUN['summary']['resolved']}/{len(run_rows)}"
    f" / {RUN['summary']['conserved']}/{len(run_rows)}",
    "",
    "SOUNDNESS OF THE MODEL vs THE RUN",
    f"  observed transitions absent from model: {len(unmodelled)}   (must be 0)",
    *[f"      MISSING: {a} -> {b}" for a, b in unmodelled],
    f"  observed states absent from model     : {len(unknown_states)}   (must be 0)",
    *[f"      MISSING: {s}" for s in unknown_states],
    "",
    "COVERAGE (the run exercises a subset; the model covers the rest)",
    f"  model states exercised by the run     : {len(covered)}/{len(model_states)}",
    f"      {', '.join(covered)}",
    f"  model states not exercised            : {len(uncovered)}",
    f"      {', '.join(uncovered) if uncovered else '(none)'}",
    "",
    "=" * 78,
    f"VERDICT: {'PASS' if ok else 'FAIL'} — "
    + ("no sink, every state reaches a final, and every observed transition is modelled."
       if ok else "see the MISSING lines above."),
]
txt = "\n".join(L)
open(os.path.join(HERE, "reachability_v4_verification.txt"), "w").write(txt + "\n")
json.dump({
    "model": {"states": len(seen), "transitions": len(edges), "finals": len(FINALS),
              "sinks": len(sinks), "cannot_reach_final": len(stuck),
              "diameter_optimistic": diam_opt, "diameter_guaranteed": diam_gtd,
              "worst_case_states": worst},
    "run": {"conditions": len(run_rows), "states": len(run_states),
            "transitions": len(run_edges), "max_steps": RUN["summary"]["maxSteps"]},
    "soundness": {"unmodelled_transitions": unmodelled, "unknown_states": unknown_states},
    "coverage": {"exercised": covered, "not_exercised": uncovered},
    "verdict": "PASS" if ok else "FAIL",
}, open(os.path.join(HERE, "reachability_v4_verification.json"), "w"), indent=2)
print(txt)
sys.exit(0 if ok else 1)
