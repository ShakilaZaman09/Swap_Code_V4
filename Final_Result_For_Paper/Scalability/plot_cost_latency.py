#!/usr/bin/env python3
"""
Combined per-state cost + latency figure for the V4 SwapStateMachineV2:
  (a) Ethereum gas per state — base (happy + atomicity, incl. C9) vs full (+dependability).
      DIFFERS FROM v2: Propose is now shown (v2 omitted it, hiding the largest single
      call), and mirrorBtcRefund is shown because under C9 the ETH refund is NOT
      reachable without it — plotting Refund alone would understate V4's abort path.
      The y-limit is derived from the data, not hardcoded as v2's 120000, which
      Propose (~138k) would clip.
  (b) Bitcoin tx size per state — with vs without the folded OP_RETURN commitment.
  (c) Per-state protocol ON-CHAIN latency — mean of N real swaps (Hardhat + Core regtest);
      bar = mean, whiskers = min-max. Funder-wallet coin-selection is off-path/excluded.

The BASE variant is SwapStateMachineBaseV4, which keeps C9 evidence-carried settlement,
so the amber segment is the dependability layer ALONE and not the C9 protocol change.

Data: base_vs_full.json + per_state_cost.json + latency_states.json  (all real runs).
Out:  fig_cost_latency.{pdf,png}

PROVENANCE. Every number is read from those three JSONs; this file contains no data
literal (its only numeric constants are font sizes, line widths, axis ratios and the
/1000 "k" divisor). base_vs_full.json and per_state_cost.json were re-generated against
the live testbed immediately before this render, and both harnesses self-check the
happy, abort-via-B3 and refund-at-B0 paths on BOTH contracts (all PASS). The panel (c)
stats were verified to recompute exactly from the 50 raw per-run records in
latency_states.json["allRuns"], so the caption's N is the N that actually ran.
"""
import json, os
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch
from matplotlib.ticker import FuncFormatter

HERE = os.path.dirname(os.path.abspath(__file__))
BF = json.load(open(os.path.join(HERE, "base_vs_full.json"))); base, full = BF["base"], BF["full"]
V = json.load(open(os.path.join(HERE, "per_state_cost.json")))["btcVbytesByState"]
Lj = json.load(open(os.path.join(HERE, "latency_states.json")))
S, NRUN = Lj["stats"], Lj["runs"]
W = Lj["offPathFundWallet"]["mean"]

# Fee-market snapshot (fx_rates.json) -> secondary USD axis on panels (a) and (b).
# USD is a LINEAR rescale of gas and of vbytes, so the twin axis re-labels the SAME
# bars; no second series is drawn and no number is duplicated.
FX = json.load(open(os.path.join(HERE, "fx_rates.json")))
USD_PER_GAS = FX["ethUsd"] * FX["gasGwei"] * 1e-9      # gwei -> ETH -> USD
USD_PER_VB  = FX["btcUsd"] * FX["satPerVb"] * 1e-8     # sat  -> BTC -> USD
# NB: a literal "$" is a mathtext delimiter in matplotlib, so every dollar sign that
# reaches a text artist must be escaped or the label renders in italic math.
D = r"\$"
FX_NOTE = (f"ETH {D}{FX['ethUsd']:,.0f} @ {FX['gasGwei']:g} gwei · "
           f"BTC {D}{FX['btcUsd']:,.0f} @ {FX['satPerVb']:g} sat/vB · {FX['asOf']}")

def add_usd_axis(host, rate, label, decimals):
    """Twin y-axis expressing the host axis in USD. Limits are the host's, scaled by
    `rate`, so the two axes describe the same bars. `decimals` is fixed per axis: a
    range-dependent format produces duplicate labels (e.g. two ticks both '$0.01')."""
    tw = host.twinx()
    lo, hi = host.get_ylim()
    tw.set_ylim(lo * rate, hi * rate)
    tw.set_ylabel(label, fontsize=11, fontweight="bold")
    tw.yaxis.set_major_formatter(
        FuncFormatter(lambda v, _: f"{D}{v:,.{decimals}f}"))
    tw.tick_params(axis="y", labelsize=9.0, colors="#4A4A4A")
    tw.yaxis.label.set_color("#4A4A4A")
    tw.grid(False)                       # never grid over the bars
    tw.set_zorder(0)                     # keep bars (zorder=3) on top
    for sp in tw.spines.values():
        sp.set_color("black"); sp.set_linewidth(1.3)
    return tw

BLUE, AMBER, BTC = "#1B5FA6", "#E1A730", "#1B9E77"
USDC = "#6A4C93"          # fiat-cost bars, deliberately outside the resource palette
BW, GRP = 0.34, 0.19      # grouped-bar width and half-offset from the tick
plt.rcParams.update({
    "font.size": 11, "font.weight": "bold", "axes.labelsize": 12, "axes.labelweight": "bold",
    "axes.edgecolor": "black", "axes.linewidth": 1.3, "text.color": "black", "axes.labelcolor": "black",
    "xtick.color": "black", "ytick.color": "black", "xtick.labelsize": 8.8, "ytick.labelsize": 9.5,
    "pdf.fonttype": 42, "ps.fonttype": 42,
})

fig, ax = plt.subplots(1, 3, figsize=(18.4, 5.4), gridspec_kw={"width_ratios": [1.45, 0.72, 1.25]})

# ---------- (a) ETH gas: base vs full ----------
a = ax[0]
rows = [("propose", "Propose"), ("lockEth", "Lock ETH"), ("mirrorBtcLock", "BTC Lock\nMirror"),
        ("mirrorBtcRedeem", "BTC Redeem\nMirror"), ("finalizeRedeem", "Finalize\nRedeem"),
        ("mirrorBtcRefund", "BTC Refund\nMirror"), ("refund", "Refund")]
labels = [r[1] for r in rows]
b = [base[r[0]] for r in rows]
dep = [full[r[0]] - base[r[0]] for r in rows]
xs = [x - GRP for x in range(len(rows))]                 # resource bars, left of centre
xu = [x + GRP for x in range(len(rows))]                 # USD bars, right of centre
ymax_a = max(bv + dv for bv, dv in zip(b, dep))          # derived, never clipped
a.bar(xs, b, color=BLUE, edgecolor="black", lw=1.1, width=BW, zorder=3, label="Base (happy path + atomicity)")
a.bar(xs, dep, bottom=b, color=AMBER, edgecolor="black", lw=1.1, width=BW, hatch="////", zorder=3, label="+ Fault tolerance (recovery, guards, liveness)")
for x, bv, dv in zip(xs, b, dep):
    a.text(x, bv / 2, f"{bv/1000:.0f}k", ha="center", va="center", fontsize=8.0, fontweight="bold", color="white")
    # label the amber segment only when it is tall enough to hold text legibly;
    # a solid chip keeps the number readable over the hatch
    if dv >= 0.055 * ymax_a:
        a.text(x, bv + dv / 2, f"+{dv/1000:.0f}k", ha="center", va="center",
               fontsize=7.4, fontweight="bold", color="#3A2A00", zorder=6,
               bbox=dict(fc="white", ec="none", alpha=0.92, pad=1.2, boxstyle="round,pad=0.20"))
    a.text(x, bv + dv + ymax_a * 0.018, f"{bv+dv:,}", ha="center", va="bottom",
           fontsize=7.4, fontweight="bold", color=BLUE)
a.set_xticks(list(range(len(rows)))); a.set_xticklabels(labels, fontsize=8.0)
a.set_ylabel("Ethereum gas used"); a.set_ylim(0, ymax_a * 1.20)
a.set_xlabel("(a) ETH gas per state — with and without fault tolerance")
a2 = add_usd_axis(a, USD_PER_GAS, "cost (USD)", 3)
usd_a = [(bv + dv) * USD_PER_GAS for bv, dv in zip(b, dep)]
a2.bar(xu, usd_a, color=USDC, edgecolor="black", lw=1.1, width=BW, zorder=4, label="Fiat cost (USD)")
# the USD value goes INSIDE its own bar: above-bar labels for the two grouped series
# are wider than the 0.34 bar pitch and collide
for x, u in zip(xu, usd_a):
    a2.text(x, u / 2, f"{D}{u:.3f}", ha="center", va="center", rotation=90,
            fontsize=7.8, fontweight="bold", color="white", zorder=6)
a.legend(handles=a.get_legend_handles_labels()[0] + a2.get_legend_handles_labels()[0],
         loc="upper right", fontsize=7.2, frameon=True, framealpha=0.96)

# ---------- (b) BTC tx size: with/without OP_RETURN ----------
c = ax[1]
lock_base = V["Lock (no OP_RETURN)"]; opr = V["Lock (+OP_RETURN)"] - V["Lock (no OP_RETURN)"]
bvals = [lock_base, V["Redeem"], V["Refund"]]; seg = [opr, 0, 0]
xb = [x - GRP for x in range(3)]; xbu = [x + GRP for x in range(3)]
c.bar(xb, bvals, color=BTC, edgecolor="black", lw=1.1, width=BW, zorder=3, label="Base tx (no OP_RETURN)")
c.bar(xb, seg, bottom=bvals, color=AMBER, edgecolor="black", lw=1.1, width=BW, zorder=3, label="+ OP_RETURN")
for x, bs, op in zip(xb, bvals, seg):
    c.text(x, bs / 2, f"{bs}", ha="center", va="center", fontsize=8.4, fontweight="bold", color="white")
    c.text(x, bs + op + 4, f"{bs+op} vB", ha="center", va="bottom", fontsize=8.0, fontweight="bold")
c.set_xticks(list(range(3))); c.set_xticklabels(["BTC Lock +\nETH Lock Mirror", "Redeem", "Refund"], fontsize=8.6)
c.set_ylabel("Bitcoin tx size (vbytes)"); c.set_ylim(0, (lock_base + opr) * 1.26)
c.set_xlabel("(b) BTC tx size per state")
c2 = add_usd_axis(c, USD_PER_VB, "cost (USD)", 2)
usd_b = [(bs + op) * USD_PER_VB for bs, op in zip(bvals, seg)]
c2.bar(xbu, usd_b, color=USDC, edgecolor="black", lw=1.1, width=BW, zorder=4, label="Fiat cost (USD)")
for x, u in zip(xbu, usd_b):
    c2.text(x, u / 2, f"{D}{u:.2f}", ha="center", va="center", rotation=90,
            fontsize=8.4, fontweight="bold", color="white", zorder=6)
c.legend(handles=c.get_legend_handles_labels()[0] + c2.get_legend_handles_labels()[0],
         loc="upper right", fontsize=7.2, frameon=True, framealpha=0.96)

# ---------- (c) per-state on-chain latency ----------
d = ax[2]
lstates = [("propose", "Propose", "ETH"), ("lockEth", "Lock ETH", "ETH"), ("btcLock", "BTC Lock", "BTC"),
           ("mirrorBtcLock", "BTC Lock\nMirror", "ETH"), ("btcRedeem", "BTC Redeem", "BTC"),
           ("mirrorBtcRedeem", "BTC Redeem\nMirror", "ETH"), ("finalizeRedeem", "Finalize\nRedeem", "ETH")]
llab = [s[1] for s in lstates]
mean = [S[s[0]]["mean"] for s in lstates]
lo = [S[s[0]]["mean"] - S[s[0]]["min"] for s in lstates]
hi = [S[s[0]]["max"] - S[s[0]]["mean"] for s in lstates]
lcols = [BLUE if s[2] == "ETH" else BTC for s in lstates]
xd = range(len(lstates))
d.bar(xd, mean, color=lcols, edgecolor="black", lw=1.0, width=0.5, zorder=3,
      yerr=[lo, hi], error_kw=dict(ecolor="#222", elinewidth=1.9, capsize=4.5, capthick=1.9, zorder=5))
ymax = max(m + h for m, h in zip(mean, hi))
for x, m, hh, col in zip(xd, mean, hi, lcols):
    # label takes the colour of its own bar (i.e. of the chain the state runs on);
    # v2 keyed this off a hardcoded latency threshold, which is not a property of the state
    d.text(x, m + hh + ymax * 0.02, f"{m:.1f} ms", ha="center", va="bottom", fontsize=8.2,
           fontweight="bold", color=col)
d.set_xticks(list(xd))
d.set_xticklabels([l.replace(chr(10), " ") for l in llab], fontsize=7.6, rotation=20, ha="right", rotation_mode="anchor")
d.set_ylabel("On-chain latency (ms)"); d.set_ylim(0, ymax * 1.16)
d.set_xlabel(f"(c) Per-state latency (happy swap) — mean of {NRUN} swaps")
d.legend(handles=[Patch(fc=BLUE, ec="black", label="Ethereum (Hardhat)"),
                  Patch(fc=BTC, ec="black", label="Bitcoin (Core regtest)")],
         loc="upper left", fontsize=8.0, frameon=True, framealpha=0.96)

for axx in ax.flat:
    axx.grid(True, axis="y", which="both", color="#ededea", lw=0.8); axx.set_axisbelow(True)
    for sp in axx.spines.values(): sp.set_color("black"); sp.set_linewidth(1.3)

fig.tight_layout(w_pad=3.4)
# NOTE: the fee-market snapshot is no longer drawn on the figure. FX_NOTE is printed
# to stdout instead, and MUST be restated in the caption -- the USD axes are a
# point-in-time quote while the gas/vbyte axes are not.
for ext in ("png", "pdf"):
    fig.savefig(os.path.join(HERE, f"fig_cost_latency.{ext}"), dpi=200, bbox_inches="tight")
plt.close(fig)
print(f"wrote fig_cost_latency.{{png,pdf}}   N={NRUN} swaps, off-path funder wallet mean {W:.1f} ms")
print(f"panel (a) tallest bar = {ymax_a:,} gas (propose), ylim 0..{ymax_a*1.20:,.0f}")
print(f"panel (c) tallest whisker = {ymax:.2f} ms, ylim 0..{ymax*1.16:.2f}")
