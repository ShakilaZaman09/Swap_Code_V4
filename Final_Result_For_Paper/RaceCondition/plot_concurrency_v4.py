#!/usr/bin/env python3
"""
Contention under load — the cost of mutual exclusion in the V4 state machine.

Measured on a live Hardhat EVM + Bitcoin Core regtest testbed with real P2WSH HTLCs and
real SPV proofs. Every batch is placed in the mempool with automine OFF and mined as ONE
block, so the concurrency is genuine rather than sequential calls relabelled.

  (a) settlement cost vs concurrency  — is the guard O(1) per swap?
  (b) attacker cost vs k              — who pays for contention?
  (c) correctness under load          — does anything degrade with N?
  (d) block occupancy                 — how many contended swaps fit in one block

In: concurrency_v4.json     Out: fig_concurrency_v4.{pdf,png}
"""
import json, os
import numpy as np
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.gridspec import GridSpec

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "concurrency_v4.json")))
A, B, S = D["swapScaling"], D["attackerScaling"], D["summary"]

GREEN, RED, AMB, BLUE, SLATE = "#1E8449", "#C0392B", "#B9770E", "#2C5F8A", "#4E6172"
plt.rcParams.update({
    "font.size": 11, "font.weight": "bold",
    "axes.labelsize": 11, "axes.labelweight": "bold",
    "axes.titlesize": 12, "axes.titleweight": "bold",
    "xtick.labelsize": 10, "ytick.labelsize": 10,
    "axes.linewidth": 1.4, "figure.dpi": 130,
})

fig = plt.figure(figsize=(16.5, 9.2))
gs = GridSpec(2, 2, figure=fig, hspace=0.42, wspace=0.26,
              left=0.07, right=0.98, top=0.86, bottom=0.08)

lo, hi = S["gasPerSettlementSpread"]["min"], S["gasPerSettlementSpread"]["max"]
fig.suptitle(
    "Cost of mutual exclusion under genuine concurrency (V4)\n"
    "every batch mined as ONE block on a live Hardhat EVM $\\leftrightarrow$ Bitcoin Core regtest testbed — "
    f"settlement cost {lo:,}–{hi:,} gas across all load levels",
    fontsize=14, fontweight="bold", y=0.965)

N = [r["N"] for r in A]
gas_settle = [r["gasPerSettlement"] for r in A]

# ------------------------------------------------------- (a) settlement cost vs N
ax = fig.add_subplot(gs[0, 0])
ax.plot(N, gas_settle, "o-", color=GREEN, linewidth=2.6, markersize=9,
        markeredgecolor="black", markeredgewidth=1.2, label="gas per settlement")
ax.axhline(np.mean(gas_settle), color=SLATE, linestyle="--", linewidth=1.4)
for x, y in zip(N, gas_settle):
    ax.annotate(f"{y:,}", (x, y), textcoords="offset points", xytext=(0, 12),
                ha="center", fontsize=9.5, fontweight="bold")
ax.set_xscale("log", base=2); ax.set_xticks(N); ax.set_xticklabels(N)
ax.set_ylim(min(gas_settle) * 0.90, max(gas_settle) * 1.12)
ax.set_xlabel("concurrent swaps in one block, each attacked ($N$)")
ax.set_ylabel("gas per settlement")
ax.set_title("(a)  The guard is $O(1)$ per swap", pad=10, loc="left")
spread = 100 * (hi - lo) / hi
ax.text(0.97, 0.12, f"spread across a 32$\\times$ load range: {spread:.3f}%",
        transform=ax.transAxes, ha="right", fontsize=11, fontweight="bold", color=GREEN)
for sp in ("top", "right"): ax.spines[sp].set_visible(False)

# ------------------------------------------------------------ (b) attacker cost
ax = fig.add_subplot(gs[0, 1])
K = [r["k"] for r in B]
atk = [r["attackerGasBurned"] for r in B]
per = [r["attackerCostPerBlockedAttempt"] for r in B]
ax.plot(K, atk, "s-", color=RED, linewidth=2.6, markersize=9,
        markeredgecolor="black", markeredgewidth=1.2, label="gas burned by attackers")
ax.plot(K, [B[0]["gasPerSettlement"]] * len(K), "o--", color=GREEN, linewidth=2.2,
        markersize=7, markeredgecolor="black", markeredgewidth=1.0, label="gas paid by the settlement")
for x, y in zip(K, atk):
    ax.annotate(f"{y:,}", (x, y), textcoords="offset points", xytext=(0, 11),
                ha="center", fontsize=9.5, fontweight="bold", color=RED)
ax.set_xscale("log", base=2); ax.set_xticks(K); ax.set_xticklabels(K)
ax.set_xlabel("attackers racing ONE settlement in the same block ($k$)")
ax.set_ylabel("gas")
ax.set_title("(b)  Contention is paid for by the attacker", pad=10, loc="left")
ax.legend(frameon=False, fontsize=10, loc="upper left")
ax.text(0.03, 0.62, f"exactly one settlement at every $k$\n{per[0]:,} gas burned per blocked attempt",
        transform=ax.transAxes, ha="left", fontsize=10.5, fontweight="bold", color=SLATE)
for sp in ("top", "right"): ax.spines[sp].set_visible(False)

# ----------------------------------------------------- (c) correctness under load
ax = fig.add_subplot(gs[1, 0])
rows = ["settlements\ncommitted", "grab-both attacks\nblocked", "Bob credited\nexactly $N\\cdot v_E$",
        "single block\n(real contention)"]
M = np.zeros((len(rows), len(A)))
for j, r in enumerate(A):
    M[0, j] = 100 * r["settlementsCommitted"] / r["N"]
    M[1, j] = 100 * r["attacksBlocked"] / r["N"]
    M[2, j] = 100 if r["bobCreditedExact"] else 0
    M[3, j] = 100 if r["singleBlock"] else 0
ax.imshow(M, cmap=matplotlib.colors.LinearSegmentedColormap.from_list(
    "g", ["#FDEDEC", "#A9DFBF", GREEN]), vmin=0, vmax=100, aspect="auto")
for i in range(M.shape[0]):
    for j in range(M.shape[1]):
        ax.text(j, i, f"{M[i,j]:.0f}%", ha="center", va="center", color="white",
                fontsize=11, fontweight="bold")
ax.set_xticks(range(len(A))); ax.set_xticklabels([f"N={r['N']}" for r in A], fontsize=10)
ax.set_yticks(range(len(rows))); ax.set_yticklabels(rows, fontsize=9.5)
ax.set_xticks(np.arange(-.5, len(A), 1), minor=True)
ax.set_yticks(np.arange(-.5, len(rows), 1), minor=True)
ax.grid(which="minor", color="white", linewidth=2.4); ax.tick_params(which="minor", length=0)
ax.set_title("(c)  Nothing degrades with load", pad=10, loc="left")

# ---------------------------------------------------------- (d) block occupancy
ax = fig.add_subplot(gs[1, 1])
blk = [r["blockGasUsed"] / 1e6 for r in A]
bars = ax.bar([str(n) for n in N], blk, color=BLUE, edgecolor="black", linewidth=1.3, width=0.55)
for bb, v, r in zip(bars, blk, A):
    ax.text(bb.get_x() + bb.get_width() / 2, v + max(blk) * .03, f"{v:.2f}M",
            ha="center", fontsize=10, fontweight="bold")
ax.axhline(D["blockGasLimitRef"] / 1e6, color=RED, linestyle="--", linewidth=1.6)
ax.text(0.02, D["blockGasLimitRef"] / 1e6 * 0.965, "mainnet block gas limit (30M)",
        transform=ax.get_yaxis_transform(), fontsize=10, fontweight="bold",
        color=RED, va="top")
ax.set_ylim(0, D["blockGasLimitRef"] / 1e6 * 1.08)
ax.set_xlabel("concurrent contended swaps in the block ($N$)")
ax.set_ylabel("block gas used (millions)")
cap = A[-1]["swapsPerMainnetBlock"]
ax.set_title(f"(d)  Occupancy — a mainnet block holds ~{cap} contended swaps", pad=10, loc="left")
for sp in ("top", "right"): ax.spines[sp].set_visible(False)

for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_concurrency_v4.{ext}"),
                bbox_inches="tight", facecolor="white", dpi=200 if ext == "png" else None)
print("wrote fig_concurrency_v4.{pdf,png}")
