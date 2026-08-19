#!/usr/bin/env python3
"""
Traditional state-machine diagrams for SwapStateMachineV2, one per leg.

Each state is a labelled node (E0, B0, ...); each transition is an arrow carrying
its trigger, guard, and effect in the classic  event [guard] / action  style.
Initial state marked with a start arrow; terminals drawn as double circles.

Outputs (next to this file):
  fsm_ethereum.{pdf,png,dot}   -- M_E
  fsm_bitcoin.{pdf,png,dot}    -- M_B
Run:  python3 state_machines.py
"""
import os, subprocess
OUT = os.path.dirname(os.path.abspath(__file__))

# fill colours by role
SUCCESS = "#8ECFA4"; REFUND = "#9DC3E6"; REJECT = "#CFD6D8"
TRANSIENT = "#FCE3C0"; ACTIVE = "#EAF2FB"; PLAIN = "#FBFCFC"

def render(name, title, states, init, edges):
    """states: {id: (label, shape, fill)} ; edges: [(src,dst,trigger)]"""
    L = ['digraph M {', 'rankdir=LR; splines=true; overlap=false;',
         'nodesep=0.45; ranksep=0.85; labelloc="t"; fontname="Helvetica-Bold"; fontsize=14;',
         f'label="{title}";',
         'node [fontname="Helvetica-Bold", fontsize=12, style="filled", color="#2C3E50", penwidth=1.6];',
         'edge [fontname="Helvetica", fontsize=9.5, color="#34495E", penwidth=1.4];']
    # start marker
    L.append('__start [shape=point, width=0.10, color="#2C3E50"];')
    L.append(f'__start -> "{init}" [label="start", fontsize=9];')
    for sid, (lab, shape, fill) in states.items():
        L.append(f'"{sid}" [label="{lab}", shape={shape}, fillcolor="{fill}"];')
    for s, d, trig in edges:
        L.append(f'"{s}" -> "{d}" [label="{trig}"];')
    L.append('}')
    dot = os.path.join(OUT, f"{name}.dot"); open(dot, "w").write("\n".join(L))
    subprocess.run(["dot", "-Tpdf", dot, "-o", os.path.join(OUT, f"{name}.pdf")], check=True)
    subprocess.run(["dot", "-Tpng", "-Gdpi=220", dot, "-o", os.path.join(OUT, f"{name}.png")], check=True)
    print(f"wrote {name}.{{pdf,png,dot}}")

# =====================================================================  M_E
# Happy path (E0 -> E1 -> E2 -> E3 -> E4) plus the timeout refund (-> E5).
E_states = {
    "E0": ("E0\\nProposed",            "ellipse",      ACTIVE),
    "E1": ("E1\\nETH Locked",          "ellipse",      ACTIVE),
    "E2": ("E2\\nBTC-Lock Mirrored",   "ellipse",      ACTIVE),
    "E3": ("E3\\nBTC-Redeem Mirrored", "ellipse",      ACTIVE),
    "E4": ("E4\\nRedeemed",            "doublecircle", SUCCESS),
    "E5": ("E5\\nRefunded",            "doublecircle", REFUND),
}
E_edges = [
    ("E0", "E1", "lockEth() / escrow v_E"),
    ("E1", "E2", "mirrorBtcLock()  [SPV proof, H,v_B,T_B match] / record BTC lock"),
    ("E2", "E3", "mirrorBtcRedeem(x)  [SPV proof, sha256(x)=H] / sync secret"),
    ("E3", "E4", "finalizeRedeem() / pay Bob"),
    ("E1", "E5", "refund()  [t>=T_E] / refund Alice (timeout)"),
    ("E2", "E5", "refund()  [t>=T_E] / refund Alice (timeout)"),
]
render("fsm_ethereum",
       "Ethereum automaton  M_E  (happy path + timeout refund)   event [guard] / action",
       E_states, "E0", E_edges)

# =====================================================================  M_B
# Happy path (B0 -> B1 -> B2) plus the timeout refund (-> B3).
B_states = {
    "B0": ("B0\\nProposed",     "ellipse",      ACTIVE),
    "B1": ("B1\\nBTC Locked",   "ellipse",      ACTIVE),
    "B2": ("B2\\nBTC Redeemed", "doublecircle", SUCCESS),
    "B3": ("B3\\nBTC Refunded", "doublecircle", REFUND),
}
B_edges = [
    ("B0", "B1", "fund P2WSH HTLC + OP_RETURN  [ETH lock verified] / lock v_B under H"),
    ("B1", "B2", "spend redeem-leaf  OP_IF(x)  [sha256(x)=H] / Alice claims BTC, reveals x"),
    ("B1", "B3", "spend refund-leaf  OP_ELSE+CLTV  [t>=T_B] / Bob refunds BTC (timeout)"),
]
render("fsm_bitcoin",
       "Bitcoin automaton  M_B  (happy path + timeout refund)   event [guard] / action",
       B_states, "B0", B_edges)
