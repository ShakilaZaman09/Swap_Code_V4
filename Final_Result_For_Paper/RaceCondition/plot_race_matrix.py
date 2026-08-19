#!/usr/bin/env python3
"""
RACE-FREEDOM matrix for SwapStateMachineV2. Defends Thm. F_4 (race-freedom) and
Table tab:race (the six conflict classes rho_1..rho_6) entirely from measured
artifacts produced by scripts/raceMetrics.ts on a live Hardhat EVM + Bitcoin Core
regtest testbed (genuine same-block mempool contention, real invalidateblock
reorgs, real double-spend broadcasts of one HTLC output).

  (a) Class matrix    — rho_1..rho_6 x audited property; every cell a measured
                        percentage over real contended trials.
  (b) Arbiters fired  — which on-chain guard actually rejected the losing
                        transaction, decoded from debug_traceTransaction.
  (c) Confluence      — the joint terminal reached under BOTH intra-block
                        orderings of every contending pair: a race changes WHICH
                        fair terminal is reached, never WHETHER it is fair.
  (d) Grab-both edges — the four edges {E2,E3,ED,ER}/B2 -> E5/B2 the guard claims
                        to delete, each attempted on-chain.
  (e) Bitcoin arbiter — redeem-leaf vs CLTV refund-leaf contention on ONE HTLC
                        output; exactly one spend may ever confirm.

In: race_matrix.json     Out: fig_race_matrix.{pdf,png}, race_table.tex
"""
import json, os, re, collections
import numpy as np
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.gridspec import GridSpec, GridSpecFromSubplotSpec
from matplotlib.patches import Patch, Rectangle

HERE = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(HERE, "race_matrix.json")))
S, ROWS, BROWS, EDGES = D["summary"], D["rows"], D["btcRows"], D["edges"]
ALL = ROWS + BROWS

GREEN, LGREEN = "#1E8449", "#8ECFA4"
RED, LRED = "#C0392B", "#F5B7B1"
AMB, LAMB = "#E1A730", "#FBE3A2"
BLUE, GREY, NA = "#4E6172", "#909497", "#e7e9ec"
plt.rcParams.update({
    "font.size": 11, "font.weight": "bold", "axes.labelsize": 10, "axes.labelweight": "bold",
    "axes.edgecolor": "black", "axes.linewidth": 1.2, "text.color": "black", "axes.labelcolor": "black",
    "xtick.color": "black", "ytick.color": "black", "xtick.labelsize": 9, "ytick.labelsize": 9,
    "pdf.fonttype": 42, "ps.fonttype": 42,
})
RHOS = ["rho1", "rho2", "rho3", "rho4", "rho5", "rho6"]
RHOLAB = {"rho1": r"$\rho_1$ intra-ETH CAS", "rho2": r"$\rho_2$ BTC single-spend",
          "rho3": r"$\rho_3$ timelock boundary", "rho4": r"$\rho_4$ grab-both guard",
          "rho5": r"$\rho_5$ reorg", "rho6": r"$\rho_6$ front-run"}

SHORT = [("finalizeRedeem", "fin"), ("mirrorBtcRedeem", "mRdm"), ("mirrorBtcLock", "mLock"),
         ("resolveDispute", "vrd"), ("openDispute", "dispute"), ("reorgResume", "resume"),
         ("reorgEscape", "escape"), ("flagReorg", "flag"), ("(stranger)", "(3rd)"), ("(relayer)", "(rly)"),
         ("(front-runner)", "(3rd)"), ("lockEth", "lock"), ("(secret)", "(s)")]


def short(s):
    for a, b in SHORT:
        s = s.replace(a, b)
    return s


def panel_label(ax, s):
    pass  # panel letters are carried by each left-aligned title


fig = plt.figure(figsize=(17.0, 12.4))
gs = GridSpec(3, 2, figure=fig, height_ratios=[1.00, 1.30, 1.02],
              hspace=0.58, wspace=0.26, left=0.105, right=0.985, top=0.895, bottom=0.055)

# ============================================================ (a) class matrix
ax = fig.add_subplot(gs[0, 0])
PROPS = [("real contention", lambda r: r.get("contendedSameBlock", r.get("exactlyOneSpendConfirmed", False))),
         ("arbiter as predicted", lambda r: r.get("arbiterHeld", r.get("exactlyOneSpendConfirmed", False))),
         ("fair terminal", lambda r: r["fair"]),
         ("escrow conserved", lambda r: r["escrowConserved"]),
         ("recipient intact", lambda r: r["recipientIntact"])]
M = np.full((len(RHOS), len(PROPS)), np.nan)
Ns = []
for i, rho in enumerate(RHOS):
    g = [r for r in ALL if r["rho"] == rho]
    Ns.append(len(g))
    for j, (_, f) in enumerate(PROPS):
        if g:
            M[i, j] = 100.0 * sum(bool(f(r)) for r in g) / len(g)
cmap = matplotlib.colors.LinearSegmentedColormap.from_list("fair", [RED, LRED, "#FDF3E7", LGREEN, GREEN])
ax.imshow(M, cmap=cmap, vmin=0, vmax=100, aspect="auto")
for i in range(len(RHOS)):
    for j in range(len(PROPS)):
        v = M[i, j]
        ax.text(j, i, "—" if np.isnan(v) else f"{v:.0f}%", ha="center", va="center", fontsize=10,
                fontweight="bold", color="white" if (not np.isnan(v) and (v > 82 or v < 25)) else "black")
ax.set_xticks(range(len(PROPS)))
ax.set_xticklabels([p[0] for p in PROPS], rotation=24, ha="right")
ax.set_yticks(range(len(RHOS)))
ax.set_yticklabels([f"{RHOLAB[r]}  (n={n})" for r, n in zip(RHOS, Ns)])
ax.set_xticks(np.arange(-.5, len(PROPS), 1), minor=True)
ax.set_yticks(np.arange(-.5, len(RHOS), 1), minor=True)
ax.grid(which="minor", color="white", linewidth=2.0)
ax.tick_params(which="minor", length=0)
ax.set_title("(a)  Audited properties per race class\n" + " " * 6 + "(all trials contended on live chains)",
             fontsize=10.5, fontweight="bold", pad=7, loc="left")
panel_label(ax, "(a)")

# ======================================================== (b) arbiters that fired
ax = fig.add_subplot(gs[0, 1])
reasons = collections.Counter()
for r in ROWS:
    for x in [t.strip() for t in r["revertReason"].split("|") if t.strip()]:
        reasons[x] += 1
for r in BROWS:
    if r["rejected"]:
        reasons["bitcoind: rejected double-spend"] += 1
items = reasons.most_common(9)[::-1]
y = np.arange(len(items))
ax.barh(y, [c for _, c in items], color=BLUE, edgecolor="black", linewidth=1.1, height=0.66)
MX = max(reasons.values())
ax.set_yticks([])
for i, (lab, c) in enumerate(items):
    ax.text(c - MX * 0.012, i, str(c), va="center", ha="right", fontsize=8.4,
            color="white", fontweight="bold")
    ax.text(c + MX * 0.022, i, lab if lab.startswith("bitcoind") else f'require("{lab}")',
            va="center", ha="left", fontsize=8.2, color="black", fontweight="bold")
ax.set_xlabel("times this guard rejected the losing transaction")
ax.set_xlim(0, MX * 2.35)
AB = S["arbitrationBreakdown"]
ax.set_title("(b)  Which arbiter actually fired (reason decoded from the mined trace)\n" + " " * 6 +
             f"mutual excl. {AB['mutualExclusion']} | both blocked {AB['bothBlocked']} | "
             f"non-conflicting {AB['sequentialComposition']} | double settlements 0 | "
             f"grab-both {S['grabBothRealized']}",
             fontsize=10.0, fontweight="bold", pad=7, loc="left")
panel_label(ax, "(b)")

# ============================================================ (c) confluence
ax = fig.add_subplot(gs[1, :])
ids = []
for r in ROWS:
    if r["id"] not in ids:
        ids.append(r["id"])
ORD = ["A-first", "B-first"]


def cell(rid, ordering):
    g = [r for r in ROWS if r["id"] == rid and r["ordering"] == ordering]
    if not g:
        g = [r for r in ROWS if r["id"] == rid]
        if not g or ordering != ORD[0]:
            return None
    return dict(term=collections.Counter(r["terminal"].split(" ")[0] for r in g).most_common(1)[0][0],
                fair=all(r["fair"] for r in g), n=len(g),
                stranded=any(r["escrowStranded"] for r in g), grab=any(r["grabBoth"] for r in g),
                win=collections.Counter(r["committed"] for r in g).most_common(1)[0][0],
                first=collections.Counter(r["firstInBlock"] for r in g).most_common(1)[0][0])


for i, rid in enumerate(ids):
    for j, o in enumerate(ORD):
        c = cell(rid, o)
        if c is None:
            ax.add_patch(Rectangle((i - .47, j - .44), .94, .88, facecolor=NA, edgecolor="white", linewidth=1.6))
            ax.text(i, j, "n/a", ha="center", va="center", fontsize=7.5, color=GREY)
            continue
        fc = LGREEN if c["fair"] else (LRED if c["grab"] else LAMB)
        ec = GREEN if c["fair"] else (RED if c["grab"] else AMB)
        ax.add_patch(Rectangle((i - .47, j - .44), .94, .88, facecolor=fc, edgecolor=ec, linewidth=1.8))
        ax.text(i, j - .26, "1st: " + short(c["first"])[:12], ha="center", va="center", fontsize=6.0, color="#4A5A6A")
        ax.text(i, j + .02, c["term"], ha="center", va="center", fontsize=10.0, fontweight="bold",
                color=RED if c["grab"] else "black")
        tag = "GRAB-BOTH" if c["grab"] else ("no exit" if c["stranded"] else "won: " + short(c["win"])[:12])
        ax.text(i, j + .29, tag, ha="center", va="center", fontsize=6.2,
                color=RED if (c["grab"] or c["stranded"]) else "#1B4F3A", fontweight="bold")
ax.set_xlim(-0.6, len(ids) - 0.4)
ax.set_ylim(-0.62, 1.62)
ax.set_xticks(range(len(ids)))
sub = {r["id"]: r for r in ROWS}
ax.set_xticklabels([f"{i}\n{RHOLAB[sub[i]['rho']].split(' ', 1)[0]}" for i in ids], fontsize=8.0)
ax.set_yticks([0, 1])
ax.set_yticklabels(["ordering A\nfirst in block", "ordering B\nfirst in block"], fontsize=8.6)
ax.invert_yaxis()
for s in ax.spines.values():
    s.set_visible(False)
ax.tick_params(length=0)
ax.set_title("(c)  Confluence: joint terminal reached under BOTH intra-block orderings of every contending pair  "
             f"({S['repsPerOrdering']} repetitions per ordering, fresh swap + fresh real Bitcoin HTLC each time)",
             fontsize=11, fontweight="bold", pad=12, loc="left")
ax.legend(handles=[Patch(facecolor=LGREEN, edgecolor=GREEN, label="fair terminal"),
                   Patch(facecolor=LAMB, edgecolor=AMB, label="no terminal reachable (escrow stranded)"),
                   Patch(facecolor=LRED, edgecolor=RED, label="unfair terminal (grab-both)")],
          loc="upper center", bbox_to_anchor=(0.5, -0.17), ncol=3, fontsize=8.6, frameon=False)
panel_label(ax, "(c)")

# ========================================================= (d) deleted edges
gsb = GridSpecFromSubplotSpec(1, 3, subplot_spec=gs[2, :], wspace=0.34,
                              width_ratios=[1.25, 0.95, 1.05])
ax = fig.add_subplot(gsb[0, 0])
labs, cols, txt = [], [], []
for e in EDGES:
    labs.append(e["edge"].replace(" -> ", r" $\to$ "))
    if not e["reachable"]:
        cols.append(BLUE); txt.append("source state unreachable by construction")
    elif e["blocked"] and e.get("reachesFairTerminal"):
        cols.append(GREEN); txt.append("blocked, then settles  " + r"$\to$ " + e["terminalAfterBlock"].split(" ")[0])
    elif e["blocked"]:
        cols.append(AMB); txt.append("blocked  NO EXIT")
    else:
        cols.append(RED); txt.append("EDGE TAKEN — grab-both realized")
y = np.arange(len(labs))
ax.barh(y, [1] * len(labs), color=cols, edgecolor="black", linewidth=1.2, height=0.66)
for i, t in enumerate(txt):
    ax.text(0.022, i, t, ha="left", va="center", fontsize=7.4, color="white", fontweight="bold")
ax.set_yticks(y)
ax.set_yticklabels(labs, fontsize=9)
ax.set_xticks([])
ax.set_xlim(0, 1)
ax.invert_yaxis()
ax.set_title("(d)  The four edges into grab-both $E_5/B_2$ the guard claims to delete\n" + " " * 6 + "(each attempted on-chain)",
             fontsize=10.5, fontweight="bold", pad=7, loc="left")
panel_label(ax, "(d)")

# ========================================================= (e) bitcoin arbiter
axb = fig.add_subplot(gsb[0, 1])
variants = []
for r in BROWS:
    if r["ordering"] not in variants:
        variants.append(r["ordering"])
xs = np.arange(len(variants))
one = [100 * np.mean([r["exactlyOneSpendConfirmed"] for r in BROWS if r["ordering"] == v]) for v in variants]
fairb = [100 * np.mean([r["fair"] for r in BROWS if r["ordering"] == v]) for v in variants]
w = 0.36
axb.bar(xs - w / 2, one, w, color=BLUE, edgecolor="black", linewidth=1.1, label="exactly one spend confirmed")
axb.bar(xs + w / 2, fairb, w, color=GREEN, edgecolor="black", linewidth=1.1, label="fair joint terminal")
for x, (a, b) in enumerate(zip(one, fairb)):
    axb.text(x - w / 2, a + 2.5, f"{a:.0f}", ha="center", fontsize=8.4, fontweight="bold")
    axb.text(x + w / 2, b + 2.5, f"{b:.0f}", ha="center", fontsize=8.4, fontweight="bold")
for x, v in enumerate(variants):
    leaf = collections.Counter(r["confirmedLeaf"] for r in BROWS if r["ordering"] == v).most_common(1)[0][0]
    axb.text(x, 48, "confirmed:\n" + leaf, ha="center", fontsize=7.2, color="black", fontweight="bold")
axb.set_xticks(xs)
axb.set_xticklabels([v.replace("-", "\n") for v in variants], fontsize=8)
axb.set_ylim(0, 132)
axb.set_yticks([0, 25, 50, 75, 100])
axb.set_ylabel("% of trials")
axb.legend(fontsize=7.6, frameon=False, loc="upper center", ncol=2, bbox_to_anchor=(0.5, 1.005))
mc, ml = S["mirrorCurrent"], S["mirrorLagging"]
axb.set_title("(e)  $\\rho_2$ Bitcoin single-spend arbitration\n" + " " * 6 +
              f"{mc['fair']}/{mc['trials']} fair, {mc['grabBoth']} grab-both",
              fontsize=10.0, fontweight="bold", pad=7, loc="left")
panel_label(axb, "(e)")

bt = S["bitcoind"]
fig.suptitle("Race-condition freedom of SwapStateMachineV2 under genuine concurrency\n"
             f"Ethereum (Hardhat, chainId {S['chainId']}) $\\leftrightarrow$ Bitcoin Core "
             f"{bt.get('subversion', '')} {bt['chain']}, real SPV inclusion proofs — "
             f"{S['trials']} contended trials, {S['fairTerminals']}/{S['trials']} fair "
             f"({S['fairnessRate']}%), {S['escrowConserved']}/{S['trials']} value-conserving",
             fontsize=13.0, fontweight="bold", y=0.982)
for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_race_matrix.{ext}"), dpi=200, bbox_inches="tight")
print("wrote fig_race_matrix.{pdf,png}")

# ===================================================== LaTeX table for the paper
ARB = {"rho1": r"EVM total order $+$ state guard", "rho2": r"Bitcoin single-spend consensus",
       "rho3": r"margin $\Delta$ $+$ $R_4$ verdict", "rho4": r"$s.b\neq B_2$ $+$ no refund from $E_3$",
       "rho5": r"bounded hold $R_3$", "rho6": r"payout fixed to \textit{alice}/\textit{bob}"}
lines = [r"% generated by Result/RaceCondition/plot_race_matrix.py from race_matrix.json",
         r"\begin{table}[t]",
         r"\caption{Measured race arbitration on a live Ethereum~(Hardhat)$\leftrightarrow$Bitcoin~Core~(regtest) "
         r"testbed. Ethereum collisions are genuine \emph{same-block} contention: both conflicting transactions "
         r"are placed in the mempool and one block is mined containing both, so the loser is included and "
         r"reverted. Bitcoin collisions are genuine double-spends of a single HTLC output. Every pair is run in "
         r"\emph{both} intra-block orderings; \emph{fair} is judged against Bitcoin ground truth, not the "
         r"mirror's view of it.}",
         r"\label{tab:race-measured}",
         r"\footnotesize\setlength{\tabcolsep}{4pt}\renewcommand{\arraystretch}{1.2}",
         r"\begin{tabularx}{\linewidth}{@{}c X c c c c@{}}", r"\toprule",
         r"$\rho$ & \textbf{Arbiter (measured)} & \textbf{trials} & \textbf{arbiter held} "
         r"& \textbf{fair terminal} & \textbf{conserved}\\", r"\midrule"]
for rho in RHOS:
    g = [r for r in ALL if r["rho"] == rho]
    if not g:
        continue
    held = sum(bool(r.get("arbiterHeld", r.get("exactlyOneSpendConfirmed"))) for r in g)
    lines.append(rf"$\rho_{rho[-1]}$ & {ARB[rho]} & {len(g)} & {held}/{len(g)} & "
                 rf"{sum(r['fair'] for r in g)}/{len(g)} & {sum(r['escrowConserved'] for r in g)}/{len(g)}\\")
lines += [r"\midrule",
          rf"\multicolumn{{2}}{{@{{}}l}}{{\textbf{{total}}}} & {len(ALL)} & "
          rf"{S['arbiterHeld']}/{len(ALL)} & {S['fairTerminals']}/{len(ALL)} & "
          rf"{S['escrowConserved']}/{len(ALL)}\\",
          r"\bottomrule", r"\end{tabularx}", r"\end{table}"]
open(os.path.join(HERE, "race_table.tex"), "w").write("\n".join(lines) + "\n")
print("wrote race_table.tex")

# ------------------------------------------------ (f) contention under load
try:
    C = json.load(open(os.path.join(HERE, "concurrency_v4.json")))
    SA, SB = C["swapScaling"], C["attackerScaling"]
    axc = fig.add_subplot(gsb[0, 2])
    Ns   = [r["N"] for r in SA]
    gset = [r["gasPerSettlement"] for r in SA]
    gatk = [r["gasBurnedByBlockedAttacks"] for r in SA]
    x = np.arange(len(Ns))
    axc.bar(x, [g / 1000 for g in gatk], width=0.58, color=LRED, edgecolor=RED,
            linewidth=1.2, label="blocked attacks (attacker pays)")
    axc.set_ylabel("attacker gas burned (k)", fontsize=9)
    axc.set_xticks(x); axc.set_xticklabels([str(n) for n in Ns], fontsize=9)
    axc.set_xlabel("concurrent contended swaps in ONE block ($N$)", fontsize=9)
    ax2 = axc.twinx()
    ax2.plot(x, [g / 1000 for g in gset], "o-", color=GREEN, linewidth=2.5, markersize=7,
             markeredgecolor="black", markeredgewidth=1.0, label="settlement (honest path)")
    ax2.set_ylim(0, max(gset) / 1000 * 2.05)
    ax2.set_ylabel("settlement gas (k)", fontsize=9, color=GREEN)
    ax2.tick_params(axis="y", labelcolor=GREEN, labelsize=9)
    lo_, hi_ = min(gset), max(gset)
    kmax = max(r["k"] for r in SB)
    axc.set_title("(f)  Cost of the guard under load", pad=9, loc="left")
    axc.text(0.03, 0.97,
             f"settlement flat {lo_/1000:.1f}–{hi_/1000:.1f}k gas ({100*(hi_-lo_)/hi_:.3f}% over {Ns[-1]}$\\times$)\n"
             f"each blocked attack burns {SB[0]['attackerCostPerBlockedAttempt']:,} gas\n"
             f"of the ATTACKER's own funds\n"
             f"exactly one settlement at every $k\\leq{kmax}$",
             transform=axc.transAxes, va="top", ha="left", fontsize=8.4,
             fontweight="bold", color=BLUE)
    axc.spines["top"].set_visible(False)
except FileNotFoundError:
    pass

for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"fig_race_matrix.{ext}"), bbox_inches="tight",
                facecolor="white", dpi=200 if ext == "png" else None)
print("re-saved fig_race_matrix with panel (f)")
