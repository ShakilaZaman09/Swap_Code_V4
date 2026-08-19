#!/usr/bin/env python3
"""
Cross-check TLC's state graph against (a) the Python model and (b) the live run.

Three artefacts, produced by three different tools, are compared mechanically:

  TLC     tla/tlc_states.dot        -- the reachable state graph of SwapV4.tla,
                                       dumped by TLC after an exhaustive BFS.
  MODEL   docs/reachability_v4.py   -- our own forward search over the same
                                       transition relation.
  RUN     deadlock_suite_v4.json    -- 30 deadlock conditions driven into
                                       existence and discharged on a live
                                       Hardhat EVM + Bitcoin Core regtest.

The script FAILS (exit 1) if any of these disagree.  It asserts nothing by
hand: the sink set, the AG EF check and the recovery diameter are recomputed
from TLC's own dump, not copied from TLC's console output.

Out: tlc_crosscheck_v4.txt, tlc_crosscheck_v4.json, tlc_graph_v4.json
"""
import json, os, re, sys, collections, importlib.util

from paths import HERE, MODEL, SUITE
DOT = os.path.join(HERE, "tlc_states.dot")

# ---------------------------------------------------------------- 1. parse TLC
if not os.path.exists(DOT):
    sys.exit("tlc_states.dot missing -- run ./run_tlc.sh first")

raw = open(DOT).read()

# TLC writes each node as  <fingerprint> [label="/\\ e = \"E0\"\n/\\ b = ...",...]
# and each edge as         <fp> -> <fp> [label="ActionName",...]
NODE_RE = re.compile(r'^(-?\d+)\s+\[label="((?:[^"\\]|\\.)*)"', re.M)
EDGE_RE = re.compile(r'^(-?\d+)\s*->\s*(-?\d+)\s*\[label="((?:[^"\\]|\\.)*)"', re.M)
FIELD_RE = re.compile(r'/\\\s*(\w+)\s*=\s*(?:"([^"]*)"|(TRUE|FALSE))')


def unescape(lbl):
    r"""Dot-quote a label: \\ is a literal backslash, \" a quote.  \n is left
    alone -- it only separates the conjuncts and never appears inside a value."""
    return lbl.replace("\\\\", "\x00").replace('\\"', '"').replace("\x00", "\\")


def parse_state(lbl):
    """A TLC node label -> the 5-tuple (e, b, rp, bp, h)."""
    d = {}
    for k, sval, bval in FIELD_RE.findall(unescape(lbl)):
        d[k] = sval if bval == "" else (bval == "TRUE")
    if set(d) != {"e", "b", "rp", "bp", "h"}:
        raise SystemExit(f"unparsed TLC node label: {lbl!r} -> {d!r}")
    return (d["e"], d["b"], d["rp"], d["bp"], d["h"])


fp2state = {}
for fp, lbl in NODE_RE.findall(raw):
    fp2state[fp] = parse_state(lbl)

tlc_states = set(fp2state.values())
tlc_labelled = set()            # (src, dst, action)
for a, b, lab in EDGE_RE.findall(raw):
    if a not in fp2state or b not in fp2state:
        raise SystemExit(f"edge references an undeclared node: {a} -> {b}")
    sa, sb = fp2state[a], fp2state[b]
    if sa == sb:                # the `Done` stuttering step carries no information
        continue
    tlc_labelled.add((sa, sb, lab))
tlc_edges = {(s, t) for s, t, _ in tlc_labelled}

# ---------------------------------------------------------- 2. the Python model
spec = importlib.util.spec_from_file_location("reach_v4", MODEL)
M = importlib.util.module_from_spec(spec)
_o = sys.stdout
sys.stdout = open(os.devnull, "w")                 # the module prints its own report
spec.loader.exec_module(M)
sys.stdout = _o

py_states = set(M.seen)
py_labelled = {(s, t, lab) for s, t, lab in M.edges}
py_edges = {(s, t) for s, t, _ in py_labelled}

only_tlc_s = sorted(tlc_states - py_states)
only_py_s = sorted(py_states - tlc_states)
only_tlc_e = sorted(tlc_edges - py_edges)
only_py_e = sorted(py_edges - tlc_edges)

# ------------------------------------------ 3. deadlock-freedom, from TLC's dump
IS_FINAL = lambda s: s[0] in ("E4", "E5", "ES")
finals = {s for s in tlc_states if IS_FINAL(s)}
succ = collections.defaultdict(set)
for s, t in tlc_edges:
    succ[s].add(t)
sinks = sorted(s for s in tlc_states if not IS_FINAL(s) and not succ[s])


def backward(keep=lambda lab: True):
    """Shortest distance to a final over the edges whose action passes `keep`."""
    radj = collections.defaultdict(list)
    for s, t, lab in tlc_labelled:
        if keep(lab):
            radj[t].append(s)
    d = {s: 0 for s in finals}
    q = collections.deque(finals)
    while q:
        t = q.popleft()
        for s in radj[t]:
            if s not in d:
                d[s] = d[t] + 1
                q.append(s)
    return d


d_all = backward()
d_gtd = backward(lambda lab: lab != "RestoreBtc")
stuck = sorted(s for s in tlc_states if s not in d_all)
stuck_g = sorted(s for s in tlc_states if s not in d_gtd)
diam_opt = max((d_all[s] for s in tlc_states if not IS_FINAL(s)), default=0)
diam_gtd = max((d_gtd[s] for s in tlc_states if not IS_FINAL(s)), default=0)
worst = sorted(M.name(s) for s in tlc_states if not IS_FINAL(s) and d_gtd.get(s) == diam_gtd)
grab = sorted(M.name(s) for s in tlc_states if (s[0], s[1]) in (("E5", "B2"), ("E4", "B3")))

# ------------------------------------------------------ 4. the 30 measured rows
RUN = json.load(open(SUITE))
proj = lambda s: f"{s[0]}/{s[1]}"
tlc_proj_states = {proj(s) for s in tlc_states}
tlc_proj_edges = {(proj(s), proj(t)) for s, t in tlc_edges if proj(s) != proj(t)}

run_states, run_edges = collections.Counter(), collections.Counter()
bad_rows = []
for r in RUN["rows"]:
    for st in r["trace"]:
        run_edges[(st["from"], st["to"])] += 1
        run_states[st["from"]] += 1
        run_states[st["to"]] += 1
    run_states[r["terminal"]] += 1
    miss = [(st["from"], st["to"]) for st in r["trace"]
            if st["from"] != st["to"] and (st["from"], st["to"]) not in tlc_proj_edges]
    if miss or r["terminal"] not in tlc_proj_states:
        bad_rows.append({"id": r["id"], "missing_edges": miss, "terminal": r["terminal"]})

unmodelled = sorted(e for e in run_edges if e[0] != e[1] and e not in tlc_proj_edges)
unknown = sorted(s for s in run_states if s not in tlc_proj_states)
covered = sorted(s for s in tlc_proj_states if s in run_states)
uncovered = sorted(s for s in tlc_proj_states if s not in run_states)

# ------------------------------------------------------------------- 5. verdict
tlc_log = os.path.join(HERE, "tlc_run.log")
log = open(tlc_log).read() if os.path.exists(tlc_log) else ""
tlc_clean = "Model checking completed. No error has been found." in log

ok = (tlc_clean and not sinks and not stuck and not stuck_g and not grab
      and not only_tlc_s and not only_py_s and not only_tlc_e and not only_py_e
      and not unmodelled and not unknown and not bad_rows)

n = M.name
L = [
    "TLC MODEL CHECK  x  PYTHON MODEL  x  LIVE RUN   --   V4 product automaton",
    "=" * 78, "",
    "1. TLC (independent exhaustive check of SwapV4.tla)",
    f"   TLC reported no error                 : {tlc_clean}",
    f"   reachable states                      : {len(tlc_states)}",
    f"   transitions (self-loops excluded)     : {len(tlc_edges)}  "
    f"({len(tlc_labelled)} action-labelled)",
    f"   final states (escrow settled)         : {len(finals)}",
    f"   states with no successor              : {len(sinks)}   (must be 0)",
    f"   states that cannot reach a final      : {len(stuck)}   (must be 0)",
    f"   grab-both states (E5/B2 or E4/B3)     : {len(grab)}   (must be 0)",
    "   checked by TLC itself: TypeOK, NoGrabBoth, HoldTag, BtcHoldTag,",
    "   NoSettleUnderHold, HoldOnce, plus <>Settled and deadlock-freedom.",
    "",
    "2. RECOVERY BOUND (recomputed from TLC's dump, not from its console output)",
    f"   optimistic diameter (all actions)     : {diam_opt}",
    f"   guaranteed diameter (no RestoreBtc)   : {diam_gtd}   <- use this one",
    f"   worst-case states at the bound        : {', '.join(worst) if worst else 'none'}",
    f"   states stuck without RestoreBtc       : {len(stuck_g)}   (must be 0)",
    "   RestoreBtc returns a Bitcoin hold to its previous state only if the orphaned",
    "   block re-enters the canonical chain -- an environment event the protocol",
    "   cannot force.  A liveness bound may not assume it.",
    "",
    "3. AGREEMENT WITH THE PYTHON MODEL (docs/reachability_v4.py)",
    f"   python states / edges                 : {len(py_states)} / {len(py_edges)}"
    f"  ({len(py_labelled)} labelled)",
    f"   states only in TLC                    : {len(only_tlc_s)}   (must be 0)",
    *[f"       {n(s)}   {s}" for s in only_tlc_s],
    f"   states only in the python model       : {len(only_py_s)}   (must be 0)",
    *[f"       {n(s)}   {s}" for s in only_py_s],
    f"   edges only in TLC                     : {len(only_tlc_e)}   (must be 0)",
    *[f"       {n(s)} -> {n(t)}" for s, t in only_tlc_e],
    f"   edges only in the python model        : {len(only_py_e)}   (must be 0)",
    *[f"       {n(s)} -> {n(t)}" for s, t in only_py_e],
    "",
    "4. AGREEMENT WITH THE LIVE RUN (30 conditions, Hardhat + Bitcoin regtest)",
    f"   conditions replayed against TLC       : {len(RUN['rows'])}",
    f"   conditions whose path TLC rejects     : {len(bad_rows)}   (must be 0)",
    *[f"       {r['id']}: {r['missing_edges']}" for r in bad_rows],
    f"   observed transitions absent from TLC  : {len(unmodelled)}   (must be 0)",
    *[f"       {a} -> {b}" for a, b in unmodelled],
    f"   observed states absent from TLC       : {len(unknown)}   (must be 0)",
    *[f"       {s}" for s in unknown],
    f"   measured max steps to terminal        : {RUN['summary']['maxSteps']}"
    f"   (guaranteed bound {diam_gtd})",
    "",
    "5. COVERAGE  (projected to the (e,b) granularity observable on-chain)",
    f"   TLC (e,b) states                      : {len(tlc_proj_states)}",
    f"   exercised by the live run             : {len(covered)}/{len(tlc_proj_states)}",
    f"       {', '.join(covered)}",
    f"   model only                            : {len(uncovered)}",
    f"       {', '.join(uncovered) if uncovered else '(none)'}",
    "",
    "=" * 78,
    f"VERDICT: {'PASS' if ok else 'FAIL'}",
    ("   TLC, our model and the measured run describe the same automaton; it has no\n"
     "   sink, every reachable state reaches a settled escrow, and no state lets a\n"
     f"   party hold both legs.  Guaranteed recovery within {diam_gtd} steps."
     if ok else "   See the non-zero counts above."),
]
txt = "\n".join(L)
open(os.path.join(HERE, "tlc_crosscheck_v4.txt"), "w").write(txt + "\n")
json.dump({
    "tlc": {"clean": tlc_clean, "states": len(tlc_states), "edges": len(tlc_edges),
            "labelled_edges": len(tlc_labelled), "finals": len(finals),
            "sinks": [n(s) for s in sinks], "cannot_reach_final": [n(s) for s in stuck],
            "grab_both": grab, "diameter_optimistic": diam_opt,
            "diameter_guaranteed": diam_gtd, "worst_case_states": worst},
    "python_model": {"states": len(py_states), "edges": len(py_edges),
                     "only_tlc_states": [n(s) for s in only_tlc_s],
                     "only_python_states": [n(s) for s in only_py_s],
                     "only_tlc_edges": [[n(s), n(t)] for s, t in only_tlc_e],
                     "only_python_edges": [[n(s), n(t)] for s, t in only_py_e]},
    "run": {"conditions": len(RUN["rows"]), "rejected_rows": bad_rows,
            "unmodelled_transitions": unmodelled, "unknown_states": unknown,
            "max_steps": RUN["summary"]["maxSteps"]},
    "coverage": {"exercised": covered, "not_exercised": uncovered},
    "verdict": "PASS" if ok else "FAIL",
}, open(os.path.join(HERE, "tlc_crosscheck_v4.json"), "w"), indent=2)

# the parsed TLC graph, so the figure is drawn from TLC's artefact and not re-derived
json.dump({"states": [list(s) for s in sorted(tlc_states)],
           "edges": [[list(s), list(t), lab] for s, t, lab in sorted(tlc_labelled)],
           "finals": [list(s) for s in sorted(finals)],
           "dist_guaranteed": {n(s): d for s, d in sorted(d_gtd.items())},
           "diameter_guaranteed": diam_gtd, "diameter_optimistic": diam_opt},
          open(os.path.join(HERE, "tlc_graph_v4.json"), "w"), indent=1)

print(txt)
sys.exit(0 if ok else 1)
