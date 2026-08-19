#!/usr/bin/env python3
"""
Race-freedom figure for SwapStateMachineV2: the grab-both terminal E5/B2 is
structurally UNREACHABLE. Once the BTC redeem is reflected on-chain (b=B2), the
guard require(s.b != B2) plus the ban on refund from E3 delete exactly the four
edges {E2,E3,E_D,E_R}/B2 -> E5/B2 (Thm. atomicity); every such state instead
settles to success E4/B2. So a refund-vs-redeem race can only change WHICH fair
terminal is reached, never WHETHER it is fair.

Output: paper/figures/fig_race_guard.{pdf,png}
"""
import os, subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "paper", "figures"); os.makedirs(OUT, exist_ok=True)

dot = [
    'digraph G {',
    'rankdir=LR; nodesep=0.5; ranksep=1.5; outputorder=nodesfirst;',
    'node [fontname="Helvetica-Bold", fontsize=10, penwidth=1.7, margin="0.10,0.06"];',
    'edge [fontname="Helvetica-Bold", fontsize=9, penwidth=2.3, arrowsize=0.9];',
    # contested b=B2 states (grouped)
    '"C" [label="b = B2 states\\n{E2, E3, ED, ER} / B2\\n(BTC redeem reflected)", '
    'shape=box, style="filled,rounded", fillcolor="#FDEDEC", color="#C0392B"];',
    # success terminal
    '"E4" [label="E4 / B2\\nsuccess", shape=doublecircle, style=filled, '
    'fillcolor="#8ECFA4", color="#1E8449", fontsize=10];',
    # grab-both terminal, unreachable
    '"E5" [label="E5 / B2\\ngrab-both\\n(UNREACHABLE)", shape=doublecircle, '
    'style="filled,dashed", fillcolor="#ECECEC", color="#909497", fontcolor="#5D6D7E", fontsize=9];',
    # allowed: redeem/finalize/verdict/resume -> success (green solid)
    '"C" -> "E4" [color="#1E8449", label="redeem / finalize / verdict\\n(secret public)", fontcolor="#1E8449"];',
    # blocked: refund / R3-escape -> grab-both, deleted by the guard (red dashed, tee head)
    '"C" -> "E5" [color="#C0392B", style=dashed, arrowhead=tee, '
    'label="refund / R3-escape\\nDELETED by require(s.b != B2)", fontcolor="#C0392B"];',
    '}',
]
dotfile = os.path.join(OUT, "fig_race_guard.dot")
open(dotfile, "w").write("\n".join(dot))
subprocess.run(["dot", "-Tpdf", dotfile, "-o", os.path.join(OUT, "fig_race_guard.pdf")], check=True)
subprocess.run(["dot", "-Gdpi=240", "-Tpng", dotfile, "-o", os.path.join(OUT, "fig_race_guard.png")], check=True)
print("wrote paper/figures/fig_race_guard.{pdf,png}")
