#!/usr/bin/env python3
"""
Deadlock-freedom figure for the V4 protocol, from REAL runs on a live Hardhat EVM and
Bitcoin Core regtest (scripts/deadlockMetricsV4.ts -> deadlock_v4.json). Four panels:

  (a) recovery gas per condition, stacked by the primitives that composed the discharge
  (b) recovery gas per primitive (mean, min-max whisker, n) -- attributed PER OPERATION,
      because a V4 discharge can chain primitives (e.g. R3b then R1)
  (c) recovery latency: measured transitions to terminal, and the gating deadline waited on
  (d) detection -> resolution: fault cause against the primitives that resolved it

PROVENANCE. Every number is read from deadlock_v4.json; this file contains no data
literal. Panel (c)'s gating deadline is DERIVED from the primitives each run actually
executed (R3b waits T_RB, R3e waits T_R/T_E, R1 waits T_E, R5 the proposal deadline,
R2/R4 nothing), so it reflects the measured discharge rather than an asserted bound.
"""
import json, os, collections
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "deadlock_v4.json")))
rows, summary = D["rows"], D["summary"]

PRIM = [("R1", "#1B5FA6", "R1 refund"), ("R2", "#1E8449", "R2 finalize"),
        ("R3b", "#C0392B", "R3b BTC reorg"), ("R3e", "#E1A730", "R3e ETH reorg"),
        ("R4", "#7D3C98", "R4 dispute"), ("R5", "#E67E22", "R5 reject")]
COL = {k: c for k, c, _ in PRIM}
CAUSE = {"ab": "abandon", "st": "stall", "rc": "race", "rg": "reorg"}

# per-operation gas, keyed by primitive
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
    """Recovery gas per condition, STACKED by the primitives that composed the discharge.

    Colouring only by the final primitive hides real work: R3b (resolveBtcReorg) clears
    the Bitcoin hold but never settles the escrow, so it is never last and would never
    appear, despite running in all 13 D-BR.* conditions. Stacking shows each primitive
    that was actually executed, and the segment heights are its measured gas.
    """
    # catalogue order (as read from deadlock_conditions_v4.csv), so a bar can be looked up
    # against the condition table rather than hunted for by height
    srt = rows
    for i, r in enumerate(srt):
        bottom = 0.0
        for og in r["opGas"]:
            k = og["op"].split(":")[0]
            h = og["gas"] / 1000
            a.bar(i, h, bottom=bottom, color=COL[k], edgecolor="black", lw=0.7, zorder=3)
            bottom += h
    a.set_xticks(range(len(srt)))
    a.set_xticklabels([r["id"] for r in srt], rotation=60, ha="right", fontsize=6.4)
    a.set_ylabel("recovery gas  ($\\times10^3$)")
    a.set_title(f"(a) Recovery gas per condition — all {len(rows)} states discharge",
                fontsize=11, fontweight="bold")
    used = {og["op"].split(":")[0] for r in rows for og in r["opGas"]}
    a.legend(handles=[Patch(fc=c, ec="black", label=l) for k, c, l in PRIM if k in used],
             fontsize=7.4, ncol=2, loc="upper left", framealpha=0.95)
    a.grid(True, axis="y", color="#ededea", lw=0.8); a.set_axisbelow(True)


def panel_b(b):
    """Gas per recovery primitive, attributed to the operation that incurred it."""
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
    """Transitions to terminal, and the protocol deadline each discharge waited on."""
    steps = collections.Counter(r["steps"] for r in rows)

    def gate(r):
        p = set(r["primitives"])
        if "R3b" in p: return "$T_{RB}$"
        if "R3e" in p: return "$T_R,T_E$"
        if "R1" in p:  return "$T_E$"
        if "R5" in p:  return "deadline"
        return "none"

    gates = collections.Counter(gate(r) for r in rows)
    sk = sorted(steps)
    gk = [g for g in ["$T_{RB}$", "$T_R,T_E$", "$T_E$", "deadline", "none"] if g in gates]
    xs = list(range(len(sk))) + [len(sk) + 1.0 + 1.3 * i for i in range(len(gk))]
    vals = [steps[k] for k in sk] + [gates[k] for k in gk]
    cols = ["#1B5FA6"] * len(sk) + ["#C0392B", "#E1A730", "#1B5FA6", "#E67E22", "#9aa0a6"][:len(gk)]
    c.bar(xs, vals, color=cols, edgecolor="black", lw=1.0, width=0.62, zorder=3)
    for x, v in zip(xs, vals):
        c.text(x, v + max(vals) * 0.03, str(v), ha="center", va="bottom",
               fontsize=9, fontweight="bold")
    c.axvline(len(sk) - 0.15, ls=":", lw=1.4, color="#888", zorder=2)
    c.set_xticks(xs); c.set_xticklabels([str(k) for k in sk] + gk, fontsize=8.8)
    c.set_ylabel("# deadlock conditions"); c.set_ylim(0, max(vals) * 1.20)
    c.set_xlabel("transitions to terminal (steps)          |          gating deadline", labelpad=8)
    c.set_title(f"(c) Recovery latency — all {summary['conditions']} settle in "
                f"$\\leq${summary['maxSteps']} steps", fontsize=11, fontweight="bold")
    c.grid(True, axis="y", color="#ededea", lw=0.8); c.set_axisbelow(True)


def panel_d(d):
    """Which primitives resolved which class of fault."""
    mat = collections.defaultdict(collections.Counter)
    for r in rows:
        for p in r["primitives"]:
            mat[r["cause"]][p] += 1
    causes = sorted(mat, key=lambda k: -sum(mat[k].values()))
    ypos = list(range(len(causes)))
    left = [0] * len(causes)
    for k, col, lab in PRIM:
        w = [mat[cz][k] for cz in causes]
        if not any(w):
            continue
        d.barh(ypos, w, left=left, color=col, edgecolor="black", lw=0.9, zorder=3, label=lab)
        for i, (wi, li) in enumerate(zip(w, left)):
            if wi:
                d.text(li + wi / 2, i, str(wi), ha="center", va="center",
                       fontsize=8.4, fontweight="bold", color="white")
        left = [l + wi for l, wi in zip(left, w)]
    for i, cz in enumerate(causes):
        d.text(left[i] + 0.3, i, f"n={sum(mat[cz].values())}", va="center",
               fontsize=8.2, fontweight="bold")
    d.set_yticks(ypos); d.set_yticklabels([CAUSE.get(cz, cz) for cz in causes], fontsize=10)
    d.invert_yaxis(); d.set_xlim(0, max(left) * 1.18)
    d.set_xlabel(f"# primitive applications across the {len(rows)} conditions", labelpad=8)
    d.set_ylabel("detected fault cause")
    d.set_title("(d) Detection $\\rightarrow$ resolution (cause $\\rightarrow$ primitive)",
                fontsize=11, fontweight="bold")
    d.legend(fontsize=7.4, ncol=2, loc="lower right", framealpha=0.95)
    d.grid(True, axis="x", color="#ededea", lw=0.8); d.set_axisbelow(True)


fig, axs = plt.subplots(2, 2, figsize=(15.6, 9.2))
fig.subplots_adjust(hspace=0.52, wspace=0.22)
panel_a(axs[0][0]); panel_b(axs[0][1]); panel_c(axs[1][0]); panel_d(axs[1][1])
for axx in axs.flat:
    for sp in axx.spines.values():
        sp.set_color("black"); sp.set_linewidth(1.25)

for ext in ("png", "pdf"):
    fig.savefig(os.path.join(HERE, f"fig_deadlock_v4.{ext}"), dpi=200, bbox_inches="tight")
plt.close(fig)
print(f"wrote fig_deadlock_v4.{{png,pdf}} | {summary['resolved']}/{summary['conditions']} resolved, "
      f"max steps {summary['maxSteps']}, {summary['conserved']}/{summary['conditions']} conserving")
print("per-primitive n:", {k: len(v) for k, v in BYP.items()})
