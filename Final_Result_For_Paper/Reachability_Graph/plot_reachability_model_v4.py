#!/usr/bin/env python3
"""
Reachability graph of the V4 product automaton, in the style of the v2 figure:
GREEN SOLID = the fault-free happy path, RED DOTTED = recovery, terminals doubled.

The graph is the MODEL (docs/reachability_v4.py: an exhaustive search over V4's
transition relation, carrying reorgPrev/bPrev/heldE exactly as the contract does).
Nodes that the REAL RUN also occupied (deadlock_suite_v4.json, 30 conditions on a live
Hardhat EVM + Bitcoin Core regtest) are drawn with a heavy border, so model coverage and
measured coverage are distinguishable at a glance rather than conflated.

Nothing here is asserted: the sink count, the reach-a-final check and the recovery bound
are recomputed from the model in this file, and the run/model agreement is checked by
verify_reachability_v4.py.

The graph is drawn at (e,b) granularity -- the same granularity as the v2 figure, and the
only granularity observable on-chain. The 37 model states differ additionally by the
recovery bookkeeping (reorgPrev, bPrev, heldE) and project onto 19 such pairs. Drawing all
37 yields a 6:1 strip that cannot be read in print; the projection loses no transition,
because every drawn edge is the image of a real model edge. Deadlock-freedom is proven on
the FULL 37-state model (verify_reachability_v4.py), not on this projection.

Out: fig_reachability_model_v4.{pdf,png} + reachability_model_v4.dot
"""
import json, os, sys, collections, subprocess, importlib.util

from paths import HERE, MODEL, SUITE

spec = importlib.util.spec_from_file_location("reach_v4", MODEL)
M = importlib.util.module_from_spec(spec)
_o = sys.stdout; sys.stdout = open(os.devnull, "w")
spec.loader.exec_module(M)
sys.stdout = _o

seen, edges, succ, is_final, name = M.seen, M.edges, M.succ, M.is_final, M.name
FINALS = {s for s in seen if is_final(s)}

# ---- recompute the checks here rather than trusting the model's own report ----------
sinks = [s for s in seen if not is_final(s) and not succ(s)]
def bwd(keep=lambda l: True):
    radj = collections.defaultdict(list)
    for a, b, l in edges:
        if keep(l): radj[b].append(a)
    d = {s: 0 for s in FINALS}; q = collections.deque(FINALS)
    while q:
        t = q.popleft()
        for s in radj[t]:
            if s not in d: d[s] = d[t] + 1; q.append(s)
    return d
d_all, d_gtd = bwd(), bwd(lambda l: "restore" not in l)
stuck = [s for s in seen if s not in d_all]
diam_opt = max((d_all[s] for s in seen if not is_final(s)), default=0)
diam_gtd = max((d_gtd[s] for s in seen if not is_final(s)), default=0)

# ---- which (e,b) projections the live run actually occupied -------------------------
RUN = json.load(open(SUITE))
run_states = set()
for r in RUN["rows"]:
    for st in r["trace"]:
        run_states |= {st["from"], st["to"]}
    run_states.add(r["terminal"])

# ---- the fault-free happy path, as edge labels -------------------------------------
HAPPY_OPS = {"lockEth", "mirrorBtcLock", "mirrorBtcRedeem", "R2 finalizeRedeem"}
happy_nodes, happy_edges = set(), set()
cur = M.INIT
happy_nodes.add(cur)
while True:
    nxt = [(t, l) for t, l in succ(cur) if l in HAPPY_OPS]
    if not nxt: break
    t, l = nxt[0]
    happy_edges.add((cur, t)); happy_nodes.add(t); cur = t

PROJ = lambda s: f"{s[0]}/{s[1]}"
pnodes = {}                      # (e,b) -> is_final
pedges = collections.defaultdict(set)
for st in seen:
    pnodes[PROJ(st)] = pnodes.get(PROJ(st), False) or is_final(st)
for a, b, lab in edges:
    if PROJ(a) != PROJ(b):       # self-loops under projection carry no information
        pedges[(PROJ(a), PROJ(b))].add(lab)
phappy_nodes = {PROJ(x) for x in happy_nodes}
phappy_edges = {(PROJ(a), PROJ(b)) for a, b in happy_edges}


def fill(s):
    e, b = s.split("/")
    if pnodes[s]:
        if e == "E4": return "#8ECFA4"      # swap completed
        if e == "E5": return "#9DC3E6"      # escrow returned
        return "#CFD6D8"                     # setup rejected
    if e == "ER" or b == "BR": return "#FCE3C0"   # transient hold
    if s in phappy_nodes: return "#E8F5EC"
    return "#FBFCFC"

GREEN, RED = '#1E8449', '#C0392B'
L = ['digraph R {', 'rankdir=LR; splines=true; overlap=false;',
     'nodesep=0.18; ranksep=0.5; margin=0;',
     'fontname="Helvetica-Bold"; fontsize=10;',
     'node [fontname="Helvetica-Bold", fontsize=9, fontcolor="black", style="filled",'
     ' penwidth=1.6, color="#2C3E50", margin="0.03,0.02", height=0.28];',
     'edge [fontname="Helvetica-Bold", arrowsize=0.7];']

TERMLAB = {"E4/B2": "swap\\ncompleted", "E5/B3": "both\\nrefunded",
           "E5/B0": "refunded,\\nBTC never locked", "ES/BS": "setup\\nrejected"}
BLAB = {"B0": "lock not\\nmirrored", "B1": "lock\\nmirrored", "B2": "redeem\\nmirrored",
        "B3": "refund\\nmirrored", "BR": "BTC reorg\\nhold"}
def nlabel(n):
    e, b = n.split("/")
    if pnodes[n]:
        return f'{n}\\n{TERMLAB.get(n, "")}'
    if e == "ER":
        return f'{n}\\nETH reorg hold'
    return f'{n}\\n{BLAB.get(b, "")}'

for n in sorted(pnodes):
    exercised = n in run_states
    shape = "doublecircle" if pnodes[n] else "box"
    style = "filled" if pnodes[n] else "filled,rounded"
    pen = 3.0 if exercised else 1.3           # heavy border = occupied in the live run
    L.append(f'"{n}" [label="{nlabel(n)}", shape={shape}, style="{style}", '
             f'fillcolor="{fill(n)}", penwidth={pen}];')

for (a, b), labs in sorted(pedges.items()):
    # A projected edge can carry SEVERAL distinct transitions (e.g. E0/B0 -> ES/BS is both
    # propose-reject and cancelAtE0). Showing only one silently mislabels the others, so
    # every label is drawn.
    lab = r"\n".join(sorted(labs))
    if (a, b) in phappy_edges:
        L.append(f'"{a}" -> "{b}" [label="{lab}", color="{GREEN}", fontcolor="black", '
                 f'style=solid, penwidth=3.6, fontsize=9];')
    else:
        L.append(f'"{a}" -> "{b}" [label="{lab}", color="{RED}", fontcolor="#7B241C", '
                 f'style=dotted, penwidth=1.9, fontsize=8];')

L += ['subgraph cluster_key {', 'label=""; style="rounded"; color="#AAAAAA"; margin=6; fontsize=9;',
      'k1[shape=point,width=0.01]; k2[shape=point,width=0.01];',
      f'k1->k2[label="happy path", color="{GREEN}", style=solid, penwidth=3.2, fontsize=9];',
      'k3[shape=point,width=0.01]; k4[shape=point,width=0.01];',
      f'k3->k4[label="recovery", color="{RED}", style=dotted, penwidth=1.1, fontsize=9];',
      'k5[shape=box, style="filled,rounded", fillcolor="#FBFCFC", penwidth=3.0,'
      ' label="occupied in the live run", fontsize=8.5];',
      'k6[shape=box, style="filled,rounded", fillcolor="#FBFCFC", penwidth=1.3,'
      ' label="model only", fontsize=8.5];', '}']
L.append(f'labelloc="t"; label="V4 product automaton  M_E x M_B  —  {len(seen)} reachable states, '
         f'{len(edges)} transitions, {len(sinks)} sinks, {len(stuck)} unable to reach a final; '
         f'recovery diameter {diam_gtd} (guaranteed; {diam_opt} if an orphaned block restores). '
         f'GREEN = fault-free path, RED DOTTED = recovery.";')
L.append('}')

dot = os.path.join(HERE, "reachability_model_v4.dot")
open(dot, "w").write("\n".join(L))
for ext in ("pdf", "png"):
    subprocess.run(["dot", f"-T{ext}"] + (["-Gdpi=170"] if ext == "png" else []) +
                   [dot, "-o", os.path.join(HERE, f"fig_reachability_model_v4.{ext}")], check=True)

print(f"states {len(seen)}  transitions {len(edges)}  sinks {len(sinks)}  "
      f"cannot-reach-final {len(stuck)}  diameter guaranteed {diam_gtd} / optimistic {diam_opt}")
print(f"projected nodes {len(pnodes)}  projected edges {len(pedges)}  occupied by run {len(run_states)}")
print("wrote fig_reachability_model_v4.{pdf,png}")
