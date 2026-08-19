#!/usr/bin/env python3
"""
The three load-bearing claims, in the three units a referee can check independently.

Everything here is either MEASURED gas/vbytes on a live Hardhat EVM + Bitcoin Core regtest
testbed, or arithmetic on those measurements and the two chains' published block limits.
No wall-clock throughput is reported: on a local node that number measures the harness, not
the protocol.

  (a) COST INVARIANCE   gas per swap vs concurrent load, mean and 95% CI over 10 runs
                        per level. The claim is O(1) per swap; the small residual is the
                        log2(N) Merkle-proof depth, which is stated rather than smoothed.
                        sweep_stats.json
  (b) BINDING LEG       deployable capacity on EACH chain, from measured per-swap cost and
                        the published block limits. Names which chain actually constrains
                        the system -- the panel the existing figure omits.
                        sweep_stats.json (DERIVED_ceilings)
  (c) PRICE OF THE      what the guarantees cost, against the naive alternative: a plain
      GUARANTEES        HTLC, the state machine without fault tolerance, and the full
                        protocol. Each increment is attributed.
                        vanilla_htlc.json + base_vs_full.json

Out: fig_scalability3.{pdf,png}
"""
import json, os
import numpy as np
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.gridspec import GridSpec

HERE = os.path.dirname(os.path.abspath(__file__))
J = lambda n: json.load(open(os.path.join(HERE, n)))
SW, VAN, BVF = J("sweep_stats.json"), J("vanilla_htlc.json"), J("base_vs_full.json")

GREEN, BLUE, RED, AMB, SLATE = "#1E8449", "#2C5F8A", "#C0392B", "#B9770E", "#4E6172"
plt.rcParams.update({
    "font.size": 10, "font.weight": "bold", "axes.labelsize": 10.5, "axes.labelweight": "bold",
    "axes.titlesize": 11.5, "axes.titleweight": "bold", "axes.edgecolor": "black",
    "axes.linewidth": 1.25, "xtick.labelsize": 9, "ytick.labelsize": 9,
    "pdf.fonttype": 42, "ps.fonttype": 42,
})

fig = plt.figure(figsize=(14.4, 3.9))
gs = GridSpec(1, 3, figure=fig, width_ratios=[1.06, 0.82, 1.02],
              wspace=0.30, left=0.062, right=0.988, top=0.845, bottom=0.185)

# ============================================================ (a) cost invariance
ax = fig.add_subplot(gs[0, 0])
lv = SW["perLevel"]
N = [r["N"] for r in lv]
mu = [r["gasPerSwap"]["mean"] / 1000 for r in lv]
lo = [r["gasPerSwap"]["ci95"][0] / 1000 for r in lv]
hi = [r["gasPerSwap"]["ci95"][1] / 1000 for r in lv]
ax.fill_between(N, lo, hi, color=BLUE, alpha=0.22, zorder=2)
ax.plot(N, mu, "o-", color=BLUE, linewidth=2.4, markersize=6.5, markerfacecolor="white",
        markeredgewidth=1.6, zorder=3)
span = SW["headline"]["gasPerSwap_totalVariationPct"]
ax.set_ylim(min(lo) - 0.35, max(hi) + 1.75)   # headroom so the note clears the N=300 point
ax.set_xlabel("concurrent swaps in flight  $N$")
ax.set_ylabel("gas per swap (thousands)")
ax.set_title("(a)  Per-swap cost is invariant in load", pad=8, loc="left")
ax.text(0.035, 0.90, f"span {span:.2f}% over a 10$\\times$ load range\n"
                     f"residual $=2\\lceil\\log_2 N\\rceil$ proof siblings",
        transform=ax.transAxes, va="top", fontsize=9, fontweight="bold", color=BLUE,
        bbox=dict(boxstyle="round,pad=0.3", fc="white", ec=BLUE, lw=1.0))
ax.text(0.035, 0.06, "shaded: 95% CI, $n=10$ per level", transform=ax.transAxes,
        fontsize=8.4, fontweight="bold", color=SLATE)
ax.grid(True, axis="y", color="#ededea", lw=0.9); ax.set_axisbelow(True)
for sp in ("top", "right"): ax.spines[sp].set_visible(False)

# =============================================================== (b) binding leg
ax = fig.add_subplot(gs[0, 1])
C = SW["DERIVED_ceilings"]
e = C["ethereum"]["atSweepMeanGasPerSwap"]
b = C["bitcoin"]["PRIMARY_withOpReturn_designFootprint"]
bind = C["bindingLeg"]
vals = [e["swapsPerSecond"], b["swapsPerSecond"]]
labs = ["Ethereum", "Bitcoin"]
cols = [BLUE, AMB]
bars = ax.bar(labs, vals, color=cols, edgecolor="black", linewidth=1.4, width=0.52, zorder=3)
for bb, v, sub in zip(bars, vals, [f"{e['swapsPerBlock']:.0f} / block\n12 s block",
                                   f"{b['swapsPerBlock']:.0f} / block\n600 s block"]):
    ax.text(bb.get_x() + bb.get_width() / 2, v + 0.16, f"{v:.2f}", ha="center",
            fontsize=11.5, fontweight="bold")
    ax.text(bb.get_x() + bb.get_width() / 2, v * 0.46, sub, ha="center", va="center",
            fontsize=8.6, fontweight="bold", color="white")
# the lower of the two is what the deployed system can actually sustain
ax.axhline(min(vals), color=RED, linestyle="--", linewidth=1.8, zorder=4)
ax.text(0.5, min(vals) + 0.13, f"binding: {bind['binding'].capitalize()}",
        transform=ax.get_yaxis_transform(), ha="center", fontsize=9.5,
        fontweight="bold", color=RED,
        bbox=dict(boxstyle="round,pad=0.18", fc="white", ec="none", alpha=0.9))
ax.set_ylim(0, max(vals) * 1.30)
ax.set_ylabel("swaps per second (derived)")
ax.set_title("(b)  Which chain binds", pad=8, loc="left")
ax.text(0.5, 0.965, f"the two ceilings differ by {bind['balancedWithinPct']:.0f}%",
        transform=ax.transAxes, ha="center", fontsize=9, fontweight="bold", color=SLATE)
ax.grid(True, axis="y", color="#ededea", lw=0.9); ax.set_axisbelow(True)
for sp in ("top", "right"): ax.spines[sp].set_visible(False)

# ====================================================== (c) price of the guarantees
ax = fig.add_subplot(gs[0, 2])
g = VAN["gas"]
vanilla = g["lock"] + g["redeem"]                                  # ETH leg of a plain HTLC
HAPPY = ["propose", "lockEth", "mirrorBtcLock", "mirrorBtcRedeem", "finalizeRedeem"]
base = sum(BVF["base"][k] for k in HAPPY)
full = sum(BVF["full"][k] for k in HAPPY)
steps = [("plain HTLC\n(one chain)", vanilla, SLATE),
         ("+ cross-chain\nverification", base, BLUE),
         ("+ fault\ntolerance", full, GREEN)]
xs = np.arange(3)
bars = ax.bar(xs, [v / 1000 for _, v, _ in steps], color=[c for _, _, c in steps],
              edgecolor="black", linewidth=1.4, width=0.56, zorder=3)
for bb, (_, v, _) in zip(bars, steps):
    ax.text(bb.get_x() + bb.get_width() / 2, v / 1000 + 9, f"{v:,}", ha="center",
            fontsize=9.6, fontweight="bold")
# the two increments, each attributed to what buys them
for i, (a_, b_) in enumerate([(vanilla, base), (base, full)]):
    y = (a_ + b_) / 2000
    ax.annotate("", xy=(i + 1, b_ / 1000), xytext=(i, a_ / 1000),
                arrowprops=dict(arrowstyle="->", color=RED, lw=1.7,
                                connectionstyle="arc3,rad=-0.25"), zorder=5)
    ax.text(i + 0.5, y - 34, f"+{b_-a_:,}", ha="center", fontsize=9.4,
            fontweight="bold", color=RED)
ax.set_xticks(xs); ax.set_xticklabels([s for s, _, _ in steps], fontsize=8.8)
ax.set_ylabel("gas, complete swap")
ax.set_ylim(0, full / 1000 * 1.26)
ax.set_title("(c)  What the guarantees cost", pad=8, loc="left")
ax.text(0.97, 0.93, f"{full/vanilla:.2f}$\\times$ a plain HTLC", transform=ax.transAxes,
        ha="right", va="top", fontsize=10, fontweight="bold", color=GREEN)
ax.grid(True, axis="y", color="#ededea", lw=0.9); ax.set_axisbelow(True)
for sp in ("top", "right"): ax.spines[sp].set_visible(False)

for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_scalability3.{ext}"), dpi=200,
                bbox_inches="tight", facecolor="white")
print(f"wrote fig_scalability3.{{pdf,png}}")
print(f"  (a) {min(mu)*1000:,.0f}-{max(mu)*1000:,.0f} gas, span {span:.2f}% over N={N[0]}-{N[-1]}")
print(f"  (b) ETH {vals[0]:.2f}/s vs BTC {vals[1]:.2f}/s, binding={bind['binding']}, "
      f"{bind['balancedWithinPct']:.1f}% apart")
print(f"  (c) vanilla {vanilla:,} -> base {base:,} (+{base-vanilla:,}) -> full {full:,} "
      f"(+{full-base:,}) = {full/vanilla:.2f}x")
