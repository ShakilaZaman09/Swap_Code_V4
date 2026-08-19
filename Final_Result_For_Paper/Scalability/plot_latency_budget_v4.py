#!/usr/bin/env python3
"""
WHERE THE TIME GOES: measured protocol compute against the confirmation floor it runs
underneath. Replaces the "end-to-end time / throughput" panel, which labelled an
EVM-only window as end-to-end and reported a swaps/second rate that was really the
Hardhat node's block-production rate.

THREE COMPONENTS, AND WHICH ARE MEASURED
  EVM execution      MEASURED on a live Hardhat EVM. concurrent_scaling_v4.json,
                     mean of 10 runs per level.
  Bitcoin node work  MEASURED on a live Bitcoin Core regtest. btc_work_v4.json: building
                     and signing N P2WSH HTLC fundings, broadcasting them, spending N
                     redeem leaves (Core validates OP_SHA256 against the preimage),
                     confirming both in real blocks, burying them under minConf, and
                     building 2N Merkle proofs.
  Confirmation wait  DERIVED, not measured, and drawn dashed for that reason. Regtest
                     mines on demand, so its block interval is zero by construction and
                     no measurement on this testbed can produce a confirmation latency.
                     It is arithmetic from published network parameters:
                         Delta = k_B*tau_B + k_E*tau_E + Phi
                     the same expression the contract itself enforces as its safety
                     margin, read here out of src/config.ts so the figure cannot drift
                     from the deployed parameters.

WHAT THE FIGURE SHOWS. The two components that grow with load are together a fraction of
a percent of the one that does not. The protocol's own work cannot be the bottleneck at
any concurrency a block can hold -- and unlike a swaps/second number, that conclusion
survives being moved to a real network, because the floor is where the real network's
time actually goes.

Out: fig_latency_budget_v4.{pdf,png}
"""
import json, os, re
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D

from statlib import describe

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
E = json.load(open(os.path.join(HERE, "concurrent_scaling_v4.json")))
B = json.load(open(os.path.join(HERE, "btc_work_v4.json")))

INK, MUTED, GRID = "#0b0b0b", "#6f6e6a", "#dcdbd4"
BLUE, AMBER, RED, SLATE = "#1B5FA6", "#E1A730", "#C0392B", "#4E6172"

plt.rcParams.update({
    "font.size": 8, "axes.titlesize": 8.6, "axes.labelsize": 8.2,
    "axes.titleweight": "bold", "axes.labelweight": "bold",
    "legend.fontsize": 6.6, "xtick.labelsize": 7.6, "ytick.labelsize": 7.6,
    "axes.edgecolor": INK, "axes.linewidth": 0.9, "pdf.fonttype": 42, "ps.fonttype": 42,
})

# ---- the derived floor, read from the contract's own parameters ------------------------
cfg = open(os.path.join(ROOT, "src", "config.ts")).read()


def default_of(name):
    m = re.search(name + r"\s*=\s*Number\(process\.env\.\w+\s*\|\|\s*(\d+)\)", cfg)
    assert m, f"could not read {name} from src/config.ts"
    return int(m.group(1))


kB, tauB = default_of("btcConfirmations"), default_of("btcBlockSeconds")
kE, tauE = default_of("ethFinalitySlots"), default_of("ethSlotSeconds")
phi = default_of("mirrorSlackSeconds")
FLOOR_MAIN = kB * tauB + kE * tauE + phi                      # seconds
assert FLOOR_MAIN == 4584, f"margin formula changed: {FLOOR_MAIN}"

# Sepolia + Bitcoin testnet, the networks this would actually be deployed on. Sepolia
# finalises in 2 epochs = 64 slots; Bitcoin testnet targets the same 10-minute block as
# mainnet. Testnet3's inter-block time is famously erratic (the difficulty-reset rule
# lets hundreds of blocks arrive in minutes), so this is the NOMINAL target, and mainnet
# is drawn alongside as the parameter set the protocol is actually budgeted against.
FLOOR_TEST = kB * tauB + 64 * tauE + phi

# ---- measured components ---------------------------------------------------------------
levels = E["counts"]
evm_ms = {n: describe([p["execMs"] for r in E["runs"] for p in r if p["swaps"] == n])
          for n in levels}
btc_ms = {r["swaps"]: r["btcWorkMs"] for r in B["rows"]}
assert set(btc_ms) == set(levels), f"levels differ: {sorted(btc_ms)} vs {levels}"

xs = levels
evm_s = [evm_ms[n]["mean"] / 1000 for n in xs]
btc_s = [btc_ms[n] / 1000 for n in xs]
tot_s = [a + b for a, b in zip(evm_s, btc_s)]

fig, ax = plt.subplots(figsize=(3.5, 2.7))
ax.set_yscale("log")

ax.plot(xs, tot_s, color=RED, marker="o", markersize=4.4, linewidth=2.1, zorder=4,
        markeredgecolor="white", markeredgewidth=0.6)
ax.plot(xs, btc_s, color=AMBER, marker="^", markersize=3.8, linewidth=1.5, zorder=3,
        markeredgecolor="white", markeredgewidth=0.5)
ax.plot(xs, evm_s, color=BLUE, marker="s", markersize=3.6, linewidth=1.5, zorder=3,
        markeredgecolor="white", markeredgewidth=0.5)

ax.axhline(FLOOR_MAIN, color=SLATE, linestyle="--", linewidth=1.6, zorder=2)
ax.axhline(FLOOR_TEST, color=SLATE, linestyle=":", linewidth=1.4, zorder=2)
ax.axhspan(min(FLOOR_MAIN, FLOOR_TEST), max(FLOOR_MAIN, FLOOR_TEST),
           color=SLATE, alpha=0.10, zorder=1)
ax.annotate(f"confirmation floor (derived): mainnet {FLOOR_MAIN/60:.0f} min,"
            f"\nSepolia+testnet {FLOOR_TEST/60:.0f} min  —  constant in $N$",
            xy=(xs[0], FLOOR_MAIN), xytext=(2, 9), textcoords="offset points",
            fontsize=6.2, color=SLATE, fontweight="bold")

share = 100 * tot_s[-1] / (FLOOR_MAIN + tot_s[-1])
# axes coordinates, right side just under the floor line. Anchored to the red data point
# it covered the EVM series; mid-band it covered the legend; at the top it collided with
# the floor annotation. This gap is bounded by the legend on the left and the floor above.
ax.text(0.985, 0.055, f"protocol compute at $N$=500:\n{tot_s[-1]:.1f} s = {share:.2f}% of end-to-end",
        transform=ax.transAxes, fontsize=6.2, color=RED, fontweight="bold",
        va="bottom", ha="right")

ax.set_xlabel("concurrent swaps $N$")
ax.set_ylabel("time (s, log scale)")
ax.set_xticks(xs)
ax.set_xlim(min(xs) - 40, max(xs) + 40)
ax.set_ylim(0.1, FLOOR_MAIN * 12)
ax.grid(True, axis="y", color=GRID, linewidth=0.7, which="major")
ax.set_axisbelow(True)
for sp in ("top", "right"):
    ax.spines[sp].set_visible(False)

ax.set_title("Protocol compute runs far beneath the confirmation floor\n" + " " * 5 +
             "solid = measured (Hardhat EVM + Bitcoin regtest); dashed = derived",
             loc="left", fontsize=8.0, pad=5)
ax.legend(handles=[
    Line2D([], [], color=RED, marker="o", markersize=4.4, lw=2.1, label="protocol compute (measured)"),
    Line2D([], [], color=AMBER, marker="^", markersize=3.8, lw=1.5, label="  Bitcoin node work (measured)"),
    Line2D([], [], color=BLUE, marker="s", markersize=3.6, lw=1.5, label="  EVM execution (measured)"),
    # the two floor lines are labelled on the plot itself; repeating them here made the
    # legend tall enough to collide with every other annotation
], loc="center left", frameon=False, handlelength=2.2, labelspacing=0.32)

fig.tight_layout()
for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_latency_budget_v4.{ext}"), dpi=300, bbox_inches="tight")

print(f"floor: k_B={kB} tau_B={tauB}s  k_E={kE} tau_E={tauE}s  Phi={phi}s"
      f"  ->  mainnet {FLOOR_MAIN}s ({FLOOR_MAIN/60:.1f} min), "
      f"Sepolia+testnet {FLOOR_TEST}s ({FLOOR_TEST/60:.1f} min)")
for i, n in enumerate(xs):
    print(f"  N={n:4d}  EVM {evm_s[i]*1000:7.1f} ms  BTC {btc_s[i]*1000:7.1f} ms"
          f"  total {tot_s[i]:6.2f} s = {100*tot_s[i]/(FLOOR_MAIN+tot_s[i]):5.3f}% of end-to-end")
print("wrote fig_latency_budget_v4.{pdf,png}")
