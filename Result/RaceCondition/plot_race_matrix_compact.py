#!/usr/bin/env python3
"""
RACE-FREEDOM matrix for SwapStateMachineV2. Defends Thm. F_4 (race-freedom) and
Table tab:race (the six conflict classes rho_1..rho_6) entirely from measured
artifacts produced by scripts/raceMetrics.ts on a live Hardhat EVM + Bitcoin Core
regtest testbed (genuine same-block mempool contention, real invalidateblock
reorgs, real double-spend broadcasts of one HTLC output).

  (a) Class matrix    — rho_1..rho_6 x audited property; every cell a measured
                        percentage over real contended trials.
  (b) Arbiters fired  — which on-chain guard actually rejected the losing
                        transaction, decoded from debug_traceTransaction.
  (c) Confluence      — the joint terminal reached under BOTH intra-block
                        orderings of every contending pair: a race changes WHICH
                        fair terminal is reached, never WHETHER it is fair.
  (d) Grab-both edges — the four edges {E2,E3,ED,ER}/B2 -> E5/B2 the guard claims
                        to delete, each attempted on-chain.
  (e) Bitcoin arbiter — redeem-leaf vs CLTV refund-leaf contention on ONE HTLC
                        output; exactly one spend may ever confirm.

In: race_matrix.json     Out: fig_race_matrix.{pdf,png}, race_table.tex
"""
import json, os, re, collections
import numpy as np
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.gridspec import GridSpec
from matplotlib.patches import Patch, Rectangle

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "race_matrix.json")))
S, ROWS, BROWS, EDGES = D["summary"], D["rows"], D["btcRows"], D["edges"]
ALL = ROWS + BROWS

GREEN, LGREEN = "#1E8449", "#8ECFA4"
RED, LRED = "#C0392B", "#F5B7B1"
AMB, LAMB = "#E1A730", "#FBE3A2"
BLUE, GREY, NA = "#4E6172", "#909497", "#e7e9ec"
plt.rcParams.update({
    "font.size": 9, "font.weight": "bold", "axes.labelsize": 8, "axes.labelweight": "bold",
    "axes.edgecolor": "black", "axes.linewidth": 1.2, "text.color": "black", "axes.labelcolor": "black",
    "xtick.color": "black", "ytick.color": "black", "xtick.labelsize": 7.0, "ytick.labelsize": 7.0,
    "pdf.fonttype": 42, "ps.fonttype": 42,
})
RHOS = ["rho1", "rho2", "rho3", "rho4", "rho5", "rho6"]
RHOLAB = {"rho1": r"$\rho_1$ intra-ETH CAS", "rho2": r"$\rho_2$ BTC single-spend",
          "rho3": r"$\rho_3$ timelock boundary", "rho4": r"$\rho_4$ grab-both guard",
          "rho5": r"$\rho_5$ reorg", "rho6": r"$\rho_6$ front-run"}

SHORT = [("finalizeRedeem", "fin"), ("mirrorBtcRedeem", "mRdm"), ("mirrorBtcLock", "mLock"),
         ("resolveDispute", "vrd"), ("openDispute", "dispute"), ("reorgResume", "resume"),
         ("reorgEscape", "escape"), ("flagReorg", "flag"), ("(stranger)", "(3rd)"), ("(relayer)", "(rly)"),
         ("(front-runner)", "(3rd)"), ("lockEth", "lock"), ("(secret)", "(s)")]


def short(s):
    for a, b in SHORT:
        s = s.replace(a, b)
    return s


def panel_label(ax, s):
    pass  # panel letters are carried by each left-aligned title


fig = plt.figure(figsize=(9.6, 3.3))
# two-panel variant: audited properties per race class | Bitcoin single-spend arbitration
gs = GridSpec(1, 2, figure=fig, width_ratios=[1.22, 0.92],
              wspace=0.30, left=0.150, right=0.988, top=0.815, bottom=0.215)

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
panel_label(ax, "(a)")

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
axb.set_title("(b)  $\\rho_2$ Bitcoin single-spend arbitration\n" + " " * 6 +
              f"mirror current {mc['fair']}/{mc['trials']} fair, {mc['grabBoth']} grab-both;\n" + " " * 6 +
              f"lagging {ml['fair']}/{ml['trials']}, {ml['grabBoth']} grab-both",
              fontsize=8.4, fontweight="bold", pad=5, loc="left")
panel_label(axb, "(b)")

bt = S["bitcoind"]
for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_race_matrix_compact.{ext}"), dpi=200, bbox_inches="tight")
print("wrote fig_race_matrix_compact.{pdf,png}")

# ===================================================== LaTeX table for the paper
ARB = {"rho1": r"EVM total order $+$ state guard", "rho2": r"Bitcoin single-spend consensus",
       "rho3": r"margin $\Delta$ $+$ $R_4$ verdict", "rho4": r"$s.b\neq B_2$ $+$ no refund from $E_3$",
       "rho5": r"bounded hold $R_3$", "rho6": r"payout fixed to \textit{alice}/\textit{bob}"}
lines = [r"% generated by Result/RaceCondition/plot_race_matrix.py from race_matrix.json",
         r"\begin{table}[t]",
         r"\caption{Measured race arbitration on a live Ethereum~(Hardhat)$\leftrightarrow$Bitcoin~Core~(regtest) "
         r"testbed. Ethereum collisions are genuine \emph{same-block} contention: both conflicting transactions "
         r"are placed in the mempool and one block is mined containing both, so the loser is included and "
         r"reverted. Bitcoin collisions are genuine double-spends of a single HTLC output. Every pair is run in "
         r"\emph{both} intra-block orderings; \emph{fair} is judged against Bitcoin ground truth, not the "
         r"mirror's view of it.}",
         r"\label{tab:race-measured}",
         r"\footnotesize\setlength{\tabcolsep}{4pt}\renewcommand{\arraystretch}{1.2}",
         r"\begin{tabularx}{\linewidth}{@{}c X c c c c@{}}", r"\toprule",
         r"$\rho$ & \textbf{Arbiter (measured)} & \textbf{trials} & \textbf{arbiter held} "
         r"& \textbf{fair terminal} & \textbf{conserved}\\", r"\midrule"]
for rho in RHOS:
    g = [r for r in ALL if r["rho"] == rho]
    if not g:
        continue
    held = sum(bool(r.get("arbiterHeld", r.get("exactlyOneSpendConfirmed"))) for r in g)
    lines.append(rf"$\rho_{rho[-1]}$ & {ARB[rho]} & {len(g)} & {held}/{len(g)} & "
                 rf"{sum(r['fair'] for r in g)}/{len(g)} & {sum(r['escrowConserved'] for r in g)}/{len(g)}\\")
lines += [r"\midrule",
          rf"\multicolumn{{2}}{{@{{}}l}}{{\textbf{{total}}}} & {len(ALL)} & "
          rf"{S['arbiterHeld']}/{len(ALL)} & {S['fairTerminals']}/{len(ALL)} & "
          rf"{S['escrowConserved']}/{len(ALL)}\\",
          r"\bottomrule", r"\end{tabularx}", r"\end{table}"]
open(os.path.join(HERE, "race_table_compact.tex"), "w").write("\n".join(lines) + "\n")
print("wrote race_table_compact.tex")
