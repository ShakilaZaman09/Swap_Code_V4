#!/usr/bin/env python3
"""
Three-panel compact race figure: correctness (a,b) plus the cost of contention (c).

Panels (a) and (b) are the two panels of fig_race_matrix_compact, unchanged in content;
panel (c) is panel (b) of fig_concurrency_v4, restyled to the compact figure's type sizes.
Together they answer the two questions a reviewer asks in sequence: does mutual exclusion
hold, and what does it cost.

  (a) audited properties per race class  — rho_1..rho_6 x property, measured percentages
  (b) rho_2 Bitcoin double-spend         — one HTLC output, both leaves broadcast
  (c) attacker cost under contention     — k attackers racing ONE settlement in one block

In: race_matrix.json, concurrency_v4.json   Out: fig_race_matrix_compact3.{pdf,png}
"""
import json, os, collections
import numpy as np
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.gridspec import GridSpec

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "race_matrix.json")))
C = json.load(open(os.path.join(HERE, "concurrency_v4.json")))
S, ROWS, BROWS = D["summary"], D["rows"], D["btcRows"]
ALL = ROWS + BROWS
KROWS = C["attackerScaling"]

GREEN, LGREEN = "#1E8449", "#8ECFA4"
RED, LRED = "#C0392B", "#F5B7B1"
BLUE, SLATE = "#4E6172", "#4E6172"
plt.rcParams.update({
    "font.size": 9, "font.weight": "bold", "axes.labelsize": 8, "axes.labelweight": "bold",
    "axes.edgecolor": "black", "axes.linewidth": 1.2, "text.color": "black", "axes.labelcolor": "black",
    "xtick.color": "black", "ytick.color": "black", "xtick.labelsize": 7.0, "ytick.labelsize": 7.0,
    "pdf.fonttype": 42, "ps.fonttype": 42,
})
RHOS = ["rho1", "rho2", "rho3", "rho4", "rho5", "rho6"]
RHOLAB = {"rho1": r"$\rho_1$ intra-ETH CAS", "rho2": r"$\rho_2$ BTC double-spend",
          "rho3": r"$\rho_3$ timelock boundary", "rho4": r"$\rho_4$ grab-both guard",
          "rho5": r"$\rho_5$ reorg", "rho6": r"$\rho_6$ front-run"}

fig = plt.figure(figsize=(14.2, 3.35))
gs = GridSpec(1, 3, figure=fig, width_ratios=[1.22, 0.92, 1.06],
              wspace=0.34, left=0.104, right=0.988, top=0.815, bottom=0.215)

# ============================================================ (a) class matrix
ax = fig.add_subplot(gs[0, 0])
PROPS = [("real contention", lambda r: r.get("contendedSameBlock", r.get("exactlyOneSpendConfirmed", False))),
         ("arbiter as predicted", lambda r: r.get("arbiterHeld", r.get("exactlyOneSpendConfirmed", False))),
         ("fair terminal", lambda r: r["fair"]),
         ("escrow conserved", lambda r: r["escrowConserved"]),
         ("recipient intact", lambda r: r["recipientIntact"])]
M = np.full((len(RHOS), len(PROPS)), np.nan)
Ns = []
for i, rho in enumerate(RHOS):
    g = [r for r in ALL if r["rho"] == rho]
    Ns.append(len(g))
    for j, (_, f) in enumerate(PROPS):
        if g:
            M[i, j] = 100.0 * sum(bool(f(r)) for r in g) / len(g)
cmap = matplotlib.colors.LinearSegmentedColormap.from_list("fair", [RED, LRED, "#FDF3E7", LGREEN, GREEN])
ax.imshow(M, cmap=cmap, vmin=0, vmax=100, aspect="auto")
for i in range(len(RHOS)):
    for j in range(len(PROPS)):
        v = M[i, j]
        ax.text(j, i, "—" if np.isnan(v) else f"{v:.0f}%", ha="center", va="center", fontsize=7.6,
                fontweight="bold", color="white" if (not np.isnan(v) and (v > 82 or v < 25)) else "black")
ax.set_xticks(range(len(PROPS)))
ax.set_xticklabels([p[0] for p in PROPS], rotation=24, ha="right", fontsize=6.8)
ax.set_yticks(range(len(RHOS)))
ax.set_yticklabels([f"{RHOLAB[r]}  (n={n})" for r, n in zip(RHOS, Ns)], fontsize=7.0)
ax.set_xticks(np.arange(-.5, len(PROPS), 1), minor=True)
ax.set_yticks(np.arange(-.5, len(RHOS), 1), minor=True)
ax.grid(which="minor", color="white", linewidth=2.0)
ax.tick_params(which="minor", length=0)
ax.set_title("(a)  Audited properties per race class\n" + " " * 6 + "(all trials contended on live chains)",
             fontsize=8.8, fontweight="bold", pad=5, loc="left")

# ========================================================= (b) bitcoin arbiter
axb = fig.add_subplot(gs[0, 1])
variants = []
for r in BROWS:
    if r["ordering"] not in variants:
        variants.append(r["ordering"])
xs = np.arange(len(variants))
one = [100 * np.mean([r["exactlyOneSpendConfirmed"] for r in BROWS if r["ordering"] == v]) for v in variants]
fairb = [100 * np.mean([r["fair"] for r in BROWS if r["ordering"] == v]) for v in variants]
w = 0.36
axb.bar(xs - w / 2, one, w, color=BLUE, edgecolor="black", linewidth=1.1, label="exactly one spend confirmed")
axb.bar(xs + w / 2, fairb, w, color=GREEN, edgecolor="black", linewidth=1.1, label="fair joint terminal")
for x, (a, b) in enumerate(zip(one, fairb)):
    axb.text(x - w / 2, a + 2.5, f"{a:.0f}", ha="center", fontsize=6.8, fontweight="bold")
    axb.text(x + w / 2, b + 2.5, f"{b:.0f}", ha="center", fontsize=6.8, fontweight="bold")
for x, v in enumerate(variants):
    leaf = collections.Counter(r["confirmedLeaf"] for r in BROWS if r["ordering"] == v).most_common(1)[0][0]
    axb.text(x, 48, "confirmed:\n" + leaf, ha="center", fontsize=6.0, color="black", fontweight="bold")
axb.set_xticks(xs)
axb.set_xticklabels([v.replace("-", "\n") for v in variants], fontsize=6.6)
axb.set_ylim(0, 132)
axb.set_yticks([0, 25, 50, 75, 100])
axb.set_ylabel("% of trials")
axb.legend(fontsize=6.4, frameon=False, loc="upper center", ncol=2, bbox_to_anchor=(0.5, 1.005))
mc, ml = S["mirrorCurrent"], S["mirrorLagging"]
# the lagging-mirror arm is only reported when it actually ran; "0/0" reads as missing data
sub = f"mirror current {mc['fair']}/{mc['trials']} fair, {mc['grabBoth']} grab-both"
if ml["trials"]:
    sub += f";\n" + " " * 6 + f"lagging {ml['fair']}/{ml['trials']}, {ml['grabBoth']} grab-both"
axb.set_title("(b)  $\\rho_2$ Bitcoin double-spend arbitration\n" + " " * 6 + sub,
              fontsize=8.4, fontweight="bold", pad=5, loc="left")

# ================================================ (c) who pays for the contention
axc = fig.add_subplot(gs[0, 2])
K = [r["k"] for r in KROWS]
atk = [r["attackerGasBurned"] for r in KROWS]
# the settlement series is the value MEASURED at each k, not the k=1 value repeated
settle_k = [r["gasPerSettlement"] for r in KROWS]
per = KROWS[0]["attackerCostPerBlockedAttempt"]
axc.plot(K, atk, "s-", color=RED, linewidth=1.9, markersize=5.4,
         markeredgecolor="black", markeredgewidth=0.8, label="gas burned by the attackers")
axc.plot(K, settle_k, "o--", color=GREEN, linewidth=1.7, markersize=4.6,
         markeredgecolor="black", markeredgewidth=0.8, label="gas paid by the settlement")
for i, (x, y) in enumerate(zip(K, atk)):
    # the k=1 label would hang off the left spine, so it is nudged inward instead of centred
    axc.annotate(f"{y/1000:.0f}k", (x, y), textcoords="offset points",
                 xytext=(7 if i == 0 else 0, 7), ha="left" if i == 0 else "center",
                 fontsize=6.6, fontweight="bold", color=RED)
axc.set_xscale("log", base=2)
axc.set_xticks(K); axc.set_xticklabels(K, fontsize=7.0)
axc.set_xlim(K[0] * 0.74, K[-1] * 1.36)   # room for the k=1 and k=16 value labels
axc.set_ylim(0, max(atk) * 1.30)
axc.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: "0" if v == 0 else f"{v/1000:.0f}k"))
axc.set_xlabel("attackers racing ONE settlement in the same block ($k$)", labelpad=3)
axc.set_ylabel("gas")
axc.legend(fontsize=6.4, frameon=False, loc="upper left")
axc.text(0.035, 0.585, f"exactly one settlement at every $k$\n{per:,} gas burned per blocked attempt",
         transform=axc.transAxes, ha="left", fontsize=6.4, fontweight="bold", color=SLATE)
axc.set_title("(c)  Contention is paid for by the attacker\n" + " " * 6 +
              f"settlement {min(settle_k):,}\u2013{max(settle_k):,} gas across all $k$",
              fontsize=8.4, fontweight="bold", pad=5, loc="left")
for sp in ("top", "right"):
    axc.spines[sp].set_visible(False)
axc.grid(True, axis="y", color="#ededea", lw=0.8); axc.set_axisbelow(True)

for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_race_matrix_compact3.{ext}"), dpi=200, bbox_inches="tight")
print(f"wrote fig_race_matrix_compact3.{{pdf,png}} | {len(ALL)} trials, "
      f"{S['fairTerminals']}/{len(ALL)} fair | k={K}, settlement {min(settle_k):,}-{max(settle_k):,} gas")
