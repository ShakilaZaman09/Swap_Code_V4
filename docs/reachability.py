#!/usr/bin/env python3
"""
Reachability / deadlock-freedom for SwapStateMachineV2.

Builds the product automaton M_E x M_B (mirrored view of BTC, b = s.b), runs an
explicit-state reachability search from the initial joint state, verifies that
every reachable state reaches a terminal in T_f (deadlock-freedom, no sink),
computes the recovery diameter, enumerates simple paths, and renders a Graphviz
figure: GREEN solid = the unique fault-free happy path -> swap completed;
RED dotted = recovery/rollback R1-R5.

Faithful to SwapStateMachineV2.sol:
  * refund is GUARDED: e in {E1,E2}, t>=T_E, and b != B2. The b!=B2 guard makes the
    grab-both terminal E5/B2 UNREACHABLE (no incoming edge), so it never appears in
    the reachable set -- excluded structurally, not merely by timing.
  * refund is NOT allowed from E3 (once redeem is synced, the swap can only settle
    to E4 -- Bob paid).
  * single redeem route: mirrored syncRedeem (E2 -> E3) then finalizeRedeem
    (E3 -> E4). E4 is reachable only through E3 (no secret-only shortcut).
  * reorg resume target is faithful (contract: reorgPrev).

Outputs (next to this file): reachability.{pdf,png,dot} + reachability_report.txt
Run:    python3 reachability.py
Render: dot -Tpdf reachability.dot -o reachability.pdf
"""
import os, collections, subprocess

OUT = os.path.dirname(os.path.abspath(__file__))

E_TERM = {"E4", "E5", "ES"}; B_TERM = {"B0", "B2", "B3", "BS"}   # B0 = never funded, nothing outstanding
def is_term(s): e, b = s; return e in E_TERM and b in B_TERM
def e_live(e):  return e not in E_TERM

def succ(s):
    """Transition relation FAITHFUL to SwapStateMachineV2.sol.  Returns (dst, label) pairs.

    Faithfulness notes (each of these was wrong in the earlier model):
      * The mirrored Bitcoin axis does NOT move on its own. b is written only by the
        Ethereum transitions that write it: mirrorBtcLock (B0->B1, with E1->E2),
        mirrorBtcRedeem (B1->B2, with E2->E3), the R4 claim verdict (->B2), _reject
        (->BS, with ->ES), and mirrorBtcRefund (B1->B3) which is the ONLY transition
        that moves b alone.
      * reorgResume returns to s.reorgPrev, not to a state guessed from b. Because b is
        written together with e, reorgPrev is a FUNCTION of b: B0=>E1, B2=>E3, else E2.
      * There is no redeemWithSecret: the direct route was deleted from the contract, so
        the only ETH redeem route is mirrorBtcRedeem -> finalizeRedeem.
      * There is no BR hold: nothing in the contract can write one.
      * reorgEscape at b==B2 COMPLETES to E4 (R3->R2); without it ER/B2 is a dead end.
      * The R4 claim verdict is blocked once b==B3 (else Bob takes BTC and ETH).
    """
    e, b = s
    if is_term(s): return []
    out = []
    if e == "E0":
        out += [(("E1", b), "lockEth"), (("ES", "BS"), "R5 reject / cancelAtE0")]
    elif e == "E1":
        if b == "B0": out += [(("E2", "B1"), "mirrorBtcLock")]        # writes e AND b
        out += [(("ER", b), "R3 flagReorg")]
        if b != "B2": out += [(("E5", b), "R1 refund")]
    elif e == "E2":
        if b == "B1": out += [(("E3", "B2"), "mirrorBtcRedeem")]      # writes e AND b
        out += [(("ER", b), "R3 flagReorg"), (("ED", b), "R4 openDispute")]
        if b != "B2": out += [(("E5", b), "R1 refund")]
    elif e == "E3":
        out += [(("E4", b), "finalizeRedeem"), (("ER", b), "R3 flagReorg")]   # no refund from E3
    elif e == "ER":
        prev = "E1" if b == "B0" else ("E3" if b == "B2" else "E2")   # == s.reorgPrev
        out += [((prev, b), "R3 reorgResume")]
        if b == "B2": out += [(("E4", b), "R3->R2 escape")]           # settle, never strand
        else:         out += [(("E5", b), "R3->R1 escape")]
    elif e == "ED":
        if b != "B3": out += [(("E4", "B2"), "R4 verdict: claim")]    # guarded: no claim after refund
        out += [(("E5", b), "R4 verdict: refund")]
    if b == "B1":
        out += [((e, "B3"), "mirrorBtcRefund")]                       # the only b-only move
    return out

# ---------------- forward reachability ----------------
init = ("E0", "B0")
seen = {init}; edges = []; q = collections.deque([init])
while q:
    s = q.popleft()
    for t, lab in succ(s):
        edges.append((s, t, lab))
        if t not in seen: seen.add(t); q.append(t)

# ---------------- backward reachability + diameter ----------------
terms = {s for s in seen if is_term(s)}
radj = collections.defaultdict(list)
for s, t, _ in edges: radj[t].append(s)
reach_term = set(terms); dist = {s: 0 for s in terms}
q = collections.deque(terms)
while q:
    t = q.popleft()
    for s in radj[t]:
        if s not in reach_term: reach_term.add(s); dist[s] = dist[t] + 1; q.append(s)
diameter = max((dist[s] for s in seen if not is_term(s)), default=0)
stuck = [s for s in seen if s not in reach_term]

# ---------------- simple-path enumeration ----------------
FORWARD = {"lockEth", "mirrorBtcLock", "mirrorBtcRedeem", "finalizeRedeem"}
pathcount = collections.Counter(); happy = 0
def dfs(s, labs, visited):
    global happy
    if is_term(s):
        pathcount[s] += 1
        if s == ("E4", "B2") and set(labs) <= FORWARD: happy += 1
        return
    for t, lab in succ(s):
        if t in visited: continue
        dfs(t, labs + [lab], visited | {t})
dfs(init, [], {init})

rep = [f"SwapStateMachineV2: {len(seen)} reachable states, sinks={len(stuck)}, diameter k={diameter}",
       f"  terminals                       : {sorted('/'.join(t) for t in terms)}",
       f"  grab-both E5/B2 reachable       : {('E5','B2') in seen}  (False => structurally excluded)",
       f"  sinks (must be empty)           : {sorted('/'.join(s) for s in stuck) or 'none'}",
       f"  fault-free happy paths to E4/B2 : {happy}",
       f"  simple paths to terminals       : " + ", ".join(f"{a}/{b}={pathcount[(a,b)]}" for a, b in sorted(pathcount))]
open(os.path.join(OUT, "reachability_report.txt"), "w").write("\n".join(rep) + "\n")
print("\n".join(rep))

# ---------------- render ----------------
HAPPY_EDGES = {(("E0","B0"),("E1","B0")), (("E1","B0"),("E2","B1")),
               (("E2","B1"),("E3","B2")), (("E3","B2"),("E4","B2"))}
HAPPY_NODES = {("E0","B0"),("E1","B0"),("E2","B1"),("E3","B2"),("E4","B2")}
DIRECT_EDGES = set()   # single mirror route: no direct redeemWithSecret shortcut
GREEN  = 'color="#1E8449", style=solid,  penwidth=3.6, fontcolor="black", fontsize=9'
GREEND = 'color="#1E8449", style=dashed, penwidth=2.6, fontcolor="black", fontsize=9'
RED    = 'color="#C0392B", style=dotted, penwidth=1.9, fontcolor="black", fontsize=8'
def estyle(s, t):
    if (s, t) in HAPPY_EDGES:  return GREEN
    if (s, t) in DIRECT_EDGES: return GREEND
    return RED
def nodecol(s):
    e, b = s
    if is_term(s):
        if e == "E4" and b == "B2": return "#8ECFA4"   # completed
        if e == "E5" and b == "B3": return "#9DC3E6"   # both refunded
        return "#CFD6D8"                                # aborted / rejected
    return "#E8F5EC" if s in HAPPY_NODES else "#FBFCFC"
def nid(s): return f'"{s[0]}/{s[1]}"'
TERMLAB = {("E4","B2"):"swap\\ncompleted", ("E5","B3"):"both\\nrefunded",
           ("E5","B0"):"refunded,\\nBTC never locked",
           ("E5","BS"):"refund/\\nreject", ("ES","BS"):"setup\\nrejected"}
BLAB = {"B0":"lock not\\nmirrored", "B1":"lock\\nmirrored", "B2":"redeem\\nmirrored"}
def nlabel(s):
    e, b = s
    if is_term(s): return f'{e}/{b}\\n{TERMLAB.get(s,"")}'
    return f'{e} / {b}\\n{BLAB[b]}' if b in BLAB else f'{e} / {b}'
title = ("Deadlock-freedom of  M_E x M_B  (SwapStateMachineV2):  GREEN solid = fault-free happy path; "
         "RED dotted = recovery/rollback (R1-R5).  All " +
         str(len(seen)) + " reachable states reach a terminal (no sink), recovery <= k=" + str(diameter) +
         ".  The grab-both terminal E5/B2 is unreachable (removed by the b!=B2 refund guard).  "
         "M_B = mirrored view of BTC.")
dot = ['digraph R {', 'rankdir=LR; splines=true; overlap=false;',
       'nodesep=0.18; ranksep=0.5; margin=0;',
       'fontname="Helvetica-Bold"; fontsize=10;',
       'node [fontname="Helvetica-Bold", fontsize=9, fontcolor="black", style="filled", penwidth=1.6, color="#2C3E50", margin="0.03,0.02", height=0.28];',
       'edge [fontname="Helvetica-Bold", arrowsize=0.7];']
for s in sorted(seen):
    if is_term(s):
        dot.append(f'{nid(s)} [label="{nlabel(s)}", shape=doublecircle, fillcolor="{nodecol(s)}"];')
    else:
        dot.append(f'{nid(s)} [label="{nlabel(s)}", shape=box, style="filled,rounded", fillcolor="{nodecol(s)}"];')
# edges that read better as free-routed arcs (long jumps across the layout)
ARC = {(("E2","B1"),("E5","B1"))}
for s, t, lab in edges:
    extra = ', constraint=false' if (s, t) in ARC else ''
    dot.append(f'{nid(s)} -> {nid(t)} [label="{lab}", {estyle(s,t)}{extra}];')
dot += ['subgraph cluster_legend { label=""; fontsize=8; style="rounded"; color="#AAAAAA"; margin=4;',
        f'k1[shape=point,width=0.01]; k2[shape=point,width=0.01]; k1->k2[label="happy path", {GREEN}];',
        f'k3[shape=point,width=0.01]; k4[shape=point,width=0.01]; k3->k4[label="recovery", {RED}]; }}']
dot.append("}")
dotfile = os.path.join(OUT, "reachability.dot")
open(dotfile, "w").write("\n".join(dot))
subprocess.run(["dot", "-Tpdf", dotfile, "-o", os.path.join(OUT, "reachability.pdf")], check=True)
subprocess.run(["dot", "-Tpng", "-Gdpi=240", dotfile, "-o", os.path.join(OUT, "reachability.png")], check=True)
print("wrote reachability.{pdf,png,dot} + reachability_report.txt")
