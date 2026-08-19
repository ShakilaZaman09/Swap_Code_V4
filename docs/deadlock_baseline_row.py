#!/usr/bin/env python3
"""
Motivation figure (LONG-ROW variant) for SwapStateMachineV2: the ROLLBACK-FREE
baseline, two lanes, faithful to contracts/SwapStateMachineV2.sol.

  E-lane (Ethereum contract calls):
      E0 --lockEth--> E1 --mirrorBtcLock--> E2 --mirrorBtcRedeem--> E3 --finalizeRedeem--> E4
      and the DIRECT 1-tx route  E2 --redeemWithSecret--> E4  (dashed), exactly the two
      redeem routes drawn in the reachability graph.
  B-lane (Bitcoin actions):
      B0 --BTC lock--> B1 --BTC redeem--> B2

mirrorBtcLock imports the BTC lock into Ethereum (e:E1->E2, b:B0->B1); the BTC redeem's
secret reaches Ethereum and is consumed by mirrorBtcRedeem (mirrored route) or directly by
redeemWithSecret (direct route). WITHOUT the R1-R5 rollback layer there is no recovery edge,
so each live base state is STUCK -- shown by a red self-loop ON THE STATE carrying the
stranded funds + the condition IDs of the deadlock catalog. 25 of the 28 conditions land on
these base states; the other 3 (D-ER.1, D-ED.1, D-BR.1) presuppose the recovery states the
rollback layer introduces, so they do not appear here. E4/B2 is the only terminal.
The passive ETH->BTC OP_RETURN is embedded in the BTC lock (off B1).
Pinned positions, neato -n; no title / legend.

Output: paper/figures/fig_deadlock_baseline_row.{pdf,png}
"""
import os, subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "paper", "figures"); os.makedirs(OUT, exist_ok=True)

GREEN  = 'color="#1E8449", style=solid,  penwidth=2.6, fontcolor="black",   fontsize=9'
GREEND = 'color="#1E8449", style=dashed, penwidth=2.4, fontcolor="black",   fontsize=9'
TEAL   = 'color="#12876A", style=dotted, penwidth=1.6, fontcolor="#0E6B54", fontsize=8'
STUCK  = 'color="#C0392B", style=solid,  penwidth=2.6, fontcolor="#B03A2E", fontsize=8'

POS = {
    "E0": (0, 470),   "E1": (850, 470),  "E2": (1700, 470),  "E3": (2550, 470),  "E4": (3450, 470),
    "B0": (850, 40),  "B1": (1700, 40),  "B2": (2550, 40),
    "OPRET": (1130, 250),
}
ELAB = {"E0":"E0\\nproposed", "E1":"E1\\nETH locked", "E2":"E2\\nBTC-lock mirrored",
        "E3":"E3\\nBTC-redeem mirrored", "E4":"E4 / B2\\ncompleted"}
BLAB = {"B0":"B0\\nproposed", "B1":"B1\\nBTC locked", "B2":"B2\\nBTC redeemed"}
FWD_E = [("E1","E2","mirrorBtcLock"),
         ("E2","E3","mirrorBtcRedeem"), ("E3","E4","finalizeRedeem")]
FWD_B = [("B0","B1","BTC lock"), ("B1","B2","BTC redeem")]
# state : (stuck self-loop label = stranded funds + condition IDs, port)
SLOOP = {
    "E0": ("stuck: setup never\\ncompletes [D-E0.1..4]", "n"),
    "E1": ("stuck: ETH locked, no refund\\n(Alice stranded) [D-E1.1..6]", "n"),
    "E2": ("stuck: both legs locked\\n(ETH+BTC) [D-E2.1..4]", "n"),
    "E3": ("stuck: redeem never\\nfinalized [D-E3.1..2]", "n"),
    "B0": ("stuck: setup never\\ncompletes [D-B0.1..3]", "s"),
    "B1": ("stuck: BTC locked, no refund\\n(Bob stranded) [D-B1.1..4]", "s"),
    "B2": ("stuck: secret never\\nrelayed [D-B2.1..2]", "s"),
}

def pos(n): x, y = POS[n]; return f'pos="{x},{y}!"'

dot = ['digraph D {', 'splines=line; overlap=false; outputorder=nodesfirst;',
       'node [fontname="Helvetica-Bold", fontsize=9, style="filled", penwidth=1.6, margin="0.05,0.03"];',
       'edge [fontname="Helvetica-Bold", arrowsize=1.0];']

# state nodes: E4/B2 green terminal (small); every other base state is a red-bordered trap
for n, lab in {**ELAB, **BLAB}.items():
    if n == "E4":
        dot.append(f'"{n}" [{pos(n)}, label="{lab}", shape=doublecircle, fixedsize=true, width=0.95, '
                   f'height=0.95, fontsize=8, color="#1E8449", fillcolor="#8ECFA4"];')
    else:
        dot.append(f'"{n}" [{pos(n)}, label="{lab}", shape=box, style="filled,rounded", '
                   'fixedsize=true, width=1.75, height=0.75, color="#C0392B", fillcolor="#FDEDEC"];')

# passive ETH->BTC OP_RETURN note (gold), inside the figure
dot.append(f'"OPRET" [{pos("OPRET")}, label="OP_RETURN (Bitcoin):\\nETH stateHash, embedded in\\nthe BTC-lock tx -- passive,\\naudit only, no deadlock", '
           'shape=note, style=filled, fillcolor="#FCF3CF", color="#B9770E", penwidth=1.4, fontcolor="#7E5109", fontsize=8];')

# forward (happy) edges -- green solid, UNLABELLED (labels are placed as boxes below,
# because neato -n does not lay out edge-label virtual nodes reliably)
for s, t, lab in FWD_E + FWD_B:
    dot.append(f'"{s}" -> "{t}" [{GREEN}];')
dot.append(f'"E0" -> "E1" [{GREEN}];')

# each forward-transition label floats just ABOVE its arrow (transparent, no box), at the
# gap midpoint -- the arrow stays a continuous straight line beneath it
FWD_LABELS = [
    ("lockEth",         425, 520),   # E0->E1
    ("mirrorBtcLock",  1275, 520),   # E1->E2
    ("mirrorBtcRedeem",2125, 520),   # E2->E3
    ("finalizeRedeem", 3000, 520),   # E3->E4
    ("BTC lock",       1275,  95),   # B0->B1
    ("BTC redeem",     2125,  95),   # B1->B2
]
for i, (lab, x, y) in enumerate(FWD_LABELS):
    dot.append(f'"FL{i}" [pos="{x},{y}!", shape=box, style=filled, color="white", '
               f'fillcolor="white", margin="0.02,0.02", label="{lab}", '
               'fontname="Helvetica-Bold", fontsize=9, fontcolor="black"];')


# BTC->ETH mirror links (teal): the BTC lock is imported (B1->E2) and the redeem's secret
# reaches Ethereum for mirrorBtcRedeem / redeemWithSecret (B2->E3)
dot.append(f'"B1" -> "E2" [label="", {TEAL}, constraint=false, arrowhead=open];')
dot.append(f'"B2" -> "E3" [label="", {TEAL}, constraint=false, arrowhead=open];')
dot.append('"SECRET" [pos="2650,250!", shape=box, style=filled, color="white", fillcolor="white", '
           'margin="0.02,0.01", label="secret", fontname="Helvetica-Bold", fontsize=8, fontcolor="#0E6B54"];')
# passive OP_RETURN edge off the BTC lock, with a floating label
dot.append('"B1" -> "OPRET" [label="", color="#B9770E", style=dotted, penwidth=1.5, arrowhead=open];')
dot.append('"EMBED" [pos="1440,150!", shape=box, style=filled, color="white", fillcolor="white", '
           'margin="0.02,0.01", label="embed ETH stateHash (passive)", '
           'fontname="Helvetica-Bold", fontsize=7, fontcolor="#B9770E"];')

# STUCK self-loop ON each live base state (E-lane above, B-lane below -> no overlaps)
for st, (lab, port) in SLOOP.items():
    dot.append(f'"{st}":{port} -> "{st}":{port} [label="{lab}", {STUCK}];')

dot.append("}")

dotfile = os.path.join(OUT, "fig_deadlock_baseline_row.dot")
open(dotfile, "w").write("\n".join(dot))
subprocess.run(["neato", "-n", "-Tpdf", dotfile, "-o", os.path.join(OUT, "fig_deadlock_baseline_row.pdf")], check=True)
subprocess.run(["neato", "-n", "-Gdpi=240", "-Tpng", dotfile, "-o", os.path.join(OUT, "fig_deadlock_baseline_row.png")], check=True)
print("wrote paper/figures/fig_deadlock_baseline_row.{pdf,png}")
