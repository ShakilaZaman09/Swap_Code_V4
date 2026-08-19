#!/usr/bin/env python3
"""
Atomicity-safety figure for SwapStateMachineV2 (V4).

The point of this figure is the panel (a) split. The previous atomicity campaign
reported zero violations, but its oracle read only the MIRRORED Bitcoin state s.b, so
an execution in which the initiator really spent the redeem leaf and nobody mirrored it
looked clean. The oracle here checks the simulated Bitcoin chain as well, and the
campaign is split by whether assumption (A5) -- timely liveness, i.e. the redeem is
mirrored before T_E -- was honoured. That is what the figure has to show: the guard
b != B2 cannot arm if nobody arms it, so atomicity is conditional on (A5), and the
condition is now measured rather than assumed.

Inputs : atomicity_stress_v4.json, ../RaceCondition/race_matrix_v4.json
Outputs: figA_atomicity_v4.{pdf,png}
Run    : python3 plot_atomicity_v4.py
"""
import json, os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch

HERE = os.path.dirname(os.path.abspath(__file__))
at = json.load(open(os.path.join(HERE, "atomicity_stress_v4.json")))
rc = json.load(open(os.path.join(HERE, "..", "RaceCondition", "race_matrix_v4.json")))

SUM = at["summary"]
S = SUM["fuzz"]
BAT = SUM["battery"]
TGT = SUM["targeted"]
A5 = S["withA5"]
NO = S["withoutA5"]
hist = S["terminalHistogram"]
byclass = rc["summary"]["race"]["byClass"]

OK, BAD, MUTE, ACC = "#1E8449", "#C0392B", "#8899A6", "#2C6FA6"

fig, ax = plt.subplots(1, 3, figsize=(11.4, 3.5))

# ---- (a) timeout-carried vs evidence-carried settlement ---------------------------
# The left pair is the SAME campaign against the timeout-carried settlement rule (settle
# on T_E when the Bitcoin outcome is unknown); the right pair is the evidence-carried
# rule of C9. Prior measurement: 0/448 with (A5) honoured, 90/152 without.
PRIOR = {"a5": (0, 448), "noa5": (90, 152)}
NOW = {"a5": (A5["grabBoth"], A5["runs"]), "noa5": (NO["grabBoth"], NO["runs"])}
groups = ["timeout-carried\n(previous rule)", "evidence-carried\n(this work)"]
a5rate = [100.0 * PRIOR["a5"][0] / PRIOR["a5"][1], 100.0 * NOW["a5"][0] / max(1, NOW["a5"][1])]
norate = [100.0 * PRIOR["noa5"][0] / PRIOR["noa5"][1], 100.0 * NOW["noa5"][0] / max(1, NOW["noa5"][1])]
xs = [0, 1]
b1 = ax[0].bar([x - 0.19 for x in xs], a5rate, width=0.36, color=OK,
               edgecolor="black", linewidth=0.6, label="(A5) honoured")
b2 = ax[0].bar([x + 0.19 for x in xs], norate, width=0.36, color=BAD,
               edgecolor="black", linewidth=0.6, label="(A5) violated")
for bar, (n, d) in zip(b1, [PRIOR["a5"], NOW["a5"]]):
    ax[0].text(bar.get_x() + bar.get_width()/2, bar.get_height()+1.5, f"{n}/{d}",
               ha="center", va="bottom", fontsize=8, fontweight="bold")
for bar, (n, d) in zip(b2, [PRIOR["noa5"], NOW["noa5"]]):
    ax[0].text(bar.get_x() + bar.get_width()/2, bar.get_height()+1.5, f"{n}/{d}",
               ha="center", va="bottom", fontsize=8, fontweight="bold")
ax[0].set_xticks(xs); ax[0].set_xticklabels(groups, fontsize=8)
ax[0].set_ylabel("executions with grab-both  (%)")
ax[0].set_ylim(0, 72)
ax[0].set_title("(a) Atomicity no longer depends on (A5)", fontsize=10, fontweight="bold")
ax[0].legend(fontsize=7.5, framealpha=0.9)
ax[0].grid(axis="y", alpha=0.25, linewidth=0.6)
ax[0].set_axisbelow(True)

# ---- (b) terminal distribution ----------------------------------------------------
order = sorted(hist, key=lambda k: -hist[k])
vals = [hist[k] for k in order]
cols = [OK if k.startswith("E4") else (ACC if k.startswith("E5") else MUTE) for k in order]
b2 = ax[1].bar(order, vals, color=cols, width=0.6, edgecolor="black", linewidth=0.6)
for bar, v in zip(b2, vals):
    ax[1].text(bar.get_x() + bar.get_width() / 2, v + max(vals) * 0.02, str(v),
               ha="center", va="bottom", fontsize=9)
ax[1].set_ylabel(f"runs  (n = {S['runs']})")
ax[1].set_title("(b) Terminals reached", fontsize=10, fontweight="bold")
ax[1].grid(axis="y", alpha=0.25, linewidth=0.6)
ax[1].set_axisbelow(True)
ax[1].legend(handles=[Patch(facecolor=OK, edgecolor="black", label="settled to responder"),
                      Patch(facecolor=ACC, edgecolor="black", label="settled to initiator"),
                      Patch(facecolor=MUTE, edgecolor="black", label="awaiting evidence")],
             fontsize=7, loc="upper right", framealpha=0.9)

# ---- (c) directed attacks: battery + targeted repeats, by category ----------------
cats: dict = {}
for k, v in BAT["byCategory"].items():
    cats.setdefault(k, [0, 0]); cats[k][0] += v["n"]; cats[k][1] += v["held"]
for k, v in TGT["byCategory"].items():
    cats.setdefault(k, [0, 0]); cats[k][0] += v["n"]; cats[k][1] += v["held"]
order = sorted(cats, key=lambda k: -cats[k][0])
n = [cats[k][0] for k in order]
held = [cats[k][1] for k in order]
y = range(len(order))
ax[2].barh(list(y), n, color=MUTE, edgecolor="black", linewidth=0.5, height=0.62,
           label="attacks fired")
ax[2].barh(list(y), held, color=OK, edgecolor="black", linewidth=0.5, height=0.62,
           label="atomicity held")
ax[2].set_yticks(list(y))
ax[2].set_yticklabels(order, fontsize=7)
ax[2].invert_yaxis()
ax[2].set_xlabel("attacks")
ax[2].set_title(f"(c) Directed attacks: {sum(n)}/{sum(held)} held",
                fontsize=10, fontweight="bold")
ax[2].legend(fontsize=7, loc="lower right", framealpha=0.9)
ax[2].grid(axis="x", alpha=0.25, linewidth=0.6)
ax[2].set_axisbelow(True)

fig.suptitle(
    f"Atomicity under adversarial interleaving — SwapStateMachineV2 (V4).  "
    f"{SUM['totalAttacks']} attacks: {BAT['attacks']} directed, {TGT['attacks']} targeted repeats, "
    f"{S['runs']} randomised executions "
    f"({S['noiseBlocked']}/{S['noiseFired']} illegal transactions blocked, {S['defectStuckRuns']} stuck).  "
    f"Plus {rc['summary']['race']['rows']} same-block races.",
    fontsize=9, y=1.02)
fig.tight_layout()
for ext in ("pdf", "png"):
    fig.savefig(os.path.join(HERE, f"figA_atomicity_v4.{ext}"), dpi=200, bbox_inches="tight")
print("wrote figA_atomicity_v4.pdf / .png")
print(f"  total attacks : {SUM['totalAttacks']}")
print(f"  directed      : {BAT['held']}/{BAT['attacks']} held")
print(f"  (A5) honoured : {A5['grabBoth']}/{A5['runs']} grab-both")
print(f"  (A5) violated : {NO['grabBoth']}/{NO['runs']} grab-both")
print(f"  defect-stuck  : {S['defectStuckRuns']}")
print(f"  awaiting evid.: {S['awaitingEvidenceRuns']}")
