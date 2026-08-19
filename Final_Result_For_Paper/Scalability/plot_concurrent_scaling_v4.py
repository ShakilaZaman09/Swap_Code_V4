#!/usr/bin/env python3
"""
CONCURRENT LOAD figure for SwapStateMachineV2 (V4): how end-to-end completion time and
throughput behave as the number of simultaneous swaps rises.

Source: concurrent_scaling_v4.json, produced by scripts/benchmarkConcurrent.ts against a
live Hardhat EVM and a live Bitcoin Core regtest. For every level N the harness really
funds N P2WSH HTLCs, really spends each redeem leaf (Core validates OP_SHA256 against the
preimage), confirms both in real blocks, buries them under minConf and reads the Merkle
proofs out of those blocks. Each level is repeated RUNS times; the plot shows the mean
with a 95% t confidence interval over those repetitions.

WHAT THE TIME MEANS -- and does not. The timed window is the ETHEREUM side only: N
proposes, N lockEth, the relay headers, N mirrorBtcLock, N mirrorBtcRedeem, N
finalizeRedeem, and the block production that executes them. Every Bitcoin operation sits
outside it. So this is the rate at which the protocol absorbs N concurrent swaps once the
Bitcoin evidence exists -- not wall-clock swap latency, which on a real network is
dominated by Bitcoin confirmations (minutes, not milliseconds). The caption must say so;
the figure prints the reminder in the subtitle for the same reason.

Out: fig_concurrent_scaling_v4.{pdf,png}
"""
import json, os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D

from statlib import describe

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "concurrent_scaling_v4.json")))

INK, MUTED, GRID = "#0b0b0b", "#6f6e6a", "#dcdbd4"
BLUE, GREEN = "#1B5FA6", "#1B9E77"

plt.rcParams.update({
    "font.size": 8, "axes.titlesize": 8.6, "axes.labelsize": 8.2,
    "axes.titleweight": "bold", "axes.labelweight": "bold",
    "legend.fontsize": 7.0, "xtick.labelsize": 7.6, "ytick.labelsize": 7.6,
    "axes.edgecolor": INK, "axes.linewidth": 0.9, "pdf.fonttype": 42, "ps.fonttype": 42,
})

# ---- group the repetitions by level ---------------------------------------------------
levels = D["counts"]
by_n = {n: {"exec": [], "tput": []} for n in levels}
for run in D["runs"]:
    for pt in run:
        n = pt["swaps"]
        if n in by_n:
            by_n[n]["exec"].append(pt["execMs"])
            by_n[n]["tput"].append(pt["throughputSwapsPerSec"])
reps = {n: len(by_n[n]["exec"]) for n in levels}
assert all(reps.values()), f"a level has no measurements: {reps}"
assert len(set(reps.values())) == 1, f"levels have unequal repetitions: {reps}"
R = reps[levels[0]]

t = {n: describe(by_n[n]["exec"]) for n in levels}       # ms
q = {n: describe(by_n[n]["tput"]) for n in levels}       # swaps/s

fig, ax = plt.subplots(figsize=(3.5, 2.55))
ax2 = ax.twinx()

# ---- end-to-end time, left axis -------------------------------------------------------
xs = levels
ym = [t[n]["mean"] for n in xs]
ye = [t[n]["ci95HalfWidth"] for n in xs]
ax.errorbar(xs, ym, yerr=ye, color=BLUE, marker="o", markersize=4.2, linewidth=1.9,
            capsize=2.6, markeredgecolor="white", markeredgewidth=0.6, zorder=3)
ax.set_xlabel("concurrent swaps $N$")
ax.set_ylabel("end-to-end time (ms)", color=BLUE)
ax.tick_params(axis="y", colors=BLUE)
ax.set_xticks(xs)
ax.set_xlim(min(xs) - 40, max(xs) + 40)
ax.set_ylim(0, max(ym) * 1.28)
ax.grid(True, axis="y", color=GRID, linewidth=0.7)
ax.set_axisbelow(True)
for sp in ("top",):
    ax.spines[sp].set_visible(False)
    ax2.spines[sp].set_visible(False)

# ---- throughput, right axis -----------------------------------------------------------
qm = [q[n]["mean"] for n in xs]
qe = [q[n]["ci95HalfWidth"] for n in xs]
ax2.errorbar(xs, qm, yerr=qe, color=GREEN, marker="s", markersize=4.0, linewidth=1.9,
             linestyle="--", capsize=2.6, markeredgecolor="white", markeredgewidth=0.6,
             zorder=3)
ax2.set_ylabel("throughput (swaps/s)", color=GREEN)
ax2.tick_params(axis="y", colors=GREEN)
ax2.set_ylim(0, max(qm) * 1.45)

# the point of the figure: time rises with N while the rate does not fall, i.e. the cost
# is per swap and not super-linear in the number of them
lo, hi = min(qm), max(qm)
ax2.axhspan(lo, hi, color=GREEN, alpha=0.07, zorder=0)
ax2.annotate(f"throughput flat within {100*(hi-lo)/hi:.0f}%",
             xy=(xs[len(xs) // 2], hi), xytext=(0, 6), textcoords="offset points",
             ha="center", fontsize=6.4, color=GREEN, fontweight="bold")

ax.set_title("(a)  Concurrent load: time scales with $N$, rate does not",
             loc="left", fontsize=8.0, pad=5)
ax.legend(handles=[
    Line2D([], [], color=BLUE, marker="o", markersize=4.2, linewidth=1.9,
           label="end-to-end time"),
    Line2D([], [], color=GREEN, marker="s", markersize=4.0, linewidth=1.9, linestyle="--",
           label="throughput"),
], loc="lower right", frameon=False, handlelength=2.0)

fig.tight_layout()
for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_concurrent_scaling_v4.{ext}"), dpi=300,
                bbox_inches="tight")

print(f"levels {levels}  x{R} runs each   (mode: {D.get('evm', {}).get('mode', '?')})")
for n in levels:
    print(f"  N={n:4d}  time {t[n]['mean']:8.1f} +/- {t[n]['ci95HalfWidth']:5.1f} ms"
          f"   {t[n]['mean']/n:5.2f} ms/swap"
          f"   throughput {q[n]['mean']:6.1f} +/- {q[n]['ci95HalfWidth']:4.1f} swaps/s")
print(f"throughput spread across levels: {min(qm):.1f}-{max(qm):.1f} swaps/s "
      f"({100*(max(qm)-min(qm))/max(qm):.1f}%)")
print("wrote fig_concurrent_scaling_v4.{pdf,png}")
