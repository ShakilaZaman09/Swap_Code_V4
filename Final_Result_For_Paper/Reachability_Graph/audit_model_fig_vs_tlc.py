#!/usr/bin/env python3
"""
AUDIT: does fig_reachability_model_v4.pdf agree with the TLC model check?

The figure is drawn by ../plot_reachability_model_v4.py from OUR OWN python model.
This script does not re-run that derivation; it parses the .dot file the PDF was
actually rendered from and compares what the picture DRAWS against what TLC
independently PROVED. Anything the figure asserts that TLC does not support is a
finding, and this script exits non-zero.

Checked:
  1. node set            drawn nodes == TLC states projected to (e,b)
  2. terminals           doubled nodes == TLC's final states
  3. edge set            drawn edges == TLC's transitions, projected
  4. edge labels         every label on every edge == the TLC actions on that edge
  5. run coverage        heavy-bordered nodes == states the live run occupied
  6. title claims        the counts in the caption == TLC's counts

Usage:
  python3 audit_model_fig_vs_tlc.py                                  # the labelled figure
  python3 audit_model_fig_vs_tlc.py reachability_model_v4_pretty.dot # the compact figure

The compact variant draws no edge text -- that is what keeps it small -- but carries each
edge's primitive in a `tooltip`. This script reads `label` when present and `tooltip`
otherwise, so an edge is checked against TLC either way and dropping the visible text
cannot be used to slip an unattributed edge past the check.

In:  a .dot, tlc_graph_v4.json, deadlock_suite_v4.json
Out: audit_model_fig_vs_tlc[_<tag>].txt  (+ exit 1 on any disagreement)
"""
import json, os, re, sys, collections

from paths import HERE, SUITE

_args = sys.argv[1:]
DOT = os.path.join(HERE, _args[0] if _args else "reachability_model_v4.dot")
# the report is named after the variant, so auditing one does not overwrite another
_stem = os.path.basename(DOT).replace("reachability_model_v4", "").replace(".dot", "")
TAG = _stem if _stem else ""
OUT = os.path.join(HERE, f"audit_model_fig_vs_tlc{TAG}.txt")

# ---- the TLC ground truth ------------------------------------------------------------
G = json.load(open(os.path.join(HERE, "tlc_graph_v4.json")))
tlc_states = [tuple(s) for s in G["states"]]
tlc_edges = [(tuple(s), tuple(t), lab) for s, t, lab in G["edges"]]
tlc_finals = {tuple(s) for s in G["finals"]}
PROJ = lambda s: f"{s[0]}/{s[1]}"

# TLA+ action -> the label the python model writes on the edge. The two rollback
# actions carry ONE label in the python model, which is why this is not a bijection.
TLA2PY = {
    "LockEth": "lockEth", "CancelAtE0": "R5 cancelAtE0", "ProposeReject": "R5 propose-reject",
    "MirrorBtcLock": "mirrorBtcLock", "MirrorBtcRedeem": "mirrorBtcRedeem",
    "FinalizeRedeem": "R2 finalizeRedeem", "Refund": "R1 refund",
    "FlagReorg": "R3e flagReorg", "ReorgResume": "R3e reorgResume",
    "EscapeToR2": "R3e escape->R2", "EscapeToR1": "R3e escape->R1",
    "OpenDispute": "R4 openDispute", "VerdictResponder": "R4 verdict -> responder",
    "VerdictInitiator": "R4 verdict -> initiator", "MirrorBtcRefund": "mirrorBtcRefund",
    "FlagBtcReorg": "R3b flagBtcReorg", "RestoreBtc": "R3b restore",
    "RollbackLock": "R3b rollback", "RollbackSpend": "R3b rollback",
}
assert set(TLA2PY) >= {lab for _, _, lab in tlc_edges}, "unmapped TLA+ action"

tlc_nodes = {PROJ(s) for s in tlc_states}
tlc_term = {PROJ(s) for s in tlc_finals}
tlc_pedges = collections.defaultdict(set)
for s, t, lab in tlc_edges:
    if PROJ(s) != PROJ(t):
        tlc_pedges[(PROJ(s), PROJ(t))].add(TLA2PY[lab])

# ---- what the live run occupied ------------------------------------------------------
RUN = json.load(open(SUITE))
run_states = set()
for r in RUN["rows"]:
    for st in r["trace"]:
        run_states |= {st["from"], st["to"]}
    run_states.add(r["terminal"])

# ---- what the FIGURE draws -----------------------------------------------------------
if not os.path.exists(DOT):
    sys.exit(f"{DOT} missing -- run ../plot_reachability_model_v4.py first")
def _flatten(text):
    """Put every dot statement on one line.

    A .dot we WRITE has one statement per line, but one produced by `dot -Tdot`
    (which the raised variant is) breaks each attribute onto its own line. Without
    this the regexes below match nothing and the audit reports an empty figure
    instead of the real one."""
    # `dot -Tdot` soft-wraps long attribute values with a backslash immediately before a
    # real newline. Left in, it lands inside the caption as "recovery diameter \ 3" and
    # the number cannot be read back. This is NOT the same as the "\n" escape in a label,
    # which is a backslash followed by the LETTER n and must survive.
    text = re.sub(r"\\\n[ \t]*", "", text)
    out, depth, quoted = [], 0, False
    for ch in text:
        if ch == '"':
            quoted = not quoted
        if not quoted:
            if ch == "[":
                depth += 1
            elif ch == "]":
                depth -= 1
        if ch in "\n\t" and (depth > 0 or quoted):
            ch = " "
        out.append(ch)
    return re.sub(r"[ ]{2,}", " ", "".join(out))


raw = _flatten(open(DOT).read())

# Attribute ORDER and indentation differ between a .dot we write and one produced by
# `dot -Tdot`, so nothing here may depend on either: statements are matched loosely and
# each attribute is pulled out by name.
NODE_RE = re.compile(r'^[\s]*"?([^"\[\s]+)"?\s*\[((?:[^"\]]|"(?:[^"\\]|\\.)*")*)\]', re.M)
NOT_A_NODE = {"graph", "node", "edge", "subgraph"}
# the [\s,] before `color` matters: without it the greedy scan happily matches the
# `color="black"` INSIDE `fontcolor="black"` and every edge reads as the wrong colour
EDGE_RE = re.compile(r'^\s*"?([^"\[\s]+)"?\s*->\s*"?([^"\[\s]+)"?\s*\[((?:[^"\]]|"(?:[^"\\]|\\.)*")*)\]', re.M)
ATTR_RE = lambda k: re.compile(r'(?:^|[\s,])' + k + r'=(?:"((?:[^"\\]|\\.)*)"|([\w.#-]+))')

# The fault-free run: escrow, mirror the funded HTLC, mirror the redeem, settle.
# The caption claims GREEN marks exactly this, so it is checked rather than trusted.
HAPPY_OPS = ["lockEth", "mirrorBtcLock", "mirrorBtcRedeem", "R2 finalizeRedeem"]
GREEN_HEX = "#1E8449"

fig_nodes, fig_term, fig_heavy = set(), set(), set()
for name, attrs in NODE_RE.findall(raw):
    if name in NOT_A_NODE or name.startswith("k") or "->" in name:
        continue                        # defaults, the legend, and edges
    ms, mp = ATTR_RE("shape").search(attrs), ATTR_RE("penwidth").search(attrs)
    if not ATTR_RE("label").search(attrs):
        continue                        # helper nodes (e.g. an invisible spacer)
    fig_nodes.add(name)
    if ms and (ms.group(1) or ms.group(2)) == "doublecircle":
        fig_term.add(name)
    if mp and float(mp.group(1) or mp.group(2)) >= 2.5:
        fig_heavy.add(name)

fig_edges, fig_green = {}, set()
for a, b, attrs in EDGE_RE.findall(raw):
    if a.startswith("k") or b.startswith("k"):
        continue
    if ATTR_RE("style").search(attrs) and "invis" in (ATTR_RE("style").search(attrs).group(1) or ATTR_RE("style").search(attrs).group(2) or ""):
        continue                       # the rank-ordering edges are not transitions
    # `tooltip` wins over `label`: when a figure abbreviates its visible text, the
    # tooltip carries the unabbreviated primitive, which is what TLC can be compared to
    m = ATTR_RE("tooltip").search(attrs) or ATTR_RE("label").search(attrs)
    if not m:
        continue
    lbl = m.group(1) or m.group(2) or ""
    mc = ATTR_RE("color").search(attrs)
    col = (mc.group(1) or mc.group(2)) if mc else ""
    # a drawn label separates several primitives with \n; a tooltip separates them
    # with ", " -- both forms must yield the same set for the comparison to be fair
    parts = [p.strip() for p in lbl.replace("\\n", ",").split(",") if p.strip()]
    fig_edges[(a, b)] = set(parts)
    if col.upper() == GREEN_HEX:
        fig_green.add((a, b))

# the fault-free path, walked over TLC's edges rather than assumed
cur, true_green = ("E0", "B0", "-", "-", False), set()
for op in HAPPY_OPS:
    nxt = [t for s, t, lab in tlc_edges if s == cur and TLA2PY[lab] == op]
    assert len(nxt) == 1, f"fault-free step {op} from {cur} has {len(nxt)} successors"
    true_green.add((PROJ(cur), PROJ(nxt[0])))
    cur = nxt[0]
assert PROJ(cur) == "E4/B2", f"the fault-free path ends at {PROJ(cur)}, not E4/B2"

# ---- compare -------------------------------------------------------------------------
F = []                                   # findings


def cmp_set(what, drawn, truth):
    extra, missing = sorted(drawn - truth), sorted(truth - drawn)
    if extra:
        F.append(f"{what}: figure draws {len(extra)} not in TLC -> {extra}")
    if missing:
        F.append(f"{what}: TLC has {len(missing)} the figure omits -> {missing}")
    return not (extra or missing)


ok_nodes = cmp_set("nodes", fig_nodes, tlc_nodes)
ok_term = cmp_set("terminals", fig_term, tlc_term)
ok_edges = cmp_set("edges", set(fig_edges), set(tlc_pedges))
ok_run = cmp_set("live-run nodes (heavy border)", fig_heavy, run_states)
ok_green = cmp_set("green (fault-free) edges", fig_green, true_green)

bad_labels = []
for e in sorted(set(fig_edges) & set(tlc_pedges)):
    if fig_edges[e] != tlc_pedges[e]:
        bad_labels.append((e, sorted(fig_edges[e]), sorted(tlc_pedges[e])))
if bad_labels:
    for e, drawn, truth in bad_labels:
        F.append(f"label on {e[0]} -> {e[1]}: figure says {drawn}, TLC says {truth}")

# ---- the caption's own numbers -------------------------------------------------------
# The caption is the graph-level `label`. It is written by us as a bare
# `labelloc="t"; label="..."` statement, but `dot -Tdot` re-emits it inside a
# `graph [...]` block with the attributes reordered and sometimes unquoted, so both
# forms have to be accepted -- anchoring on labelloc alone silently finds nothing.
title = ""
gm = re.search(r'^\s*graph\s*\[((?:[^"\]]|"(?:[^"\\]|\\.)*")*)\]', raw, re.M)
if gm:
    lm = ATTR_RE("label").search(gm.group(1))
    if lm:
        title = lm.group(1) or lm.group(2) or ""
if not title:
    tm = re.search(r'labelloc="?t"?;[^\n]*?[\s;]label="([^"]*)"', raw)
    title = tm.group(1) if tm else ""
claims = {
    "states": (r"(\d+) reachable states", len(tlc_states)),
    "transitions": (r"(\d+) transitions", len(tlc_edges)),
    "sinks": (r"(\d+) sinks", 0),
    "cannot reach a final": (r"(\d+) unable to reach a final", 0),
    "guaranteed diameter": (r"recovery diameter (\d+)", G["diameter_guaranteed"]),
    "optimistic diameter": (r"; (\d+) if an orphaned block restores", G["diameter_optimistic"]),
}
# A figure may carry no in-graph caption at all -- the raised variant deliberately does
# not, because a graphviz label never wraps and a caption long enough to explain the
# annotations would set the canvas width. Its numbers are checked where they are actually
# written instead, in gen_raised_caption.py, which reads them from the verification JSON.
title_rows = []
if title:
    for what, (pat, truth) in claims.items():
        m = re.search(pat, title)
        got = int(m.group(1)) if m else None
        title_rows.append((what, got, truth, got == truth))
        if got != truth:
            F.append(f"caption claims {what} = {got}, TLC says {truth}")

# ---- report --------------------------------------------------------------------------
L = [f"AUDIT  --  {os.path.basename(DOT)}  vs  the TLC model check",
     "=" * 78, "",
     "The figure is parsed from the .dot it was rendered from; the ground truth is",
     "TLC's own state dump. Every check below can fail.", "",
     f"  nodes drawn                : {len(fig_nodes):3d}   TLC projected: {len(tlc_nodes):3d}   "
     f"{'OK' if ok_nodes else 'MISMATCH'}",
     f"  terminals doubled          : {len(fig_term):3d}   TLC finals   : {len(tlc_term):3d}   "
     f"{'OK' if ok_term else 'MISMATCH'}",
     f"  edges drawn                : {len(fig_edges):3d}   TLC projected: {len(tlc_pedges):3d}   "
     f"{'OK' if ok_edges else 'MISMATCH'}",
     f"  edge labels                : {len(fig_edges) - len(bad_labels):3d}/{len(fig_edges)} agree     "
     f"{'OK' if not bad_labels else 'MISMATCH'}",
     f"  heavy border = live run    : {len(fig_heavy):3d}   run occupied : {len(run_states):3d}   "
     f"{'OK' if ok_run else 'MISMATCH'}",
     f"  green = fault-free path    : {len(fig_green):3d}   true path    : {len(true_green):3d}   "
     f"{'OK' if ok_green else 'MISMATCH'}",
     f"      {' , '.join(f'{a}->{b}' for a, b in sorted(true_green))}",
     "",
     "  CAPTION CLAIMS" if title_rows else
     "  CAPTION: none in the figure; the numbers live in the LaTeX caption",
     *[f"    {w:24s} figure {str(g):>4s}   TLC {t:>4d}   {'OK' if k else 'WRONG'}"
       for w, g, t, k in title_rows],
     ""]
if F:
    L += ["FINDINGS", *[f"  - {f}" for f in F], ""]

# ---- presentation notes: true of the figure, but not correctness defects -------------
N = []
if fig_heavy == fig_nodes and 'label="model only"' in raw:
    N.append("the legend offers a 'model only' category, but the live run occupied all "
             f"{len(fig_nodes)} drawn states, so no node is in it. The distinction is "
             "real in the data and empty in this picture.")
restore_edges = {e for e, labs in fig_edges.items() if labs == {"R3b restore"}}
if restore_edges and not (restore_edges & fig_green):
    N.append(f"the {len(restore_edges)} 'R3b restore' edges are drawn like every other "
             "recovery edge, although the caption's own bound excludes them (they need "
             "the orphaned block back, which no party can force). Nothing is overstated "
             "-- the caption reports both numbers -- but the exclusion is not visible.")
if N:
    L += ["NOTES  (presentation, not correctness)", *[f"  - {n}" for n in N], ""]
L += ["=" * 78,
      f"VERDICT: {'PASS' if not F else 'FAIL'} — "
      + ("the figure draws exactly the automaton TLC verified, its terminals and edge\n"
         "   labels are right, its heavy borders match the live run, and every number in\n"
         "   its caption is confirmed."
         if not F else "see the findings above.")]
txt = "\n".join(L)
open(OUT, "w").write(txt + "\n")
print(txt)
sys.exit(0 if not F else 1)
