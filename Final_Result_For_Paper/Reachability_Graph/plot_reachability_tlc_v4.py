#!/usr/bin/env python3
"""
Reachability graph of the V4 product automaton, drawn FROM TLC'S OWN STATE DUMP.

Source of truth is tlc_graph_v4.json, which tlc_crosscheck_v4.py parses out of
tlc_states.dot -- the graph TLC itself explored while checking deadlock-freedom,
the six invariants and <>Settled.  Nothing here is re-derived from our Python
model; if TLC and the model disagreed, the cross-check would already have failed.

WHAT MAKES THIS A PROOF OF DEADLOCK-FREEDOM, readable off the picture:
every non-terminal node carries d=k, its distance to a settled escrow over the
GUARANTEED edges (RestoreBtc excluded, because the protocol cannot force an
orphaned block back into the canonical chain).  A finite k on every node is
exactly AG EF Settled; the largest k is the recovery diameter.

The graph is drawn at (e,b) granularity -- the granularity observable on-chain
and the one the deadlock table uses.  The 37 TLC states differ additionally by
the bookkeeping (reorgPrev, bPrev, heldE) and project onto 19 pairs.  The
projection loses no transition: every drawn edge is the image of a real TLC
edge, and deadlock-freedom is proven on the full 37-state graph, not here.

In:  tlc_graph_v4.json, ../deadlock_suite_v4.json
Out: fig_reachability_tlc_v4.{pdf,png} + reachability_tlc_v4.dot
"""
import json, os, collections, subprocess

from paths import HERE, SUITE

G = json.load(open(os.path.join(HERE, "tlc_graph_v4.json")))
RUN = json.load(open(SUITE))

states = [tuple(s) for s in G["states"]]
edges = [(tuple(s), tuple(t), lab) for s, t, lab in G["edges"]]
finals = {tuple(s) for s in G["finals"]}
DIAM = G["diameter_guaranteed"]

PROJ = lambda s: f"{s[0]}/{s[1]}"

# ---- guaranteed distance to a settled escrow, recomputed here ------------------------
radj = collections.defaultdict(list)
for s, t, lab in edges:
    if lab != "RestoreBtc":                 # environment-favourable; not guaranteed
        radj[t].append(s)
dist = {s: 0 for s in finals}
q = collections.deque(finals)
while q:
    t = q.popleft()
    for s in radj[t]:
        if s not in dist:
            dist[s] = dist[t] + 1
            q.append(s)
assert len(dist) == len(states), "some TLC state cannot reach a settled escrow"
assert max(dist.values()) == DIAM, "recomputed diameter disagrees with the cross-check"

# a projected node inherits the WORST distance of the states it merges, so the
# picture can never understate how far recovery is
pdist = {}
for s in states:
    pdist[PROJ(s)] = max(pdist.get(PROJ(s), 0), dist[s])

# ---- the 30 deadlock conditions: where each one enters the graph ---------------------
entry = collections.Counter()
ids = collections.defaultdict(list)
for r in RUN["rows"]:
    node = r["trace"][0]["from"] if r["trace"] else r["terminal"]
    entry[node] += 1
    ids[node].append(r["id"])
assert sum(entry.values()) == len(RUN["rows"]), "each condition must be counted once"

# ---- project -------------------------------------------------------------------------
ACT = {                                   # TLA+ action -> the name used in the paper
    "LockEth": "lockEth", "CancelAtE0": "R5 cancelAtE0", "ProposeReject": "R5 propose-reject",
    "MirrorBtcLock": "mirrorBtcLock", "MirrorBtcRedeem": "mirrorBtcRedeem",
    "FinalizeRedeem": "R2 finalizeRedeem", "Refund": "R1 refund",
    "FlagReorg": "R3e flagReorg", "ReorgResume": "R3e reorgResume",
    "EscapeToR2": "R3e escape→R2", "EscapeToR1": "R3e escape→R1",
    "OpenDispute": "R4 openDispute", "VerdictResponder": "R4 verdict→responder",
    "VerdictInitiator": "R4 verdict→initiator", "MirrorBtcRefund": "mirrorBtcRefund",
    "FlagBtcReorg": "R3b flagBtcReorg", "RestoreBtc": "R3b restore",
    "RollbackLock": "R3b rollback (lock)", "RollbackSpend": "R3b rollback (spend)",
}
missing = {lab for _, _, lab in edges} - set(ACT)
assert not missing, f"unmapped TLA+ actions: {sorted(missing)}"

pnodes = {}
for s in states:
    pnodes[PROJ(s)] = pnodes.get(PROJ(s), False) or (s in finals)
pedges = collections.defaultdict(set)
for s, t, lab in edges:
    if PROJ(s) != PROJ(t):                # self-loops under projection carry no information
        pedges[(PROJ(s), PROJ(t))].add(ACT[lab])

HAPPY_E = {("E0/B0", "E1/B0"), ("E1/B0", "E2/B1"), ("E2/B1", "E3/B2"), ("E3/B2", "E4/B2")}
HAPPY_N = {"E0/B0", "E1/B0", "E2/B1", "E3/B2", "E4/B2"}

TERMLAB = {"E4/B2": "swap\\ncompleted", "E5/B3": "both\\nrefunded",
           "E5/B0": "refunded,\\nBTC never locked", "ES/BS": "setup\\nrejected"}
BLAB = {"B0": "lock not\\nmirrored", "B1": "lock\\nmirrored", "B2": "redeem\\nmirrored",
        "B3": "refund\\nmirrored", "BR": "BTC reorg\\nhold"}


def fill(n):
    e, b = n.split("/")
    if pnodes[n]:
        return {"E4": "#8ECFA4", "E5": "#9DC3E6"}.get(e, "#CFD6D8")
    if e == "ER" or b == "BR":
        return "#FCE3C0"                  # transient hold
    if e == "ED":
        return "#E8DAEF"                  # dispute open
    return "#E8F5EC" if n in HAPPY_N else "#FBFCFC"


def nlabel(n):
    e, b = n.split("/")
    if pnodes[n]:
        head = f'{n}\\n{TERMLAB.get(n, "")}'
    elif e == "ER":
        head = f'{n}\\nETH reorg hold\\nd={pdist[n]}'
    elif e == "ED":
        head = f'{n}\\ndispute open\\nd={pdist[n]}'
    else:
        head = f'{n}\\n{BLAB.get(b, "")}\\nd={pdist[n]}'
    return head + (f'\\n[{entry[n]} cond.]' if entry[n] else "")


GREEN, RED, GREY = "#1E8449", "#C0392B", "#95A5A6"

# LAYOUT. Only the four fault-free edges are labelled. Labelling all 52 turns the
# figure into a hairball at print size, and the label is redundant: every edge's
# primitive is already in the per-condition table, and the full labelled edge list
# is written to tlc_graph_v4.json / reachability_tlc_v4.dot for reproduction.
L = ['digraph R {', 'rankdir=LR; splines=spline; overlap=false;',
     'nodesep=0.26; ranksep=0.85; margin=0;',
     'fontname="Helvetica-Bold"; fontsize=10;',
     'node [fontname="Helvetica-Bold", fontsize=9, fontcolor="black", style="filled",'
     ' penwidth=1.6, color="#2C3E50", margin="0.06,0.04", height=0.30];',
     'edge [fontname="Helvetica-Bold", arrowsize=0.7];']

for n in sorted(pnodes):
    shape = "doublecircle" if pnodes[n] else "box"
    style = "filled" if pnodes[n] else "filled,rounded"
    L.append(f'"{n}" [label="{nlabel(n)}", shape={shape}, style="{style}", '
             f'fillcolor="{fill(n)}", penwidth={3.0 if entry[n] else 1.4}];')

for (a, b), labs in sorted(pedges.items()):
    if (a, b) in HAPPY_E:
        # a projected edge can carry several distinct transitions; the happy-path edges
        # each carry exactly one, which is why labelling only these cannot mislead
        assert len(labs) == 1, f"happy-path edge {a}->{b} carries {sorted(labs)}"
        L.append(f'"{a}" -> "{b}" [label=" {sorted(labs)[0]} ", color="{GREEN}", '
                 f'fontcolor="black", style=solid, penwidth=3.4, fontsize=9, weight=100];')
    elif labs == {"R3b restore"}:
        # grey because this is the one edge a liveness bound may NOT use: it fires only
        # if the orphaned block re-enters the canonical chain, which no party can force.
        # It is excluded from every d= on the nodes.
        L.append(f'"{a}" -> "{b}" [color="{GREY}", style=dashed, penwidth=1.2, '
                 f'constraint=false];')
    else:
        L.append(f'"{a}" -> "{b}" [color="{RED}", style=dotted, penwidth=1.7];')

L += ['subgraph cluster_key {', 'label=""; style="rounded"; color="#AAAAAA"; margin=6; fontsize=9;',
      'k1[shape=point,width=0.01]; k2[shape=point,width=0.01];',
      f'k1->k2[label="fault-free path", color="{GREEN}", style=solid, penwidth=3.2, fontsize=8.5];',
      'k3[shape=point,width=0.01]; k4[shape=point,width=0.01];',
      f'k3->k4[label="recovery (counted in d)", color="{RED}", style=dotted, penwidth=1.4, fontsize=8.5];',
      'k7[shape=point,width=0.01]; k8[shape=point,width=0.01];',
      f'k7->k8[label="restore (not counted: needs the\\norphaned block back)", color="{GREY}",'
      ' style=dashed, penwidth=1.1, fontsize=8.5];',
      'k5[shape=box, style="filled,rounded", fillcolor="#FBFCFC", penwidth=3.0,'
      ' label="entered by a deadlock condition", fontsize=8.5];',
      'k6[shape=plaintext, style="", fontsize=8.5,'
      ' label="d = steps to a settled escrow"];', '}']

L.append(f'labelloc="t"; label="V4 product automaton  M_E x M_B  —  verified by TLC: '
         f'{len(states)} reachable states, {len(edges)} transitions, 0 sinks, '
         f'0 states unable to settle; guaranteed recovery diameter {DIAM}. '
         f'All {sum(entry.values())} deadlock conditions of Table I enter here; '
         f'projected to the {len(pnodes)} (e,b) pairs observable on-chain.";')
L.append('}')

dot = os.path.join(HERE, "reachability_tlc_v4.dot")
open(dot, "w").write("\n".join(L))
for ext in ("pdf", "png"):
    subprocess.run(["dot", f"-T{ext}"] + (["-Gdpi=170"] if ext == "png" else []) +
                   [dot, "-o", os.path.join(HERE, f"fig_reachability_tlc_v4.{ext}")], check=True)

print(f"TLC graph : {len(states)} states, {len(edges)} transitions, diameter {DIAM}")
print(f"projected : {len(pnodes)} nodes, {len(pedges)} edges")
print(f"conditions: {sum(entry.values())} placed over {len(entry)} entry nodes")
for n in sorted(entry):
    print(f"    {n:8s} d={pdist[n]}  {entry[n]:2d}  {', '.join(ids[n])}")
print("wrote fig_reachability_tlc_v4.{pdf,png}")
