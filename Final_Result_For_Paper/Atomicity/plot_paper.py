#!/usr/bin/env python3
"""
TDSC paper figure for ATOMICITY (V4) — one IEEE double-column figure carrying the
atomicity safety result, rendered ONLY from real coupled runs (Hardhat EVM + a live
Bitcoin Core regtest node) recorded in atomicity_data.json + atomicity_stress.json.

  figA_atomicity_safety.pdf   (a) realized swap terminals over all coupled runs; both
                                  grab-both cells shown, both 0
                              (b) adversarial txs rejected on-chain, by attack class
                              (c) summary tile column

WHAT DIFFERS FROM THE PREVIOUS VERSION'S FIGURE
  * V4 settles on EVIDENCE (C9), so there is a FOURTH honest terminal, E5/B0 (the
    responder never funded), and a rest state at b == B1 in which the escrow correctly
    WAITS for a proof rather than settling on a clock. Both are drawn; neither is hidden.
  * BOTH grab-both cells are shown: E5/B2 (initiator refunded AND redeem proven) and
    E4/B3 (responder paid AND CLTV refund proven). The previous figure named only the
    first.
  * Grab-both is decided from BITCOIN GROUND TRUTH — whether the HTLC output was really
    spent, read back with gettxout — not from the mirrored state.

COLOUR
  Panel (a) is ONE series (run counts) over terminal categories, so it is not given a
  categorical palette. It uses the reserved STATUS roles, which is what the panel
  actually means: settled honestly / waiting on a proof / grab-both. Identity is carried
  by the axis label and the value label on every bar, never by hue alone.
  Panel (b) is coloured by threat class; those four hues are validated (all-pairs, light
  surface) — the previous orange sat ΔE 10.8 from the red in normal vision, below the
  15 floor, and has been re-stepped to an amber.

IEEE style: 7.16in double-column width, 8pt base, thin marks, vector PDF.
"""
import json, os, collections
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch

HERE = os.path.dirname(os.path.abspath(__file__))
DAT = json.load(open(os.path.join(HERE, "atomicity_data.json")))
STR = json.load(open(os.path.join(HERE, "atomicity_stress.json")))

# ---- ink / surface ----
INK, MUTED, GRID, SURF = "#0b0b0b", "#6f6e6a", "#dcdbd4", "#ffffff"

# ---- reserved status roles (panel a) ----
GOOD, WARN, CRIT = "#0ca30c", "#fab219", "#d03b3b"
ROLE_LBL = {GOOD: "settled honestly", WARN: "waiting on a proof", CRIT: "grab-both"}

# ---- threat-class hues (panel b), validated all-pairs on the light surface ----
GROUP_COLOR = {"fund-safety": "#d03b3b", "forgery": "#c08400",
               "access/timing": "#2a78d6", "value/ordering": "#4a3aa7"}
GROUP_LBL = {"fund-safety": "fund-safety", "forgery": "forged fact",
             "access/timing": "access / timing", "value/ordering": "value / ordering"}
CAT_LBL = {
    "grab-both": "grab-both", "double-pay": "double-pay", "replay": "hashlock replay",
    "forged-secret": "forged secret", "forged-spv": "forged Tx-inclusion proof",
    "content-mismatch": "content mismatch", "forged-reorg": "forged reorg claim",
    "access-control": "access control", "griefing": "griefing",
    "dispute-abuse": "dispute abuse", "mistiming": "mistiming",
    "ordering": "ordering / skip-state", "value-tamper": "value tamper",
}

plt.rcParams.update({
    "font.family": "sans-serif", "font.sans-serif": ["Arial", "Helvetica", "DejaVu Sans"],
    "pdf.fonttype": 42, "ps.fonttype": 42,
    "figure.facecolor": SURF, "axes.facecolor": SURF, "savefig.facecolor": SURF,
    "axes.edgecolor": "#b4b2ab", "axes.linewidth": 0.7,
    "axes.labelcolor": INK, "text.color": INK, "xtick.color": INK, "ytick.color": INK,
    "axes.titlecolor": INK, "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.6,
    "axes.spines.top": False, "axes.spines.right": False,
    "font.size": 8, "axes.titlesize": 8.5, "legend.fontsize": 7,
    "xtick.major.size": 2.5, "ytick.major.size": 2.5,
    "xtick.major.width": 0.7, "ytick.major.width": 0.7,
})
W = 7.16  # IEEE double-column width (in)


def save(fig, name):
    for ext in ("pdf", "png"):
        fig.savefig(os.path.join(HERE, f"{name}.{ext}"), dpi=300, bbox_inches="tight")
    plt.close(fig)


# =====================================================================
# aggregation — every coupled run the campaign executed
# =====================================================================
FZ = STR["summary"]["fuzz"]

raw = collections.Counter()
for r in DAT["runs"]:
    raw[r["terminal"]] += 1
for t, n in FZ["terminalHistogram"].items():
    raw[t] += n
N_RUNS = len(DAT["runs"]) + FZ["runs"]
assert sum(raw.values()) == N_RUNS, (sum(raw.values()), N_RUNS)

# C9 buys atomicity at the price of a LIVENESS stall, not a wrong settlement: at b == B1
# no proof has arrived, so the escrow WAITS. Those runs are not terminals and are not
# grab-both either; they are one honest bar of their own (E2/B1, ED/B1, ER/B1 collapse:
# the distinction is which Ethereum state is waiting, and all three wait on the same fact).
AWAIT = "*/B1 (no proof)"
GRAB_CELLS = ("E5/B2", "E4/B3")
term = collections.Counter()
for k, v in raw.items():
    term[AWAIT if k.endswith("/B1") else k] += v
TN = sum(term.values())

# attacks neutralized, by class — authoritative aggregate from the harness
blk = dict(STR["summary"]["attacksByClass"])
BLK_TOT = STR["summary"]["attackBlockedTotal"]
ATT_TOT = STR["summary"]["attackTotal"]
GROUP = STR["summary"]["classGroup"]
CC = {c: GROUP_COLOR[GROUP[c]] for c in GROUP}

VIOL = FZ["invariantViolations"] + DAT["summary"]["invariantViolations"]
GRAB = FZ["grabBothRuns"] + DAT["summary"]["grabBothGroundTruth"]

# the rejection headline is MEASURED, never asserted: if a single adversarial transaction
# had survived, this tile would print the real rate and turn red.
RATE = STR["summary"]["attackBlockRate"]
RATE_TXT = "100%" if RATE == 1 else ("%.3f%%" % (RATE * 100)).rstrip("0").rstrip(".") + "%"

fig = plt.figure(figsize=(W, 2.42))
gs = fig.add_gridspec(1, 4, width_ratios=[1.24, 0.16, 2.18, 0.86], wspace=0.44)

# ------------------------------------------------- (a) realized terminals
axa = fig.add_subplot(gs[0, 0])
ORDER = ["E4/B2", "E5/B3", "E5/B0", "ES/BS", AWAIT, *GRAB_CELLS]
labels = [l for l in ORDER if term.get(l, 0) > 0 or l in GRAB_CELLS]
# anything the harness produced that this list does not name must still be drawn
for extra in sorted(k for k in term if k not in ORDER):
    labels.insert(len(labels) - 2, extra)
vals = [term.get(l, 0) for l in labels]


def role(lbl):
    if lbl in GRAB_CELLS:
        return CRIT
    return WARN if lbl == AWAIT else GOOD


cols = [role(l) for l in labels]
bars = axa.bar(range(len(labels)), vals, width=0.74, color=cols, zorder=3,
               edgecolor="white", linewidth=0.6)
axa.set_xticks(range(len(labels)))
axa.set_xticklabels(labels, fontsize=6.2, rotation=40, ha="right")
axa.set_ylabel("runs (N = %d)" % TN, fontsize=8)
axa.set_ylim(0, max(vals) * 1.42)
axa.grid(axis="x", visible=False)
axa.set_axisbelow(True)
for b, v in zip(bars, vals):
    axa.text(b.get_x() + b.get_width() / 2, v + max(vals) * 0.015, str(v), ha="center",
             va="bottom", fontsize=6.9, fontweight="bold", color=CRIT if v == 0 else INK)
gb0 = labels.index(GRAB_CELLS[0])
# The previous version's wording is kept verbatim so the two figures read as one result.
# The arrow lands BETWEEN the two grab-both cells rather than on one of them: V4 draws
# both directions of the violation and the claim is about the pair.
# The text is parked over the empty upper-middle of the panel rather than directly above
# the zero cells: pushed right it crowds the first y-label of panel (b), and the two
# panels must stay visually separate.
axa.annotate("grab-both = 0\n(unreachable)", xy=(gb0 + 0.5, max(vals) * 0.035),
             xytext=(gb0 - 1.15, max(vals) * 0.44),
             ha="center", va="bottom", fontsize=6.4, color=CRIT, fontweight="bold",
             arrowprops=dict(arrowstyle="->", color=CRIT, lw=1.1,
                             connectionstyle="arc3,rad=-0.15"))
# a status colour never carries meaning alone: name the three roles.
# only name a role that is actually drawn: with every run carrying its proof there is
# no waiting bar, and a legend entry for an absent category is noise
_roles = [c for c in (GOOD, WARN, CRIT) if c in cols or c is CRIT]
axa.legend(handles=[Patch(facecolor=c, label=ROLE_LBL[c]) for c in _roles],
           loc="upper right", frameon=True, framealpha=0.96, edgecolor=GRID,
           facecolor=SURF, fontsize=5.4, handlelength=0.9, handletextpad=0.35,
           labelspacing=0.22, borderpad=0.38)
axa.set_title("(a)  Swap outcomes (terminals)", fontsize=8.2, fontweight="bold", loc="left")

# ------------------------------------------------- (b) attacks rejected by class
axb = fig.add_subplot(gs[0, 2])
cats_desc = sorted(blk.keys(), key=lambda c: -blk[c])
cats = list(reversed(cats_desc))  # barh index 0 is the bottom row
yv = list(range(len(cats)))
axb.barh(yv, [blk[c] for c in cats], color=[CC.get(c, "#666") for c in cats],
         height=0.72, zorder=3, edgecolor="white", linewidth=0.5)
axb.set_yticks(yv)
axb.set_yticklabels([CAT_LBL.get(c, c) for c in cats], fontsize=6.5)
axb.set_xlabel("adversarial transactions — %s rejected on-chain  (log scale)" % RATE_TXT,
               fontsize=7.2)
axb.set_xscale("log")
axb.set_xlim(0.8, max(blk.values()) * 2.6)
axb.grid(axis="y", visible=False)
axb.set_axisbelow(True)
val_txt = [axb.text(blk[c] * 1.14, i, str(blk[c]), va="center", ha="left",
                    fontsize=6.5, fontweight="bold", color=INK)
           for i, c in enumerate(cats)]
axb.set_title("(b)  Attack attempts rejected, by class", fontsize=8.2,
              fontweight="bold", loc="left")
groups_present = [g for g in ["fund-safety", "forgery", "access/timing", "value/ordering"]
                  if any(GROUP[c] == g for c in cats)]
leg = axb.legend(handles=[Patch(facecolor=GROUP_COLOR[g], label=GROUP_LBL[g]) for g in groups_present],
                 loc="lower right", frameon=True, framealpha=0.96, edgecolor=GRID, facecolor=SURF,
                 fontsize=6.0, handlelength=1.0, handletextpad=0.4, labelspacing=0.28, borderpad=0.5,
                 title="threat class", title_fontproperties={"weight": "bold", "size": 6.3})

# The legend sits inside the axes at lower right, exactly where the SHORTEST bars put their
# value labels — over a log axis spanning a couple of decades that corner is a real
# collision risk. Rather than hand-tuning a magic xlim, widen the axis until the MEASURED
# legend box clears every value label. The loop is data-driven, so it stays correct for
# whatever class counts the campaign produces.
def _clash(fg):
    fg.canvas.draw()
    r = fg.canvas.get_renderer()
    lb = leg.get_window_extent(r).expanded(1.06, 1.10)
    return any(lb.overlaps(t.get_window_extent(r)) for t in val_txt)


head = 2.6
while _clash(fig) and head < 40:
    head *= 1.18
    axb.set_xlim(0.8, max(blk.values()) * head)
if _clash(fig):
    raise SystemExit("panel (b): legend still overlaps a value label")

# ------------------------------------------------- (c) scoreboard
axc = fig.add_subplot(gs[0, 3])
axc.axis("off")
tiles = [
    ("%d" % N_RUNS, "swap executions", INK),
    ("%d" % len(cats), "attack classes", INK),
    (f"{BLK_TOT:,}", "adversarial txs", INK),
    (RATE_TXT, "rejected on-chain", GOOD if RATE == 1 else CRIT),
    ("%d" % VIOL, "atomicity violations", GOOD if VIOL == 0 else CRIT),
    ("%d" % GRAB, "grab-both outcomes", GOOD if GRAB == 0 else CRIT),
]
nt = len(tiles)
axc.set_xlim(0, 1)
axc.set_ylim(0, nt)
for i, (big, lbl, col) in enumerate(tiles):
    y = nt - 1 - i
    face = "#fdf1f1" if col == CRIT else "#f4f4f1"
    axc.add_patch(plt.Rectangle((0.0, y + 0.11), 1.0, 0.78, facecolor=face,
                                edgecolor=CRIT if col == CRIT else GRID, lw=0.7))
    axc.text(0.5, y + 0.60, big, ha="center", va="center", fontsize=9.0,
             fontweight="bold", color=col)
    axc.text(0.5, y + 0.28, lbl, ha="center", va="center", fontsize=6.1, color=MUTED)
axc.set_title("(c)  Summary", fontsize=8.2, fontweight="bold", loc="left", pad=6)

save(fig, "figA_atomicity_safety")

print("wrote figA_atomicity_safety (.pdf/.png)")
print("  terminals:", dict(term), "N =", TN)
print("  attack classes:", len(cats), " adversarial txs:", ATT_TOT,
      " blocked:", BLK_TOT, " rate:", RATE)
print("  atomicity violations:", VIOL, " grab-both:", GRAB, "/", N_RUNS)
