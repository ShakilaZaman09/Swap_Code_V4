#!/usr/bin/env python3
"""
GAS figure for the same concurrent-load experiment: what N simultaneous swaps cost.

Source: concurrent_scaling_v4.json (scripts/benchmarkConcurrent.ts, live Hardhat EVM +
live Bitcoin Core regtest). Gas is summed from the RECEIPTS of every transaction in the
level -- N proposes, N lockEth, N mirrorBtcLock, N mirrorBtcRedeem, N finalizeRedeem, plus
the level's relay headers -- so it is what the chain actually charged, not an estimate.

The two series answer different questions and belong on one figure:
  total gas   what a batch of N swaps costs. Linear in N is the claim being checked.
  gas / swap  whether a swap gets more expensive when it runs beside others. Flat is the
              claim being checked: V4 has no shared mutable state between swaps, so
              concurrency should not show up in the price.

The header transactions are the one shared cost, and they are a per-LEVEL constant (4 of
them), so their share of gas/swap falls as N grows -- which is why gas/swap drifts very
slightly downward rather than being exactly flat.

Out: fig_concurrent_gas_v4.{pdf,png}
"""
import json, os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D

from statlib import describe, ols

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "concurrent_scaling_v4.json")))

INK, MUTED, GRID = "#0b0b0b", "#6f6e6a", "#dcdbd4"
AMBER, PURPLE = "#E1A730", "#5B4B9A"

plt.rcParams.update({
    "font.size": 8, "axes.titlesize": 8.6, "axes.labelsize": 8.2,
    "axes.titleweight": "bold", "axes.labelweight": "bold",
    "legend.fontsize": 7.0, "xtick.labelsize": 7.6, "ytick.labelsize": 7.6,
    "axes.edgecolor": INK, "axes.linewidth": 0.9, "pdf.fonttype": 42, "ps.fonttype": 42,
})

levels = D["counts"]
by_n = {n: {"total": [], "per": [], "txs": []} for n in levels}
for run in D["runs"]:
    for pt in run:
        n = pt["swaps"]
        if n in by_n:
            by_n[n]["total"].append(pt["totalGas"])
            by_n[n]["per"].append(pt["gasPerSwap"])
            by_n[n]["txs"].append(pt.get("evmTxs", 0))
R = len(by_n[levels[0]]["total"])
assert all(len(by_n[n]["total"]) == R for n in levels), "levels have unequal repetitions"

g = {n: describe(by_n[n]["total"]) for n in levels}
p = {n: describe(by_n[n]["per"]) for n in levels}

fig, ax = plt.subplots(figsize=(3.5, 2.55))
ax2 = ax.twinx()

xs = levels
gm = [g[n]["mean"] / 1e6 for n in xs]                      # million gas
ge = [g[n]["ci95HalfWidth"] / 1e6 for n in xs]
ax.errorbar(xs, gm, yerr=ge, color=AMBER, marker="o", markersize=4.2, linewidth=1.9,
            capsize=2.6, markeredgecolor="white", markeredgewidth=0.6, zorder=3)
ax.set_xlabel("concurrent swaps $N$")
ax.set_ylabel("total gas (million)", color=AMBER)
ax.tick_params(axis="y", colors=AMBER)
ax.set_xticks(xs)
ax.set_xlim(min(xs) - 40, max(xs) + 40)
ax.set_ylim(0, max(gm) * 1.30)
ax.grid(True, axis="y", color=GRID, linewidth=0.7)
ax.set_axisbelow(True)
for sp in ("top",):
    ax.spines[sp].set_visible(False)
    ax2.spines[sp].set_visible(False)

pm = [p[n]["mean"] / 1e3 for n in xs]                      # thousand gas per swap
pe = [p[n]["ci95HalfWidth"] / 1e3 for n in xs]
ax2.errorbar(xs, pm, yerr=pe, color=PURPLE, marker="s", markersize=4.0, linewidth=1.9,
             linestyle="--", capsize=2.6, markeredgecolor="white", markeredgewidth=0.6,
             zorder=3)
ax2.set_ylabel("gas per swap (thousand)", color=PURPLE)
ax2.tick_params(axis="y", colors=PURPLE)
ax2.set_ylim(0, max(pm) * 1.55)

# is the total really linear in N? report R^2 rather than asserting the shape by eye
fit = ols([float(n) for n in xs], [g[n]["mean"] for n in xs])
# axes coordinates, not data: anchored to the amber point it sat on top of the legend,
# and 4 decimal places rounded 0.99999 to a flat "1.0000" that overstates the fit.
# 0.47 puts it in the wedge between the rising amber line and the flat purple one,
# the only region of the panel both series leave clear
ax.text(0.04, 0.47, f"total: linear in $N$\n$R^2$={fit['r2']:.5f}",
        transform=ax.transAxes, fontsize=6.4, color=AMBER, fontweight="bold",
        va="top", ha="left")
lo, hi = min(pm), max(pm)
ax2.annotate(f"per swap flat within {100*(hi-lo)/hi:.1f}%",
             xy=(xs[len(xs) // 2], hi), xytext=(0, 7), textcoords="offset points",
             ha="center", fontsize=6.4, color=PURPLE, fontweight="bold")

ax.set_title("(b)  Gas: total linear in $N$, price per swap unchanged",
             loc="left", fontsize=8.0, pad=5)
ax.legend(handles=[
    Line2D([], [], color=AMBER, marker="o", markersize=4.2, linewidth=1.9,
           label="total gas"),
    Line2D([], [], color=PURPLE, marker="s", markersize=4.0, linewidth=1.9, linestyle="--",
           label="gas per swap"),
], loc="lower right", frameon=False, handlelength=2.0)

fig.tight_layout()
for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_concurrent_gas_v4.{ext}"), dpi=300,
                bbox_inches="tight")

print(f"levels {levels}  x{R} runs each")
for n in levels:
    print(f"  N={n:4d}  total {g[n]['mean']/1e6:7.2f}M gas"
          f"   per swap {p[n]['mean']:8.0f} +/- {p[n]['ci95HalfWidth']:5.0f}"
          f"   evmTxs {by_n[n]['txs'][0]}")
print(f"total-gas linear fit: slope {fit['slope']:.0f} gas per extra swap, R^2={fit['r2']:.5f}")
print(f"gas/swap spread across levels: {min(pm)*1e3:.0f}-{max(pm)*1e3:.0f} "
      f"({100*(max(pm)-min(pm))/max(pm):.2f}%)")
print("wrote fig_concurrent_gas_v4.{pdf,png}")
