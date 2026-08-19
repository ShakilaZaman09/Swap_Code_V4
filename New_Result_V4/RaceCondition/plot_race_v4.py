#!/usr/bin/env python3
"""
Race-condition figure for SwapStateMachineV2 (V4).

Every pair below is driven as GENUINE SAME-BLOCK CONTENTION: automine is switched off,
both conflicting transactions enter the mempool, then one block is mined containing
both, so the loser is included and reverted -- which is what the compare-and-set
argument predicts. Each pair is run in BOTH intra-block orderings, which is the
confluence experiment: a race may change WHICH fair terminal is reached, never WHETHER
it is fair.

  rho_1  refund            | finalizeRedeem      serialization within a ledger
  rho_2  finalizeRedeem    | finalizeRedeem      double settle
  rho_3  mirrorBtcRedeem   | refund at T_E       the boundary sliver
  rho_4  grab-both probe                          (A5) honoured vs violated
  rho_5  flagBtcReorg      | finalizeRedeem      reorganisation
  rho_6  finalizeRedeem    front-run by a third party

Inputs : race_matrix_v4.json
Outputs: figR_race_v4.{pdf,png}
Run    : python3 plot_race_v4.py
"""
import json, os, collections
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch

HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(os.path.join(HERE, "race_matrix_v4.json")))
S = d["summary"]["race"]
rows = d["rows"]

OK, BAD, MUTE, ACC, WARN = "#1E8449", "#C0392B", "#8899A6", "#2C6FA6", "#D68910"

CLASSES = sorted(S["byClass"])
LABEL = {c: r"$\rho_%s$" % c.split("_")[1] for c in
         ("rho_1", "rho_2", "rho_3", "rho_4", "rho_5", "rho_6")}
DESC = ["refund | finalize", "double settle", "boundary sliver",
        "grab-both probe", "reorganisation", "front-run"]

fig, ax = plt.subplots(1, 3, figsize=(12.2, 3.6))

# ---- (a) contended runs vs violations, per class -----------------------------------
runs = [S["byClass"][c]["runs"] for c in CLASSES]
viol = [S["byClass"][c]["violations"] for c in CLASSES]
x = list(range(len(CLASSES)))
ax[0].bar([i - 0.19 for i in x], runs, width=0.38, color=MUTE,
          edgecolor="black", linewidth=0.6, label="contended runs")
ax[0].bar([i + 0.19 for i in x], viol, width=0.38, color=BAD,
          edgecolor="black", linewidth=0.6, label="atomicity violations")
for i, (r, v) in enumerate(zip(runs, viol)):
    ax[0].text(i - 0.19, r + 0.15, str(r), ha="center", va="bottom", fontsize=8)
    ax[0].text(i + 0.19, v + 0.15, str(v), ha="center", va="bottom", fontsize=8,
               fontweight="bold", color=OK if v == 0 else BAD)
ax[0].set_xticks(x)
ax[0].set_xticklabels([LABEL[c] for c in CLASSES], fontsize=9)
for i, dsc in enumerate(DESC):
    ax[0].text(i, -max(runs) * 0.115, dsc, ha="center", va="top", fontsize=6, rotation=30)
ax[0].set_ylabel("count")
ax[0].set_ylim(0, max(runs) * 1.3)
ax[0].tick_params(axis='x', pad=2)
ax[0].set_title(f"(a) {S['rows']} same-block races, {S['violations']} violations",
                fontsize=10, fontweight="bold")
ax[0].legend(fontsize=7.5, framealpha=0.9)
ax[0].grid(axis="y", alpha=0.25, linewidth=0.6)
ax[0].set_axisbelow(True)

# ---- (b) confluence: does intra-block order change the terminal? -------------------
byorder = collections.defaultdict(lambda: collections.defaultdict(set))
for r in rows:
    byorder[r["rho"]][bool(r["aFirst"])].add(r["terminal"])
same, diff = [], []
for c in CLASSES:
    a, b = byorder[c][True], byorder[c][False]
    (same if a == b else diff).append(c)
ax[1].bar(["order-independent\nterminal", "order-dependent\nterminal"],
          [len(same), len(diff)], color=[OK, WARN], width=0.5,
          edgecolor="black", linewidth=0.6)
for i, v in enumerate([len(same), len(diff)]):
    ax[1].text(i, v + 0.06, str(v), ha="center", va="bottom", fontsize=10, fontweight="bold")
ax[1].set_ylabel("race classes")
ax[1].set_ylim(0, len(CLASSES) + 1)
ax[1].set_title("(b) Confluence over both orderings", fontsize=10, fontweight="bold")
ax[1].grid(axis="y", alpha=0.25, linewidth=0.6)
ax[1].set_axisbelow(True)
ax[1].text(0.5, len(CLASSES) * 0.72,
           "a race may change WHICH\nfair terminal is reached,\nnever WHETHER it is fair",
           ha="center", fontsize=7.5, style="italic")

# ---- (c) terminals reached under contention ---------------------------------------
term = collections.Counter(r["terminal"] for r in rows)
order = sorted(term, key=lambda k: -term[k])
vals = [term[k] for k in order]
cols = [OK if k.startswith("E4") else (ACC if k.startswith("E5") else MUTE) for k in order]
bars = ax[2].bar(order, vals, color=cols, width=0.55, edgecolor="black", linewidth=0.6)
for bar, v in zip(bars, vals):
    ax[2].text(bar.get_x() + bar.get_width() / 2, v + 0.2, str(v),
               ha="center", va="bottom", fontsize=8)
ax[2].set_ylabel(f"races  (n = {S['rows']})")
ax[2].set_title("(c) Terminals reached under contention", fontsize=10, fontweight="bold")
ax[2].grid(axis="y", alpha=0.25, linewidth=0.6)
ax[2].set_axisbelow(True)
ax[2].legend(handles=[Patch(facecolor=OK, edgecolor="black", label="settled to responder"),
                      Patch(facecolor=ACC, edgecolor="black", label="settled to initiator"),
                      Patch(facecolor=MUTE, edgecolor="black", label="awaiting evidence")],
             fontsize=7, framealpha=0.9)

fig.suptitle(
    "Race freedom under genuine same-block contention — SwapStateMachineV2 (V4).  "
    f"{S['rows']} races over {len(CLASSES)} conflict classes, each in both intra-block "
    "orderings; the loser is included and reverted.",
    fontsize=9, y=1.02)
fig.tight_layout()
for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"figR_race_v4.{ext}"), dpi=200, bbox_inches="tight")

print("wrote figR_race_v4.pdf / .png")
print(f"  races        : {S['rows']}  violations: {S['violations']}")
print(f"  order-indep. : {len(same)}/{len(CLASSES)} classes")
print(f"  terminals    : {dict(term)}")
