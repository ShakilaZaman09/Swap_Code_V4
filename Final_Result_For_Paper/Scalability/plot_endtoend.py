#!/usr/bin/env python3
"""
End-to-end concurrency figures, from endtoend_v4.json (scripts/benchmarkEndToEnd.ts).

Every value is MEASURED on a live Hardhat EVM + Bitcoin Core regtest testbed, over the
complete swap lifecycle in protocol order, with the ETH-lock commitment folded into an
OP_RETURN of the Bitcoin funding transaction. Nothing on these axes is derived.

fig_endtoend_time.{pdf,png}
  (a) total wall clock vs N, with per-swap cost on the right axis
  (b) where the time goes: the phases, stacked, separating Bitcoin work, Ethereum work
      and proof construction
  (c) blocks consumed on each chain -- the quantity a deployment multiplies by its own
      block interval. This file performs no such multiplication.

fig_endtoend_cost.{pdf,png}
  (a) totals: Ethereum gas and Bitcoin vbytes, both linear in N
  (b) per swap: gas/swap and vB/swap, both flat -- the O(1) claim on both chains
  (c) Bitcoin fee actually paid, per swap and in total
"""
import json, os, collections
import numpy as np
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.gridspec import GridSpec

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "endtoend_v4.json")))
R = sorted(D["rows"], key=lambda r: r["N"])
CFG = D["config"]

BLUE, AMB, GREEN, RED, SLATE, PURPLE = "#2C5F8A", "#B9770E", "#1E8449", "#C0392B", "#4E6172", "#7D3C98"
plt.rcParams.update({
    "font.size": 10, "font.weight": "bold", "axes.labelsize": 10.5, "axes.labelweight": "bold",
    "axes.titlesize": 11.5, "axes.titleweight": "bold", "axes.edgecolor": "black",
    "axes.linewidth": 1.25, "xtick.labelsize": 9, "ytick.labelsize": 9,
    "pdf.fonttype": 42, "ps.fonttype": 42,
})

N = np.array([r["N"] for r in R], float)
ms = np.array([r["endToEndMs"] for r in R], float)
mspp = np.array([r["msPerSwap"] for r in R], float)
gas = np.array([r["gasTotal"] for r in R], float)
gaspp = np.array([r["gasPerSwap"] for r in R], float)
vb = np.array([r["btcVbytes"] for r in R], float)
vbpp = np.array([r["vbytesPerSwap"] for r in R], float)
fee = np.array([r["btcFeeSats"] for r in R], float)
feepp = np.array([r["feeSatsPerSwap"] for r in R], float)
ethb = np.array([r["ethBlocks"] for r in R], float)
btcb = np.array([r["btcBlocks"] for r in R], float)


def ols(x, y):
    b = np.polyfit(x, y, 1)
    yh = np.polyval(b, x)
    r2 = 1 - np.sum((y - yh) ** 2) / np.sum((y - y.mean()) ** 2)
    return b[0], b[1], r2


def spanpct(v):
    return 100.0 * (v.max() - v.min()) / v.max()


def finish(ax, legend=True, loc="upper left"):
    ax.grid(True, axis="y", color="#ededea", lw=0.9)
    ax.set_axisbelow(True)
    for sp in ("top", "right"):
        ax.spines[sp].set_visible(False)
    if legend:
        ax.legend(frameon=False, fontsize=8.6, loc=loc)


# =====================================================================  TIME FIGURE
fig = plt.figure(figsize=(14.6, 4.0))
gs = GridSpec(1, 3, figure=fig, width_ratios=[1.0, 1.18, 0.86],
              wspace=0.34, left=0.058, right=0.986, top=0.845, bottom=0.175)

# ---- (a) total and per-swap ------------------------------------------------------
ax = fig.add_subplot(gs[0, 0])
ax.plot(N, ms / 1000, "o-", color=BLUE, lw=2.3, ms=5.5, mfc="white", mew=1.5,
        label="total (left)")
sl, ic, r2 = ols(N, ms / 1000)
ax.plot(N, np.polyval([sl, ic], N), ":", color=SLATE, lw=1.5,
        label=f"linear fit, $R^2$={r2:.3f}")
ax2 = ax.twinx()
ax2.plot(N, mspp, "s--", color=AMB, lw=1.9, ms=4.6, mfc="white", mew=1.3, label="per swap (right)")
ax2.set_ylabel("ms per swap", color=AMB)
ax2.tick_params(axis="y", colors=AMB)
ax2.spines["top"].set_visible(False)
ax.set_xlabel("concurrent swaps  $N$")
ax.set_ylabel("end-to-end wall clock (s)", color=BLUE)
ax.tick_params(axis="y", colors=BLUE)
ax.set_title("(a)  End-to-end execution cost", pad=8, loc="left")
h1, l1 = ax.get_legend_handles_labels(); h2, l2 = ax2.get_legend_handles_labels()
ax.legend(h1 + h2, l1 + l2, frameon=False, fontsize=8.4, loc="upper left")
ax.grid(True, axis="y", color="#ededea", lw=0.9); ax.set_axisbelow(True)
for sp in ("top",): ax.spines[sp].set_visible(False)

# ---- (b) where the time goes -----------------------------------------------------
ax = fig.add_subplot(gs[0, 1])
# group the 13 marks into the four things a reader can act on
GROUPS = [
    ("Bitcoin: fund HTLCs",      ["btcFund"],                                   AMB),
    ("Bitcoin: confirm + spend", ["btcConfirmLock", "btcRedeem", "btcConfirmRedeem"], "#E8B45A"),
    ("SPV proof construction",   ["proofsLock", "proofsRedeem"],                PURPLE),
    ("Ethereum: 5 phases",       ["evmPropose", "evmLockEth", "readCommitment",
                                  "evmMirrorLock", "evmMirrorRedeem", "evmFinalize"], BLUE),
    ("setup (keys, scripts)",    ["setup"],                                     SLATE),
]
bottom = np.zeros_like(N)
for lab, keys, col in GROUPS:
    v = np.array([sum(r["phaseMs"].get(k, 0) for k in keys) for r in R], float) / 1000
    ax.bar(N, v, bottom=bottom, width=34, color=col, edgecolor="black", lw=0.7,
           label=lab, zorder=3)
    bottom += v
ax.set_xlabel("concurrent swaps  $N$")
ax.set_ylabel("wall clock (s)")
ax.set_title("(b)  Where the time goes", pad=8, loc="left")
dom = max(GROUPS, key=lambda g: sum(R[-1]["phaseMs"].get(k, 0) for k in g[1]))
dompct = 100 * sum(R[-1]["phaseMs"].get(k, 0) for k in dom[1]) / R[-1]["endToEndMs"]
ax.text(0.03, 0.96, f"at $N$={int(N[-1])}, {dompct:.0f}% is “{dom[0]}”\n"
                    f"(sequential wallet RPC, a harness cost)",
        transform=ax.transAxes, va="top", fontsize=8.2, fontweight="bold", color=SLATE)
finish(ax, legend=True, loc="lower right")

# ---- (c) blocks consumed ---------------------------------------------------------
ax = fig.add_subplot(gs[0, 2])
ax.plot(N, ethb, "o-", color=BLUE, lw=2.2, ms=5.5, mfc="white", mew=1.5, label="Ethereum")
ax.plot(N, btcb, "s-", color=AMB, lw=2.2, ms=5.0, mfc="white", mew=1.5, label="Bitcoin")
ax.set_ylim(0, max(ethb.max(), btcb.max()) * 1.45)
ax.set_xlabel("concurrent swaps  $N$")
ax.set_ylabel("blocks consumed")
ax.set_title("(c)  Blocks, not seconds", pad=8, loc="left")
ax.text(0.03, 0.96, f"Bitcoin: {int(btcb.min())}–{int(btcb.max())} blocks for every $N$\n"
                    f"Ethereum: {int(ethb.min())}–{int(ethb.max())}\n"
                    f"minConf={CFG['minConf']} (contract requirement,\nnot a latency assumption)",
        transform=ax.transAxes, va="top", fontsize=8.2, fontweight="bold", color=SLATE)
finish(ax, legend=True, loc="lower right")

for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_endtoend_time.{ext}"), dpi=200,
                bbox_inches="tight", facecolor="white")
plt.close(fig)

# =====================================================================  COST FIGURE
fig = plt.figure(figsize=(14.6, 4.0))
gs = GridSpec(1, 3, figure=fig, width_ratios=[1.0, 1.0, 0.92],
              wspace=0.36, left=0.058, right=0.978, top=0.845, bottom=0.175)

# ---- (a) totals ------------------------------------------------------------------
ax = fig.add_subplot(gs[0, 0])
ax.plot(N, gas / 1e6, "o-", color=BLUE, lw=2.3, ms=5.5, mfc="white", mew=1.5,
        label="Ethereum gas (left)")
axr = ax.twinx()
axr.plot(N, vb / 1000, "s--", color=AMB, lw=2.1, ms=5.0, mfc="white", mew=1.4,
         label="Bitcoin vbytes (right)")
axr.set_ylabel("Bitcoin size (thousand vB)", color=AMB)
axr.tick_params(axis="y", colors=AMB); axr.spines["top"].set_visible(False)
sg, _, r2g = ols(N, gas)
sv, _, r2v = ols(N, vb)
ax.set_xlabel("concurrent swaps  $N$")
ax.set_ylabel("Ethereum gas (millions)", color=BLUE)
ax.tick_params(axis="y", colors=BLUE)
ax.set_title("(a)  Total cost, both chains", pad=8, loc="left")
h1, l1 = ax.get_legend_handles_labels(); h2, l2 = axr.get_legend_handles_labels()
ax.legend(h1 + h2, l1 + l2, frameon=False, fontsize=8.4, loc="upper left")
ax.text(0.035, 0.70, f"both linear in $N$\n$R^2$ = {r2g:.4f} (gas), {r2v:.4f} (vB)",
        transform=ax.transAxes, va="top", fontsize=8.4, fontweight="bold", color=SLATE)
ax.grid(True, axis="y", color="#ededea", lw=0.9); ax.set_axisbelow(True)
ax.spines["top"].set_visible(False)

# ---- (b) per swap ----------------------------------------------------------------
ax = fig.add_subplot(gs[0, 1])
ax.plot(N, gaspp / 1000, "o-", color=BLUE, lw=2.3, ms=5.5, mfc="white", mew=1.5,
        label="gas per swap (left)")
ax.set_ylim(gaspp.min() / 1000 * 0.955, gaspp.max() / 1000 * 1.06)
axr = ax.twinx()
axr.plot(N, vbpp, "s--", color=AMB, lw=2.1, ms=5.0, mfc="white", mew=1.4,
         label="vB per swap (right)")
axr.set_ylim(vbpp.min() * 0.955, vbpp.max() * 1.06)
axr.set_ylabel("Bitcoin vbytes per swap", color=AMB)
axr.tick_params(axis="y", colors=AMB); axr.spines["top"].set_visible(False)
ax.set_xlabel("concurrent swaps  $N$")
ax.set_ylabel("gas per swap (thousands)", color=BLUE)
ax.tick_params(axis="y", colors=BLUE)
ax.set_title("(b)  Per-swap cost is flat on both chains", pad=8, loc="left")
h1, l1 = ax.get_legend_handles_labels(); h2, l2 = axr.get_legend_handles_labels()
ax.legend(h1 + h2, l1 + l2, frameon=False, fontsize=8.4, loc="upper left")
ax.text(0.035, 0.20, f"span over a {int(N[-1]/N[0])}$\\times$ load range:\n"
                     f"{spanpct(gaspp):.2f}% gas,  {spanpct(vbpp):.2f}% vbytes",
        transform=ax.transAxes, va="top", fontsize=8.4, fontweight="bold", color=GREEN)
ax.grid(True, axis="y", color="#ededea", lw=0.9); ax.set_axisbelow(True)
ax.spines["top"].set_visible(False)

# ---- (c) what Bitcoin actually charged -------------------------------------------
ax = fig.add_subplot(gs[0, 2])
fund_vb = np.array([r["fundVbytes"] / r["N"] for r in R], float)
spend_vb = np.array([r["spendVbytes"] / r["N"] for r in R], float)
ax.bar(N, fund_vb, width=34, color=AMB, edgecolor="black", lw=0.7,
       label="funding + OP\\_RETURN", zorder=3)
ax.bar(N, spend_vb, bottom=fund_vb, width=34, color="#E8B45A", edgecolor="black", lw=0.7,
       label="redeem leaf spend", zorder=3)
ax.set_xlabel("concurrent swaps  $N$")
ax.set_ylabel("Bitcoin vbytes per swap")
ax.set_ylim(0, (fund_vb + spend_vb).max() * 1.42)
ax.set_title("(c)  Bitcoin footprint per swap", pad=8, loc="left")
ax.text(0.03, 0.965, f"fund {fund_vb.mean():.0f} vB + spend {spend_vb.mean():.0f} vB "
                     f"= {(fund_vb+spend_vb).mean():.0f} vB\n"
                     f"fee paid {feepp.mean():,.0f} sat/swap "
                     f"at {CFG['fundFeeRateSatPerVb']} sat/vB",
        transform=ax.transAxes, va="top", fontsize=8.2, fontweight="bold", color=SLATE)
finish(ax, legend=True, loc="lower right")

for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_endtoend_cost.{ext}"), dpi=200,
                bbox_inches="tight", facecolor="white")
plt.close(fig)

print(f"wrote fig_endtoend_time.{{pdf,png}} and fig_endtoend_cost.{{pdf,png}}  "
      f"({len(R)} levels, N={int(N[0])}-{int(N[-1])})")
print(f"  time      {ms[0]/1000:.1f}s -> {ms[-1]/1000:.1f}s   per-swap {mspp[0]:.1f} -> {mspp[-1]:.1f} ms")
print(f"  gas/swap  {gaspp.min():,.0f}-{gaspp.max():,.0f}  span {spanpct(gaspp):.2f}%")
print(f"  vB/swap   {vbpp.min():.1f}-{vbpp.max():.1f}     span {spanpct(vbpp):.2f}%")
print(f"  blocks    eth {int(ethb.min())}-{int(ethb.max())}   btc {int(btcb.min())}-{int(btcb.max())}")
