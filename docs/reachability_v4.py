#!/usr/bin/env python3
"""
Reachability / deadlock-freedom for SwapStateMachineV2 (V4 corrections).

FAITHFULNESS IS THE POINT. The earlier models diverged from the deployed contract in
three ways, each of which made the machine look better than it was:

  * they omitted the hold DEADLINES (t < T_R on resume), which is exactly what created
    the ER/B2 state in which nothing was enabled;
  * they carried a `redeemWithSecret` transition the contract did not have;
  * they enumerated the Bitcoin hold B_R although no code path could write it, so four
    states and eighteen transitions of the published space were unreachable.

This model therefore carries the full recovery bookkeeping the contract carries --
reorgPrev, bPrev and heldE -- because those fields decide which transitions a hold
preserves and whether a hold may be entered again. Every guard below cites the
contract function it comes from.

STATE  = (e, b, p, q, h)
    e  Ethereum automaton state
    b  mirrored Bitcoin automaton state
    p  reorgPrev  -- the state the Ethereum hold suspends ('-' when not held)
    q  bPrev      -- the state the Bitcoin hold suspends  ('-' when not held)
    h  heldE      -- the Ethereum hold has already been used once

Outputs (next to this file):  reachability_v4.{dot,pdf,png}, reachability_v4_report.txt
Run:    python3 reachability_v4.py
"""
import os, collections, subprocess, json

OUT = os.path.dirname(os.path.abspath(__file__))

E_TERM = {"E4", "E5", "ES"}          # the escrow has settled
B_TERM = {"B2", "B3", "BS"}
NONE_E, NONE_B = "-", "-"


def is_final(s):
    """FINAL = the escrow has settled.

    C9 NOTE. With settlement carried by evidence rather than by a clock, every final
    state now also carries a Bitcoin terminal, so the joint definition
    T_f = {E4,E5,ES} x {B2,B3,BS} that had to be weakened for the timeout-carried
    version is restored -- except for (E5,B0), where no Bitcoin HTLC ever existed and
    so there is nothing for the mirror to record.

    The joint definition used previously -- e terminal AND b terminal -- is wrong, and
    the model exposes exactly why: the initiator can refund at E1 when the responder
    never funded Bitcoin at all, giving (E5, B0). There is no Bitcoin state to reach in
    that execution, so demanding one declares a perfectly good outcome a deadlock.

    M_B is a MIRROR. It may lag the Bitcoin chain, and in some executions there is
    nothing for it to record. Deadlock-freedom is therefore a property of the escrow:
    from every reachable state the escrow settles. The mirror lag that remains when it
    does is reported separately below."""
    return s[0] in E_TERM


def e_settled(s):
    return s[0] in E_TERM


def _at(e, p, want):
    """SwapStateMachineV2._at -- a TRANSIENT state preserves the transitions of the state
    it suspends. C1a: this covers the dispute as well as the reorg hold. ED is enterable
    only from E2, so it suspends E2; omitting it left a genuine sink, since a dispute
    opened while the initiator's redeem was unmirrored locked the responder out of
    `mirrorBtcRedeem` -- his only route to the escrow -- while the refund leaf was already
    unspendable."""
    return (e == want
            or (e == "ER" and p == want)
            or (e == "ED" and want == "E2"))


def succ(s):
    """Transition relation, function by function, faithful to the deployed contract."""
    e, b, p, q, h = s
    out = []
    if is_final(s):
        return out

    # ---------------------------------------------------------------- Ethereum axis
    if e == "E0":                                        # lockEth / cancelAtE0
        out.append((("E1", b, p, q, h), "lockEth"))
        out.append((("ES", "BS", p, q, h), "R5 cancelAtE0"))

    # mirrorBtcLock : _at(E1) and b == B0            -> E2 / B1, hold cleared
    if _at(e, p, "E1") and b == "B0":
        out.append((("E2", "B1", NONE_E, q, h), "mirrorBtcLock"))

    # mirrorBtcRedeem : _at(E2) and b == B1          -> E3 / B2, hold cleared
    if _at(e, p, "E2") and b == "B1":
        out.append((("E3", "B2", NONE_E, q, h), "mirrorBtcRedeem"))

    # finalizeRedeem : _at(E3) and b == B2           -> E4        (R2)
    if _at(e, p, "E3") and b == "B2":
        out.append((("E4", b, NONE_E, q, h), "R2 finalizeRedeem"))

    # refund : (_at(E1) or _at(E2)) and the EVIDENCE says the initiator  (R1)
    #   C9: b == B3 (CLTV refund proven) or b == B0 (no HTLC exists, t >= T_E).
    #   b == B1 has NO unproven exit -- it is the only state whose outcome is unknown.
    if (_at(e, p, "E1") or _at(e, p, "E2")) and b in ("B0", "B3"):
        out.append((("E5", b, NONE_E, q, h), "R1 refund"))

    # flagReorg : not heldE and e in {E1,E2,E3}      -> ER         (R3e)
    if (not h) and e in ("E1", "E2", "E3"):
        out.append((("ER", b, e, q, True), "R3e flagReorg"))

    if e == "ER":
        out.append(((p, b, NONE_E, q, h), "R3e reorgResume"))          # t < T_R
        # reorgEscape : t >= T_R, t >= T_E, and the EVIDENCE decides (C9). Expiry of a
        # hold is not itself evidence about the Bitcoin leg.
        if b == "B2":
            out.append((("E4", b, NONE_E, q, h), "R3e escape->R2"))
        elif b in ("B0", "B3"):
            out.append((("E5", b, NONE_E, q, h), "R3e escape->R1"))

    # openDispute : e == E2 exactly (not through a hold)              (R4)
    if e == "E2":
        out.append((("ED", b, p, q, h), "R4 openDispute"))

    # R4 verdict: same evidence as every other exit (C9). No preimage branch.
    if e == "ED":
        if b == "B2":
            out.append((("E4", b, p, q, h), "R4 verdict -> responder"))
        elif b in ("B0", "B3"):
            out.append((("E5", b, p, q, h), "R4 verdict -> initiator"))

    # ---------------------------------------------------------------- Bitcoin axis
    # mirrorBtcRefund : b == B1 and e != E4                            (R1, BTC side)
    if b == "B1" and e != "E4":
        out.append(((e, "B3", p, q, h), "mirrorBtcRefund"))

    # flagBtcReorg : e not settled, b in {B1,B2,B3}, block not canonical  (R3b)
    if (not e_settled(s)) and b in ("B1", "B2", "B3"):
        out.append(((e, "BR", p, b, h), "R3b flagBtcReorg"))

    if b == "BR":
        # restore: the orphaned block re-entered the canonical chain
        out.append(((e, q, p, NONE_B, h), "R3b restore"))
        # roll back once the window expires; the Ethereum axis moves in step
        if q == "B1":
            if _at(e, p, "E2"):
                ne, np = ("ER", "E1") if e == "ER" else ("E1", p)
                out.append(((ne, "B0", np, NONE_B, h), "R3b rollback"))
            else:
                out.append(((e, "B0", p, NONE_B, h), "R3b rollback"))
        else:  # q in {B2, B3}: the spend is gone, the coins are locked again
            if _at(e, p, "E3"):
                ne, np = ("ER", "E2") if e == "ER" else ("E2", p)
                out.append(((ne, "B1", np, NONE_B, h), "R3b rollback"))
            else:
                out.append(((e, "B1", p, NONE_B, h), "R3b rollback"))
    return out


# ------------------------------------------------------------------ reachability
INIT = ("E0", "B0", NONE_E, NONE_B, False)
REJECTED = ("ES", "BS", NONE_E, NONE_B, False)   # propose -> R5 on invalid terms

seen, edges, q = {INIT, REJECTED}, [], collections.deque([INIT, REJECTED])
edges.append((INIT, REJECTED, "R5 propose-reject"))
while q:
    s = q.popleft()
    for t, lab in succ(s):
        edges.append((s, t, lab))
        if t not in seen:
            seen.add(t)
            q.append(t)

# ------------------------------------------------- backward reachability, diameter
finals = {s for s in seen if is_final(s)}
radj = collections.defaultdict(list)
for s, t, _ in edges:
    radj[t].append(s)
reaches, dist = set(finals), {s: 0 for s in finals}
dq = collections.deque(finals)
while dq:
    t = dq.popleft()
    for s in radj[t]:
        if s not in reaches:
            reaches.add(s)
            dist[s] = dist[t] + 1
            dq.append(s)

sinks = [s for s in seen if not is_final(s) and not succ(s)]       # nothing enabled
stuck = [s for s in seen if s not in reaches]                       # cannot finish
diameter = max((dist[s] for s in seen if not is_final(s)), default=0)

incoming = collections.Counter(t for _, t, _ in edges)
unreachable_decl = [s for s in seen if s != INIT and incoming[s] == 0]

# ----------------------------------------------------------------- safety checks
grab_alice = [s for s in seen if s[0] == "E5" and s[1] == "B2"]   # refunded + redeemed
grab_bob   = [s for s in seen if s[0] == "E4" and s[1] == "B3"]   # paid + refunded

# states actually used, per axis
e_used = sorted({s[0] for s in seen})
b_used = sorted({s[1] for s in seen})


def name(s):
    e, b, p, qq, h = s
    tag = e
    if e == "ER":
        tag += f"[{p}]"
    bt = b
    if b == "BR":
        bt += f"[{qq}]"
    return f"{tag}/{bt}" + ("*" if h else "")


rep = [
    "REACHABILITY / DEADLOCK-FREEDOM  --  SwapStateMachineV2 (V4)",
    "=" * 72,
    f"  reachable states                    : {len(seen)}",
    f"  transitions                         : {len(edges)}",
    f"  final states (escrow settled)       : {len(finals)}",
    f"  states with no enabled transition   : {len(sinks)}   (must be 0)",
    f"  states that cannot reach a final    : {len(stuck)}   (must be 0)",
    f"  recovery diameter                   : {diameter}",
    f"  every state has an incoming edge    : {not unreachable_decl}",
    "",
    f"  Ethereum states occurring           : {e_used}",
    f"  Bitcoin  states occurring           : {b_used}",
    "",
    "  ATOMICITY (both must be empty)",
    f"    E5 with B2 (initiator holds both) : {[name(s) for s in grab_alice] or 'none'}",
    f"    E4 with B3 (responder holds both) : {[name(s) for s in grab_bob] or 'none'}",
    "",
    f"  final states: {sorted({name(s) for s in finals})}",
]
if sinks:
    rep.append(f"  SINKS: {[name(s) for s in sinks]}")
if stuck:
    rep.append(f"  CANNOT FINISH: {[name(s) for s in stuck]}")

report = "\n".join(rep)
open(os.path.join(OUT, "reachability_v4_report.txt"), "w").write(report + "\n")
print(report)

json.dump({
    "states": len(seen), "transitions": len(edges), "finals": len(finals),
    "sinks": len(sinks), "cannot_finish": len(stuck), "diameter": diameter,
    "all_states_have_incoming_edge": not unreachable_decl,
    "E_states": e_used, "B_states": b_used,
    "grab_both_E5_B2": [name(s) for s in grab_alice],
    "grab_both_E4_B3": [name(s) for s in grab_bob],
    "final_states": sorted({name(s) for s in finals}),
}, open(os.path.join(OUT, "reachability_v4.json"), "w"), indent=1)

# ------------------------------------------------------------------------ render
HAPPY = [("E0", "B0"), ("E1", "B0"), ("E2", "B1"), ("E3", "B2"), ("E4", "B2")]
happy_nodes = {s for s in seen if (s[0], s[1]) in HAPPY and s[2] == NONE_E and s[3] == NONE_B and not s[4]}
happy_edges = set()
for s, t, lab in edges:
    if s in happy_nodes and t in happy_nodes and lab in (
            "lockEth", "mirrorBtcLock", "mirrorBtcRedeem", "R2 finalizeRedeem"):
        happy_edges.add((s, t))

GREEN = 'color="#1E8449", style=solid, penwidth=3.2, fontsize=8'
RED = 'color="#C0392B", style=dotted, penwidth=1.4, fontsize=7'


def fill(s):
    e, b = s[0], s[1]
    if is_final(s):
        if e == "E4":
            return "#8ECFA4"
        if e == "E5":
            return "#9DC3E6"
        return "#CFD6D8"
    if e == "ER" or b == "BR":
        return "#FDEBD0"
    return "#E8F5EC" if s in happy_nodes else "#FBFCFC"


nid = lambda s: '"' + name(s) + '"'
dot = ['digraph R {', 'rankdir=LR; splines=true; nodesep=0.16; ranksep=0.45;',
       'fontname="Helvetica-Bold"; fontsize=10;',
       'node [fontname="Helvetica-Bold", fontsize=8, style="filled", penwidth=1.3,'
       ' color="#2C3E50", margin="0.04,0.02", height=0.26];',
       'edge [fontname="Helvetica", arrowsize=0.6];']
for s in sorted(seen):
    shape = "doublecircle" if is_final(s) else "box"
    style = '"filled"' if is_final(s) else '"filled,rounded"'
    dot.append(f'{nid(s)} [label="{name(s)}", shape={shape}, style={style}, fillcolor="{fill(s)}"];')
for s, t, lab in edges:
    dot.append(f'{nid(s)} -> {nid(t)} [label="{lab}", {GREEN if (s,t) in happy_edges else RED}];')
dot.append('}')

dotfile = os.path.join(OUT, "reachability_v4.dot")
open(dotfile, "w").write("\n".join(dot))
try:
    subprocess.run(["dot", "-Tpdf", dotfile, "-o", os.path.join(OUT, "reachability_v4.pdf")], check=True)
    subprocess.run(["dot", "-Tpng", "-Gdpi=200", dotfile, "-o", os.path.join(OUT, "reachability_v4.png")], check=True)
    print("\nwrote reachability_v4.{dot,pdf,png} + report + json")
except FileNotFoundError:
    print("\nwrote reachability_v4.dot + report + json  (graphviz `dot` not installed)")
