#!/usr/bin/env python3
"""
COMBINED-CHAIN companion to fig_concurrent_scaling_v4: the same two series -- end-to-end
time and throughput -- but timed across BOTH chains instead of the Ethereum side alone.

Source: rerun_endtoend.json if present, else endtoend_v4.json (scripts/benchmarkEndToEnd.ts,
live Hardhat EVM + live Bitcoin Core regtest).

WHAT THE TIME MEANS HERE. Unlike fig_concurrent_scaling_v4, whose timed window excluded
every Bitcoin operation, this window is EVERYTHING the harness does: setup, all five
Ethereum phases, all Bitcoin wallet RPC, the funding and redeem transactions, both
confirmation and burial blocks, and all 2N Merkle proofs. Nothing is excluded.

WHAT IT STILL DOES NOT MEAN. Hardhat and regtest both mine on demand, so no real
inter-block interval is included. This is real execution work, not deployed latency; a
deployment multiplies the block counts (reported in fig_endtoend_time panel (c)) by its
own block interval. Throughput here is therefore N / (total execution seconds).

The contrast with the EVM-only figure is the point and should be stated in the caption:
with Bitcoin included the rate does NOT stay flat, because the harness funds HTLCs
sequentially through one wallet RPC. That is a harness property, not a protocol limit --
the per-swap COST stays flat on both chains (fig_endtoend_cost panel (b)).

Out: fig_concurrent_scaling_e2e_v4.{pdf,png}
"""
import json, os, collections
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D

from statlib import describe

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.environ.get("E2E_SRC") or os.path.join(HERE, "endtoend_v4.json")
D = json.load(open(SRC))

INK, GRID = "#0b0b0b", "#dcdbd4"
BLUE, GREEN = "#1B5FA6", "#1B9E77"

plt.rcParams.update({
    "font.size": 8, "axes.titlesize": 8.6, "axes.labelsize": 8.2,
    "axes.titleweight": "bold", "axes.labelweight": "bold",
    "legend.fontsize": 7.0, "xtick.labelsize": 7.6, "ytick.labelsize": 7.6,
    "axes.edgecolor": INK, "axes.linewidth": 0.9, "pdf.fonttype": 42, "ps.fonttype": 42,
})

# ---- group repetitions by level --------------------------------------------------------
by_n = collections.defaultdict(lambda: {"sec": [], "tput": []})
for r in D["rows"]:
    n = r["N"]
    sec = r["endToEndMs"] / 1000.0
    by_n[n]["sec"].append(sec)
    by_n[n]["tput"].append(n / sec)                 # swaps per second of real execution

levels = sorted(by_n)
R = min(len(by_n[n]["sec"]) for n in levels)

t = {n: describe(by_n[n]["sec"]) for n in levels}
q = {n: describe(by_n[n]["tput"]) for n in levels}


def ci(d):
    """A single repetition has no t interval; draw no whisker rather than a NaN."""
    v = d.get("ci95HalfWidth")
    return 0.0 if v is None or v != v else v

fig, ax = plt.subplots(figsize=(3.5, 2.55))
ax2 = ax.twinx()

xs = levels
ym = [t[n]["mean"] for n in xs]
ye = [ci(t[n]) for n in xs]
ax.errorbar(xs, ym, yerr=ye, color=BLUE, marker="o", markersize=4.2, linewidth=1.9,
            capsize=2.6, markeredgecolor="white", markeredgewidth=0.6, zorder=3)
ax.set_xlabel("concurrent swaps $N$")
ax.set_ylabel("end-to-end time (s), both chains", color=BLUE)
ax.tick_params(axis="y", colors=BLUE)
ax.set_xticks(xs)
ax.set_xlim(min(xs) - 40, max(xs) + 40)
ax.set_ylim(0, max(y + e for y, e in zip(ym, ye)) * 1.28)
ax.grid(True, axis="y", color=GRID, linewidth=0.7)
ax.set_axisbelow(True)
for sp in ("top",):
    ax.spines[sp].set_visible(False)
    ax2.spines[sp].set_visible(False)

qm = [q[n]["mean"] for n in xs]
qe = [ci(q[n]) for n in xs]
ax2.errorbar(xs, qm, yerr=qe, color=GREEN, marker="s", markersize=4.0, linewidth=1.9,
             linestyle="--", capsize=2.6, markeredgecolor="white", markeredgewidth=0.6,
             zorder=3)
ax2.set_ylabel("throughput (swaps/s)", color=GREEN)
ax2.tick_params(axis="y", colors=GREEN)
ax2.set_ylim(0, max(qm) * 1.45)

ax2.annotate(f"rate falls {100*(max(qm)-min(qm))/max(qm):.0f}% once Bitcoin is timed",
             xy=(xs[len(xs) // 2], max(qm)), xytext=(0, 6), textcoords="offset points",
             ha="center", fontsize=6.4, color=GREEN, fontweight="bold")

ax.set_title("(a$'$)  Combined Ethereum + Bitcoin execution",
             loc="left", fontsize=8.0, pad=5)
ax.legend(handles=[
    Line2D([], [], color=BLUE, marker="o", markersize=4.2, linewidth=1.9,
           label="end-to-end time"),
    Line2D([], [], color=GREEN, marker="s", markersize=4.0, linewidth=1.9, linestyle="--",
           label="throughput"),
], loc="upper right", frameon=False, handlelength=2.0)

fig.tight_layout()
for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_concurrent_scaling_e2e_v4.{ext}"), dpi=300,
                bbox_inches="tight")

print(f"source: {os.path.basename(SRC)}   levels {levels}   x{R} run(s) each")
for n in levels:
    print(f"  N={n:4d}  {t[n]['mean']:8.2f} s +/- {ci(t[n]):5.2f}"
          f"   {q[n]['mean']:7.1f} swaps/s +/- {ci(q[n]):5.1f}")
print(f"throughput span: {min(qm):.1f}-{max(qm):.1f} swaps/s "
      f"({100*(max(qm)-min(qm))/max(qm):.1f}% fall)")
print("wrote fig_concurrent_scaling_e2e_v4.{pdf,png}")
