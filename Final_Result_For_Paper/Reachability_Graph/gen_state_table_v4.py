#!/usr/bin/env python3
"""
The state-inventory table, DERIVED rather than typed.

Every cell that can be checked is checked, because the hand-written version of this table
got two things wrong: it marked only B3 and E4/E5 as terminal (B2, BS and ES are terminal
too), and its R_i column listed which primitive ENTERS a state, which left E0..E3 and
B0..B2 showing "--" as though no recovery applied there -- the opposite of the truth, since
those states host 26 of the 30 measured deadlock conditions.

Sources, all cross-checked against each other:
  contracts/SwapStateMachineV2.sol   the enums: the symbol set must match exactly
  docs/reachability_v4.py            the transition relation -> what recovery is enabled
  tlc_graph_v4.json                  TLC's own graph -> must agree with the above
  ../Deadlock/deadlock_suite_v4.json the 30 conditions -> how many sit in each state

Out: tab_state_inventory_v4.tex
"""
import collections, importlib.util, json, os, re, sys

from paths import HERE, MODEL, SUITE, CONTRACT

# ---- the model ------------------------------------------------------------------------
spec = importlib.util.spec_from_file_location("reach_v4", MODEL)
M = importlib.util.module_from_spec(spec)
_o = sys.stdout; sys.stdout = open(os.devnull, "w")
spec.loader.exec_module(M)
sys.stdout = _o

PRIMS = ("R1", "R2", "R3b", "R3e", "R4", "R5")


def primitive(label):
    for p in PRIMS:
        if label.startswith(p + " "):
            return p
    return None                                  # a forward-path transition


def availability(edges, axis):
    """{state: {primitives enabled while in it}} on the given axis (0 = E, 1 = B)."""
    out = collections.defaultdict(set)
    for s, t, lab in edges:
        p = primitive(lab)
        if p:
            out[s[axis]].add(p)
    return out


e_avail, b_avail = availability(M.edges, 0), availability(M.edges, 1)

# ---- the same thing from TLC's graph, which must agree ---------------------------------
G = json.load(open(os.path.join(HERE, "tlc_graph_v4.json")))
TLA2PRIM = {"Refund": "R1", "FinalizeRedeem": "R2",
            "FlagBtcReorg": "R3b", "RestoreBtc": "R3b",
            "RollbackLock": "R3b", "RollbackSpend": "R3b",
            "FlagReorg": "R3e", "ReorgResume": "R3e",
            "EscapeToR1": "R3e", "EscapeToR2": "R3e",
            "OpenDispute": "R4", "VerdictInitiator": "R4", "VerdictResponder": "R4",
            "CancelAtE0": "R5", "ProposeReject": "R5"}
te, tb = collections.defaultdict(set), collections.defaultdict(set)
for s, t, lab in G["edges"]:
    p = TLA2PRIM.get(lab)
    if p:
        te[s[0]].add(p)
        tb[s[1]].add(p)
assert dict(te) == dict(e_avail), f"TLC and the model disagree on M_E: {dict(te)} vs {dict(e_avail)}"
assert dict(tb) == dict(b_avail), f"TLC and the model disagree on M_B: {dict(tb)} vs {dict(b_avail)}"

# ---- the contract's own enums: the symbol set must match --------------------------------
sol = open(CONTRACT).read()


def enum_symbols(name):
    body = re.search(r"enum " + name + r"\s*\{(.*?)\}", sol, re.S).group(1)
    return [re.match(r"\s*([A-Z0-9]+)_", ln).group(1)
            for ln in body.splitlines() if re.match(r"\s*[A-Z]", ln)]


assert enum_symbols("EState") == ["E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"]
assert enum_symbols("BState") == ["B0", "B1", "B2", "B3", "BR", "BS"]

# ---- the 30 measured conditions ---------------------------------------------------------
RUN = json.load(open(SUITE))
ecount, bcount = collections.Counter(), collections.Counter()
for r in RUN["rows"]:
    node = r["trace"][0]["from"] if r["trace"] else r["terminal"]
    e, b = node.split("/")
    ecount[e] += 1
    bcount[b] += 1
assert sum(ecount.values()) == len(RUN["rows"]) == sum(bcount.values())

# ---- the editorial part: names and one-line meanings ------------------------------------
E_ROWS = [
    ("E_0", "Proposed",          "terms registered"),
    ("E_1", "EthLocked",         "Alice escrowed $v_E$"),
    ("E_2", "BtcLockMirrored",   "BTC lock SPV-verified"),
    ("E_3", "BtcRedeemMirrored", "redeem SPV-verified"),
    ("E_4", "Redeemed",          "ETH to Bob"),
    ("E_5", "Refunded",          "ETH to Alice"),
    ("E_R", "ReorgHold",         "ETH reorg, sub-$k$"),
    ("E_D", "Disputed",          "boundary verdict"),
    ("E_S", "Rejected",          "setup refused"),
]
B_ROWS = [
    ("B_0", "Proposed",     "HTLC address derived"),
    ("B_1", "BtcLocked",    "funded + \\texttt{OP\\_RETURN}"),
    ("B_2", "BtcRedeemed",  "redeem leaf spent"),
    ("B_3", "BtcRefunded",  "CLTV leaf spent"),
    ("B_R", "ReorgHold",    "mirrored fact orphaned"),
    ("B_S", "Rejected",     "setup refused"),
]
sym = lambda s: s.replace("_", "")               # "E_0" -> "E0"
assert [sym(r[0]) for r in E_ROWS] == enum_symbols("EState")
assert [sym(r[0]) for r in B_ROWS] == enum_symbols("BState")

TRANSIENT = {"E_R", "E_D", "B_R"}                # a hold: left within one window

# ABSORBING is computed, not assumed, and it is NOT the same as the model's B_TERM.
# B_TERM = {B2, B3, BS} names the states in which the Bitcoin LEG has an outcome, but
# B2 and B3 are not absorbing: the block carrying that redeem or refund can still be
# orphaned, which is exactly what R3b exists for. Only the settled-escrow states and BS
# have no transition out of them at all.
have_out = {s[0] for s, _, _ in M.edges} | {s[1] for s, _, _ in M.edges}
ABSORB_E = {"E_" + x[1:] for x in ["E0","E1","E2","E3","E4","E5","ER","ED","ES"]
            if x not in have_out}
ABSORB_B = {"B_" + x[1:] for x in ["B0","B1","B2","B3","BR","BS"] if x not in have_out}
ABSORBING = ABSORB_E | ABSORB_B
assert ABSORBING == {"E_4", "E_5", "E_S", "B_S"}, f"absorbing set changed: {ABSORBING}"
BTC_OUTCOME = {"B_2", "B_3"}                     # leg decided, but still reorg-exposed


def cell(row, avail, counts):
    s, name, meaning = row
    prims = sorted(avail.get(sym(s), ()), key=lambda p: (p[:2], p))
    r = ", ".join(f"$R_{{{p[1:]}}}$" for p in prims) or "--"
    if s in ABSORBING:
        meaning += " (final)"
        assert not prims, f"{s} is absorbing but has recovery {prims}"
    elif s in BTC_OUTCOME:
        meaning += "$^{\\dagger}$"
        assert prims, f"{s} should still be reorg-exposed"
    return f"${s}$&\\textsc{{{name}}}&{meaning}&{r}", counts[sym(s)]


erows = [cell(r, e_avail, ecount) for r in E_ROWS]
brows = [cell(r, b_avail, bcount) for r in B_ROWS]
BLANK = "&&&"


def shade(row_tex, s):
    if s in TRANSIENT:
        return "\\cellcolor{yellow!30}" + row_tex.replace("&", "&\\cellcolor{yellow!30}", 3)
    return row_tex


lines = []
for i in range(max(len(erows), len(brows))):
    b = shade(brows[i][0], B_ROWS[i][0]) if i < len(brows) else BLANK
    e = shade(erows[i][0], E_ROWS[i][0]) if i < len(erows) else BLANK
    lines.append(f"{b}&\n{e}\\\\")

tex = r"""%% Generated by gen_state_table_v4.py -- do not edit by hand.
%% Symbols checked against the contract enums; the recovery column is derived from the
%% transition relation and cross-checked against TLC's own state graph.
\begin{table*}[htb]
\centering\scriptsize
\renewcommand{\arraystretch}{1.12}\setlength{\tabcolsep}{3.5pt}
\caption{States of $\mathcal{M}_B$ (Bitcoin) and $\mathcal{M}_E$ (Ethereum). Shaded rows
are the transient holds, left within one window. \emph{Recovery} lists the primitives
enabled \emph{from} that state, so a dash appears only where a state is absorbing and
there is nothing left to recover. $^{\dagger}$$B_2$ and $B_3$ decide the Bitcoin leg but
are not absorbing: the block carrying that spend can still be orphaned into $B_R$, which
is what $R_{3b}$ exists for.}
\label{tab:state-inventory}
\begin{tabular}{@{}c l l l @{\hspace{7pt}}|@{\hspace{7pt}} c l l l@{}}
\toprule
\multicolumn{4}{@{}c@{\hspace{7pt}}|}{\cellcolor{orange!14}\textbf{$\mathcal{M}_B$ — Bitcoin}} &
\multicolumn{4}{@{\hspace{7pt}}c@{}}{\cellcolor{green!12}\textbf{$\mathcal{M}_E$ — Ethereum}}\\
\midrule
\textbf{Sym}&\textbf{Name}&\textbf{Meaning}&\textbf{Recovery}&
\textbf{Sym}&\textbf{Name}&\textbf{Meaning}&\textbf{Recovery}\\
\midrule
""" + "\n".join(lines) + r"""
\bottomrule
\end{tabular}
\end{table*}
"""
open(os.path.join(HERE, "tab_state_inventory_v4.tex"), "w").write(tex)

print("recovery available, derived from the relation and confirmed against TLC:")
for (row, n), r in zip(erows, E_ROWS):
    print(f"   {r[0]:4} {row.split('&')[-1]:34} {n:2d} of the 30 conditions start here")
print()
for (row, n), r in zip(brows, B_ROWS):
    print(f"   {r[0]:4} {row.split('&')[-1]:34} {n:2d} of the 30 conditions start here")
print("\nwrote tab_state_inventory_v4.tex")
