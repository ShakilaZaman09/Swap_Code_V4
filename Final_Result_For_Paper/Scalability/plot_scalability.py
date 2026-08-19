#!/usr/bin/env python3
"""
SCALABILITY figure for SwapStateMachineV2 (V4) — IEEE double-column.

Three panels, every value traced to a JSON produced by a real run on Hardhat EVM +
Bitcoin Core regtest:

  (a) COST INVARIANCE   gas per swap vs concurrency, mean with 95% CI.
                        sweep_stats.json  (10 repetitions per level)
  (b) CAPACITY CEILING  swaps per block, measured packing under a real 30M block gas
                        limit vs the value derived from per-swap gas; Bitcoin's ceiling
                        drawn alongside.  saturation.json + sweep_stats.json
  (c) ISOLATION         per-swap latency, paired contrasts against matched controls, so
                        "more work in the window" is separated from genuine coupling.
                        isolation.json
  (d) ADVERSARIAL LOAD  honest throughput under a rising share of rejected traffic, and
                        what the attacker pays for it.  adversarial_load.json

Out: fig_scalability.{pdf,png}
"""
import json, os, statistics as S
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D

HERE = os.path.dirname(os.path.abspath(__file__))
SW = json.load(open(os.path.join(HERE, "sweep_stats.json")))
SA = json.load(open(os.path.join(HERE, "saturation.json")))
IS = json.load(open(os.path.join(HERE, "isolation.json")))
AD = json.load(open(os.path.join(HERE, "adversarial_load.json")))

INK, MUTED, GRID = "#0b0b0b", "#6f6e6a", "#dcdbd4"
BLUE, GREEN, AMBER, RED, PURPLE = "#1B5FA6", "#1B9E77", "#E1A730", "#C0392B", "#5B4B9A"
W = 7.16

plt.rcParams.update({
    "font.size": 8, "axes.titlesize": 8.6, "axes.labelsize": 8.2,
    "axes.titleweight": "bold", "axes.labelweight": "bold",
    "legend.fontsize": 6.6, "xtick.labelsize": 7.4, "ytick.labelsize": 7.4,
    "axes.edgecolor": "black", "axes.linewidth": 0.9,
    "pdf.fonttype": 42, "ps.fonttype": 42,
})

fig, axes = plt.subplots(2, 2, figsize=(W, 4.72),
                         gridspec_kw={"wspace": 0.30, "hspace": 0.52})
ax = [axes[0][0], axes[0][1], axes[1][0], axes[1][1]]

# ----------------------------------------------------- (a) cost invariance
a = ax[0]
lv = SW["perLevel"]
Ns = [p["N"] for p in lv]
mu = [p["gasPerSwap"]["mean"] / 1000 for p in lv]
lo = [p["gasPerSwap"]["ci95"][0] / 1000 for p in lv]
hi = [p["gasPerSwap"]["ci95"][1] / 1000 for p in lv]

a.fill_between(Ns, lo, hi, color=BLUE, alpha=0.22, lw=0, zorder=2)
a.plot(Ns, mu, "-o", color=BLUE, lw=1.5, ms=3.4, mfc="white", mew=1.2, zorder=3)
a.set_xlabel("concurrent swaps $N$")
a.set_ylabel("gas per swap (thousands)")
a.set_title("(a)  Cost invariance", loc="left")
a.grid(True, axis="y", color=GRID, lw=0.6, zorder=0)
a.set_axisbelow(True)
span = (max(mu) - min(mu)) / S.mean(mu) * 100
a.set_ylim(min(lo) - 1.6, max(hi) + 4.6)
a.text(0.03, 0.955,
       f"span {span:.2f}% over {max(Ns)//min(Ns)}$\\times$ load\n"
       "residual = $\\log_2 N$ proof depth",
       transform=a.transAxes, va="top", ha="left", fontsize=6.0, color=BLUE,
       bbox=dict(fc="white", ec=BLUE, lw=0.7, alpha=0.94, pad=2.2))
a.text(0.03, 0.045, "shaded: 95% CI, $n{=}10$ per level",
       transform=a.transAxes, fontsize=5.9, color=MUTED)

# ----------------------------------------------------- (b) capacity ceiling
b = ax[1]
by = {}
for e in SA["sweep"]:
    by.setdefault(e["N"], []).append(e)
keep = lambda vs: [v for v in vs if v is not None]
lvls, dense, deriv, fill = [], [], [], []
for N in sorted(by):
    d = keep([e["swapsPerBlockDense"] for e in by[N]])
    g = keep([e["swapsPerBlockGasDerived"] for e in by[N]])
    f = keep([e["medianFullBlockFill"] for e in by[N]])
    if d and g and f:
        lvls.append(N); dense.append(S.mean(d)); deriv.append(S.mean(g)); fill.append(S.mean(f))

x = range(len(lvls))
b.plot(x, dense, "-o", color=GREEN, lw=1.6, ms=4.0, mfc="white", mew=1.3,
       label="measured packing", zorder=4)
b.plot(x, deriv, "--s", color=MUTED, lw=1.1, ms=3.0, label="derived from gas", zorder=3)
b.set_xticks(list(x)); b.set_xticklabels([str(n) for n in lvls])
b.set_ylabel("swaps per Ethereum block")
b.set_title("(b)  Capacity ceiling", loc="left")
b.grid(True, axis="y", color=GRID, lw=0.6, zorder=0); b.set_axisbelow(True)

btc = SW["DERIVED_ceilings"]
b.axhline(dense[-1], color=GREEN, ls=":", lw=0.9, zorder=2)
b.set_ylim(min(dense) - 2.0, max(deriv) + 3.2)
b.text(0.5, 0.955,
       f"$\\to$ {dense[-1]:.2f}/block\nblocks {min(fill)*100:.1f}–{max(fill)*100:.1f}% full",
       transform=b.transAxes, va="top", ha="center", fontsize=6.0, color=GREEN,
       bbox=dict(fc="white", ec=GREEN, lw=0.7, alpha=0.94, pad=2.2))
b.legend(loc="lower left", frameon=True, framealpha=0.95, handlelength=1.7)
b.set_xlabel("offered load $N$   (30M gas blocks)\n"
             r"$\it{derived\ line\ assumes\ a\ whole\ block,\ no\ competing\ demand}$")

# ----------------------------------------------------- (c) isolation
c = ax[2]
R = IS["results"]
FS = ["f10", "f25", "f50", "f100"]
FX = [0.10, 0.25, 0.50, 1.00]


def contrast(block):
    m, l, h = [], [], []
    for k in FS:
        d = R[block][k]["deltaMsPerSwap"]
        m.append(d["meanDelta"]); l.append(d["ci95"][0]); h.append(d["ci95"][1])
    return m, l, h


series = [
    ("addedLoadInWindow", "more work in window (D$-$A)", AMBER, "-^"),
    ("stucknessEffect",   "stuck neighbours (B$-$E)",    PURPLE, "-o"),
    ("sharedRelayEffect", "shared relay (C$-$D)",        RED,   "-s"),
]
for key, lbl, col, mk in series:
    m, l, h = contrast(key)
    c.errorbar(FX, m, yerr=[[mi - li for mi, li in zip(m, l)],
                            [hi - mi for mi, hi in zip(m, h)]],
               fmt=mk, color=col, lw=1.4, ms=3.4, mfc="white", mew=1.2,
               capsize=2.2, elinewidth=0.9, label=lbl, zorder=3)

c.axhline(0, color=INK, lw=1.0, zorder=2)
c.set_xlabel("interferers per honest swap  $f$")
c.set_ylabel("$\\Delta$ latency per swap (ms)")
c.set_title("(c)  Isolation", loc="left")
c.grid(True, axis="y", color=GRID, lw=0.6, zorder=0); c.set_axisbelow(True)
c.legend(loc="upper left", frameon=True, framealpha=0.95, handlelength=1.6,
         borderpad=0.32, labelspacing=0.28)
c.set_ylim(-0.45, 1.95)
gas_delta = R["maxAbsPerSwapGasDelta"]
c.text(0.97, 0.05,
       f"gas/swap identical, all {len(R['stats'])} arms\n(max $|\\Delta|$ = {gas_delta} gas)",
       transform=c.transAxes, va="bottom", ha="right", fontsize=6.0, color=GREEN,
       bbox=dict(fc="white", ec=GREEN, lw=0.7, alpha=0.94, pad=2.2))

# ----------------------------------------------------- (d) adversarial load
d = ax[3]
EX = {e["label"]: e for e in AD["experiments"]}
main = EX.get("K100_main") or AD["experiments"][0]
shares = sorted(main["perShare"], key=float)
sx = [float(k) * 100 for k in shares]

drop, dlo, dhi, atk = [], [], [], []
for k in shares:
    e = main["perShare"][k]
    dp = e["honestThroughputDropPctPaired"]
    if dp is None:
        drop.append(0.0); dlo.append(0.0); dhi.append(0.0)
    else:
        drop.append(dp["mean"]); dlo.append(dp["ci95"][0]); dhi.append(dp["ci95"][1])
    ag = e["attackerGasBurned"]
    atk.append((ag["mean"] if isinstance(ag, dict) else ag) / 1e6)

d.errorbar(sx, drop, yerr=[[m - l for m, l in zip(drop, dlo)],
                           [h - m for m, h in zip(drop, dhi)]],
           fmt="-o", color=RED, lw=1.5, ms=3.8, mfc="white", mew=1.3,
           capsize=2.4, elinewidth=0.9, zorder=4, label="honest throughput lost")
d.set_xlabel("adversarial share of the transaction stream (%)")
d.set_ylabel("honest throughput lost (%)", color=RED)
d.tick_params(axis="y", labelcolor=RED)
d.set_title("(d)  Adversarial load", loc="left")
d.grid(True, axis="y", color=GRID, lw=0.6, zorder=0); d.set_axisbelow(True)
d.set_ylim(-6, max(dhi) + 16)

d2 = d.twinx()
d2.plot(sx, atk, "--s", color=MUTED, lw=1.1, ms=3.0, zorder=3, label="attacker gas burned")
d2.set_ylabel("attacker gas burned (M)", color=MUTED)
d2.tick_params(axis="y", labelcolor=MUTED)
d2.set_ylim(0, max(atk) * 1.55)

hl, hlab = d.get_legend_handles_labels()
h2, l2 = d2.get_legend_handles_labels()
d.legend(hl + h2, hlab + l2, loc="upper left", frameon=True, framealpha=0.95,
         handlelength=1.6, borderpad=0.32, labelspacing=0.28)

tot_fail = sum(main["perShare"][k]["honestFailed"] for k in shares)
tot_wrong = sum(main["perShare"][k]["wrongSettlement"] for k in shares)
tot_acc = sum(main["perShare"][k]["attackAcceptedOnChain"] for k in shares)
amp = main["perShare"][shares[-1]]["amplification"]["ratio"]
d.text(0.97, 0.05,
       f"{tot_fail} honest failures, {tot_wrong} wrong settlements\n"
       f"{tot_acc} attacks accepted, amplification {amp:.2f}$\\times$",
       transform=d.transAxes, va="bottom", ha="right", fontsize=6.0, color=GREEN,
       bbox=dict(fc="white", ec=GREEN, lw=0.7, alpha=0.94, pad=2.2))

fig.savefig(os.path.join(HERE, "fig_scalability.pdf"), bbox_inches="tight")
fig.savefig(os.path.join(HERE, "fig_scalability.png"), dpi=300, bbox_inches="tight")

print("wrote fig_scalability.{pdf,png}")
print(f"  (a) gas/swap {min(mu)*1000:,.0f}-{max(mu)*1000:,.0f}, span {span:.2f}% over N={min(Ns)}..{max(Ns)}")
print(f"  (b) measured {dense[-1]:.2f} vs derived {deriv[-1]:.2f} swaps/block; fill {min(fill)*100:.1f}-{max(fill)*100:.1f}%")
print(f"  (c) gas coupling {R['gasCouplingDetected']}, latency coupling {R['latencyCouplingDetected']}")
print(f"  (d) K={main['config']['K']}: drop {drop[-1]:.1f}% at {sx[-1]:.0f}% share, "
      f"attacker {atk[-1]:.1f}M gas, {tot_fail} failures / {tot_wrong} wrong / {tot_acc} accepted")
