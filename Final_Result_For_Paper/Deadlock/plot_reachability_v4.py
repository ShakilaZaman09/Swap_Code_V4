#!/usr/bin/env python3
"""
EMPIRICAL reachability graph for the V4 deadlock suite.

Every node and every edge here was OBSERVED on a live Hardhat EVM + Bitcoin Core regtest
(scripts/deadlockV4Suite.ts -> deadlock_suite_v4.json). Nodes are the joint states the
runs actually occupied; edges are the transitions the contract actually took, labelled
with the recovery primitive that caused them. This is not a model rendering: if a state
had no exit the graph would show a sink, and the backward search below would report it.

Deadlock-freedom is checked here, not assumed: a backward BFS from the terminals must
reach every node, and the longest such distance is the measured recovery diameter.

Out: fig_reachability_v4.{pdf,png} + reachability_v4_report.txt
"""
import json, os, collections, subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "deadlock_suite_v4.json")))
rows, summary = D["rows"], D["summary"]

TERMINAL_E = {"E4", "E5", "ES"}
def is_terminal(n): return n.split("/")[0] in TERMINAL_E

# ---- collect the observed graph -----------------------------------------------------
edges = collections.OrderedDict()          # (src,dst) -> {prims}, insertion-ordered
nodes = collections.OrderedDict()
entry = collections.Counter()              # which node each condition started in
for r in rows:
    tr = r.get("trace", [])
    if tr:
        entry[tr[0]["from"]] += 1
    else:                                  # rejected at setup: begins already terminal
        entry[r["terminal"]] += 1
    for st in tr:
        a, b = st["from"], st["to"]
        nodes.setdefault(a, 0); nodes.setdefault(b, 0)
        edges.setdefault((a, b), set()).add(st["op"].split(":")[0])
    nodes.setdefault(r["terminal"], 0)
for n in entry:
    nodes.setdefault(n, 0)

# ---- deadlock check: every node must reach a terminal --------------------------------
radj = collections.defaultdict(list)
for (a, b) in edges:
    radj[b].append(a)
terms = [n for n in nodes if is_terminal(n)]
dist = {t: 0 for t in terms}
q = collections.deque(terms)
while q:
    x = q.popleft()
    for y in radj[x]:
        if y not in dist:
            dist[y] = dist[x] + 1
            q.append(y)
sinks = [n for n in nodes if n not in dist]
diameter = max(dist.values()) if dist else 0

report = [
    f"V4 deadlock suite — EMPIRICAL reachability over {len(rows)} conditions",
    f"  observed states                 : {len(nodes)}",
    f"  observed transitions            : {len(edges)}",
    f"  terminals                       : {sorted(terms)}",
    f"  states with NO path to terminal : {sorted(sinks) or 'none'}   <- must be none",
    f"  measured recovery diameter      : {diameter}",
    f"  conditions resolved             : {summary['resolved']}/{summary['conditions']}",
    f"  value conserved                 : {summary['conserved']}/{summary['conditions']}",
]
open(os.path.join(HERE, "reachability_v4_report.txt"), "w").write("\n".join(report) + "\n")
print("\n".join(report))

# ---- render --------------------------------------------------------------------------
PCOL = {"R1": "#1B5FA6", "R2": "#1E8449", "R3b": "#C0392B",
        "R3e": "#E1A730", "R4": "#7D3C98", "R5": "#E67E22"}
HAPPY = {"E4/B2"}

def fill(n):
    if n == "E4/B2": return "#8ECFA4"          # swap completed
    if n.startswith("E5"): return "#9DC3E6"    # escrow returned
    if n.startswith("ES"): return "#CFD6D8"    # setup rejected
    if "BR" in n or n.startswith("ER"): return "#FCE3C0"   # transient hold
    return "#EAF2FB"

L = ['digraph R {', 'rankdir=LR; splines=true; overlap=false;',
     'nodesep=0.30; ranksep=0.75; margin=0;',
     'fontname="Helvetica-Bold"; fontsize=11;',
     'node [fontname="Helvetica-Bold", fontsize=10, style="filled", penwidth=1.6,'
     ' color="#2C3E50", shape=box, margin="0.08,0.05"];',
     'edge [fontname="Helvetica-Bold", fontsize=8, arrowsize=0.75, penwidth=1.5];']
for n in nodes:
    shape = "doublecircle" if is_terminal(n) else "box"
    style = "filled" if is_terminal(n) else "filled,rounded"
    lab = n + (f"\\n({entry[n]} cond.)" if entry[n] else "")
    L.append(f'"{n}" [label="{lab}", shape={shape}, style="{style}", fillcolor="{fill(n)}"];')
for (a, b), prims in edges.items():
    p = sorted(prims)[0]
    L.append(f'"{a}" -> "{b}" [label="{"/".join(sorted(prims))}", color="{PCOL.get(p, "#555")}", '
             f'fontcolor="{PCOL.get(p, "#555")}"];')
L.append('subgraph cluster_key { label="every observed state reaches a terminal"; '
         'fontsize=9; style="rounded"; color="#AAAAAA"; margin=6;')
L.append(f'k [shape=plaintext, style="", label="{len(nodes)} states, {len(edges)} transitions, '
         f'diameter {diameter}, sinks {len(sinks)}"]; }}')
L.append('}')

dot = os.path.join(HERE, "reachability_v4.dot")
open(dot, "w").write("\n".join(L))
for ext in ("pdf", "png"):
    subprocess.run(["dot", f"-T{ext}"] + (["-Gdpi=220"] if ext == "png" else []) +
                   [dot, "-o", os.path.join(HERE, f"fig_reachability_v4.{ext}")], check=True)
print(f"\nwrote fig_reachability_v4.{{pdf,png}} + reachability_v4_report.txt")
