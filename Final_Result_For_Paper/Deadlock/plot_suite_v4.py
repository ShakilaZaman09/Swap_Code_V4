#!/usr/bin/env python3
"""
Performance matrix for the V4 deadlock suite, from REAL runs on a live Hardhat EVM and
Bitcoin Core regtest (scripts/deadlockV4Suite.ts -> deadlock_suite_v4.json).

  (a) recovery gas per condition, stacked by the primitives that composed the discharge
  (b) recovery gas per primitive (mean, min-max whisker, n), attributed PER OPERATION
  (c) recovery latency: measured transitions to terminal, and the gating deadline waited on
  (d) detection -> resolution: the seven v2 cause classes against the primitives that
      resolved them

PROVENANCE. Every number is read from deadlock_suite_v4.json; this file holds no data
literal. Panel (c)'s gating deadline is derived from the primitives each run executed.
"""
import json, os, collections
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "deadlock_suite_v4.json")))
rows, summary = D["rows"], D["summary"]

PRIM = [("R1", "#1B5FA6", "R1 refund"), ("R2", "#1E8449", "R2 finalize"),
        ("R3b", "#C0392B", "R3b BTC reorg"), ("R3e", "#E1A730", "R3e ETH reorg"),
        ("R4", "#7D3C98", "R4 dispute"), ("R5", "#E67E22", "R5 reject")]
COL = {k: c for k, c, _ in PRIM}
# the seven v2 cause classes, with their table symbols
CAUSE = {"ab": ("abandon", r"$\oslash$"), "rg": ("reorg", r"$\circlearrowleft$"),
         "rc": ("race", r"$\nearrow\!\!\!\swarrow$"), "ev": ("evict", r"$\rightharpoondown$"),
         "st": ("stall", r"$\rightsquigarrow$"), "vf": ("verify", r"$\times$"),
         "bd": ("boundary", r"$\diamond$")}

BYP = collections.defaultdict(list)
for r in rows:
    for og in r.get("opGas", []):
        BYP[og["op"].split(":")[0]].append(og["gas"])

plt.rcParams.update({
    "font.size": 11, "font.weight": "bold", "axes.labelsize": 11.5, "axes.labelweight": "bold",
    "axes.edgecolor": "black", "axes.linewidth": 1.25, "text.color": "black", "axes.labelcolor": "black",
    "xtick.color": "black", "ytick.color": "black", "xtick.labelsize": 9, "ytick.labelsize": 9,
    "pdf.fonttype": 42, "ps.fonttype": 42,
})


def panel_a(a):
    """Per-condition gas, one bar per condition in catalogue order.

    The bar is coloured by the primitive that OPENS the recovery, not the one that closes
    it. Colouring by the closing primitive would hide R3b entirely: clearing the Bitcoin
    hold never settles the escrow, so it is never last -- but it is always first when it
    runs, and it is the reason those conditions cost more.
    """
    heights = [r["rollbackGas"] / 1000 for r in rows]
    colours = [COL[r["primitives"][0]] if r["primitives"] else "#cfd6d8" for r in rows]
    a.bar(range(len(rows)), [h if h else 0.6 for h in heights], color=colours,
          edgecolor="black", lw=0.8, width=0.78, zorder=3)
    a.set_xticks(range(len(rows)))
    a.set_xticklabels([r["id"].replace("D-", "") for r in rows], rotation=90, fontsize=6.0)
    a.set_ylabel("recovery gas  ($\\times10^3$)", labelpad=2)
    # same labelpad as (b)/(c) so the three x-axis captions sit on one baseline
    a.set_xlabel("deadlock conditions", labelpad=8)
    a.set_title("(a) Recovery gas per condition" if ACD else
                f"(a) Recovery gas per condition — all {len(rows)} discharge",
                fontsize=10.8 if ACD else 11, fontweight="bold")
    used = {r["primitives"][0] for r in rows if r["primitives"]}
    a.legend(handles=[Patch(fc=c, ec="black", label=l) for k, c, l in PRIM if k in used] +
                     [Patch(fc="#cfd6d8", ec="black", label="rejected at setup")],
             fontsize=7.2, ncol=2, loc="upper left", framealpha=0.95)
    a.grid(True, axis="y", color="#ededea", lw=0.8); a.set_axisbelow(True)


def panel_b(b):
    keys = [k for k, _, _ in PRIM if k in BYP]
    mean = [sum(BYP[k]) / len(BYP[k]) / 1000 for k in keys]
    lo = [(sum(BYP[k]) / len(BYP[k]) - min(BYP[k])) / 1000 for k in keys]
    hi = [(max(BYP[k]) - sum(BYP[k]) / len(BYP[k])) / 1000 for k in keys]
    b.bar(range(len(keys)), mean, color=[COL[k] for k in keys], edgecolor="black", lw=1.1,
          width=0.62, zorder=3, yerr=[lo, hi],
          error_kw=dict(ecolor="#222", elinewidth=1.8, capsize=5, capthick=1.8, zorder=5))
    for i, k in enumerate(keys):
        b.text(i, mean[i] + hi[i] + max(mean) * 0.05, f"{mean[i]:.0f}k\n(n={len(BYP[k])})",
               ha="center", va="bottom", fontsize=8.2, fontweight="bold")
    b.set_xticks(range(len(keys))); b.set_xticklabels(keys, fontsize=10)
    b.set_ylabel("recovery gas  ($\\times10^3$)")
    b.set_ylim(0, max(m + h for m, h in zip(mean, hi)) * 1.32)
    b.set_title("(b) Recovery gas per primitive — per operation executed",
                fontsize=11, fontweight="bold")
    b.grid(True, axis="y", color="#ededea", lw=0.8); b.set_axisbelow(True)


def panel_c(c):
    steps = collections.Counter(r["steps"] for r in rows)

    def gate(r):
        p = set(r["primitives"])
        if "R3b" in p: return "$T_{RB}$"
        if "R3e" in p: return "$T_R,T_E$"
        if "R1" in p:  return "$T_E$"
        if "R5" in p:  return "$T_D$"
        return "none"

    gates = collections.Counter(gate(r) for r in rows)
    sk = sorted(steps)
    gk = [g for g in ["$T_{RB}$", "$T_R,T_E$", "$T_E$", "$T_D$", "none"] if g in gates]
    gap = 1.7 if ACD else 1.3
    xs = list(range(len(sk))) + [len(sk) + 1.0 + gap * i for i in range(len(gk))]
    vals = [steps[k] for k in sk] + [gates[k] for k in gk]
    cols = ["#1B5FA6"] * len(sk) + ["#C0392B", "#E1A730", "#1B5FA6", "#E67E22", "#9aa0a6"][:len(gk)]
    c.bar(xs, vals, color=cols, edgecolor="black", lw=1.0, width=0.62, zorder=3)
    for x, v in zip(xs, vals):
        c.text(x, v + max(vals) * 0.03, str(v), ha="center", va="bottom", fontsize=9, fontweight="bold")
    c.axvline(len(sk) - 0.15, ls=":", lw=1.4, color="#888", zorder=2)
    c.set_xticks(xs); c.set_xticklabels([str(k) for k in sk] + gk, fontsize=8.8)
    c.set_ylabel("# deadlock conditions", labelpad=2); c.set_ylim(0, max(vals) * 1.20)
    c.set_xlabel("steps to terminal      |      gating deadline" if ACD else
                 "transitions to terminal (steps)          |          gating deadline", labelpad=8)
    c.set_title(f"(c) Recovery latency — all settle in $\\leq${summary['maxSteps']} steps" if ACD
                else f"(c) Recovery latency — all {summary['conditions']} settle in "
                     f"$\\leq${summary['maxSteps']} steps",
                fontsize=10.4 if ACD else 11, fontweight="bold")
    c.grid(True, axis="y", color="#ededea", lw=0.8); c.set_axisbelow(True)


def panel_d(d):
    """The seven v2 cause classes against the primitives that resolved them."""
    # Each CONDITION is counted exactly once, under the primitive that OPENED its recovery,
    # so the rows sum to the 30 conditions the axis names. Counting every primitive
    # application instead totals 36 -- a condition that chains R3b then R1 would be counted
    # twice, and the three rejected at setup (which run no primitive) not at all.
    SETUP = ("none", "#cfd6d8", "rejected at setup (no recovery run)")
    mat = collections.defaultdict(collections.Counter)
    n_cond = collections.Counter()
    for r in rows:
        n_cond[r["cause"]] += 1
        mat[r["cause"]][r["primitives"][0] if r["primitives"] else "none"] += 1
    causes = sorted(n_cond, key=lambda k: -n_cond[k])
    ypos = list(range(len(causes)))
    left = [0] * len(causes)
    for k, col, lab in list(PRIM) + [SETUP]:
        w = [mat[cz][k] for cz in causes]
        if not any(w):
            continue
        d.barh(ypos, w, left=left, color=col, edgecolor="black", lw=0.9, zorder=3, label=lab)
        for i, (wi, li) in enumerate(zip(w, left)):
            if wi:
                d.text(li + wi / 2, i, str(wi), ha="center", va="center", fontsize=8.4,
                       fontweight="bold", color="#333" if k == "none" else "white")
        left = [l + wi for l, wi in zip(left, w)]
    assert sum(left) == len(rows), f"rows sum to {sum(left)}, expected {len(rows)}"
    d.set_yticks(ypos)
    d.set_yticklabels([(CAUSE[cz][0] if ACD else f"{CAUSE[cz][1]} {CAUSE[cz][0]}")
                       for cz in causes], fontsize=9.5)
    d.invert_yaxis(); d.set_xlim(0, max(max(left), 1) * 1.12)
    # the legend is as wide as the axis, so it must sit BELOW the last row rather than on
    # top of it -- otherwise it hides `race`, which is a single-condition bar.
    d.set_ylim(len(causes) - 0.5 + 1.30, -0.6)
    d.set_xlabel("# of deadlock conditions", labelpad=8)
    d.xaxis.set_major_locator(plt.MaxNLocator(integer=True))
    d.set_ylabel("detected fault cause", labelpad=3)
    d.set_title(f"(b) Detection $\\rightarrow$ resolution" if ACD else
                "(d) Detection $\\rightarrow$ resolution (seven cause classes)",
                fontsize=10.4 if ACD else 11, fontweight="bold")
    d.legend(fontsize=7.4, ncol=2, loc="lower right", framealpha=0.95)
    d.grid(True, axis="x", color="#ededea", lw=0.8); d.set_axisbelow(True)


# ACD=1 renders a compact three-panel variant (a, c, d) in one row. Panel (b) is dropped:
# per-primitive cost is a single sentence in the text, whereas (a)/(c)/(d) each carry a
# claim that needs a picture -- per-condition cost, the bound, and the cause coverage.
ACD = os.environ.get("ACD") == "1"
if ACD:
    # A single wspace cannot both leave room for (b)'s y-label on its left and tighten the
    # (b)-(c) gap on its right, so the two gutters are nested and set independently.
    from matplotlib.gridspec import GridSpec
    fig = plt.figure(figsize=(19.0, 4.7))
    outer = GridSpec(1, 2, figure=fig, wspace=0.22, width_ratios=[1.50, 2.26])
    right = outer[0, 1].subgridspec(1, 2, wspace=0.22, width_ratios=[1.12, 1.00])
    axs = [fig.add_subplot(outer[0, 0]), fig.add_subplot(right[0]), fig.add_subplot(right[1])]
    panel_a(axs[0]); panel_d(axs[1]); panel_c(axs[2])
    used = list(axs)
else:
    fig, axs = plt.subplots(2, 2, figsize=(15.6, 9.4))
    fig.subplots_adjust(hspace=0.58, wspace=0.22)
    panel_a(axs[0][0]); panel_b(axs[0][1]); panel_c(axs[1][0]); panel_d(axs[1][1])
    used = list(axs.flat)
for axx in used:
    for sp in axx.spines.values():
        sp.set_color("black"); sp.set_linewidth(1.25)

stem = "fig_deadlock_suite_v4_acd" if ACD else "fig_deadlock_suite_v4"
for ext in ("png", "pdf"):
    fig.savefig(os.path.join(HERE, f"{stem}.{ext}"), dpi=200, bbox_inches="tight")
plt.close(fig)
print(f"wrote {stem}.{{png,pdf}} | {summary['resolved']}/{summary['conditions']} resolved, "
      f"max steps {summary['maxSteps']}, {summary['conserved']}/{summary['conditions']} conserving")
print("per-primitive n:", {k: len(v) for k, v in BYP.items()})
print("causes:", summary["causes"])
