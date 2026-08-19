#!/usr/bin/env python3
"""
Deadlock-condition catalogue for SwapStateMachineV2 (V4), GENERATED from the same
transition relation as the reachability graph.

The previous catalogue was hand-written, so it could drift from both the model and the
contract -- and it did: it listed conditions on a Bitcoin hold that no code path could
enter. Generating it removes that class of error by construction: every row below is a
state the model reaches, every recovery is an edge the model has, and the terminal is
computed by search rather than asserted.

For each non-final reachable state we record
    * which party's inaction or which fault leaves the swap there,
    * the rollback primitive that removes it,
    * the escrow outcome, and
    * the number of on-chain steps to settle (the bound).

Outputs: deadlock_conditions_v4.csv, deadlock_conditions_v4.md
Run:     python3 deadlock_conditions_v4.py
"""
import os, csv, collections
import importlib.util

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("reach", os.path.join(HERE, "reachability_v4.py"))
reach = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reach)          # re-runs the model; also refreshes its outputs

succ, is_final, seen, name = reach.succ, reach.is_final, reach.seen, reach.name

# ---- classify each non-final state -------------------------------------------------
CAUSE = {
    "E0": ("ab", "initiator never escrows"),
    "E1": ("ab", "responder never funds the HTLC, or its lock is never mirrored"),
    "E2": ("st", "initiator never spends the redeem leaf, or the redeem is never mirrored"),
    "E3": ("st", "nobody calls the permissionless settlement"),
    "ER": ("rg", "Ethereum reorg hold in force"),
    "ED": ("rc", "dispute open, verdict not yet delivered"),
}
BCAUSE = {
    "BR": ("rg", "the block carrying the mirrored Bitcoin fact was orphaned"),
}
RK = {
    "lockEth": "-", "mirrorBtcLock": "-", "mirrorBtcRedeem": "-",
    "R2 finalizeRedeem": "R2", "R1 refund": "R1", "mirrorBtcRefund": "R1",
    "R3e flagReorg": "R3e", "R3e reorgResume": "R3e", "R3e escape->R1": "R3e",
    "R3e escape->R2": "R3e", "R3b flagBtcReorg": "R3b", "R3b restore": "R3b",
    "R3b rollback": "R3b", "R4 openDispute": "R4", "R4 verdict claim": "R4",
    "R4 verdict refund": "R4", "R5 cancelAtE0": "R5", "R5 propose-reject": "R5",
}

# shortest number of steps to a final state, and which finals are reachable
dist, outcome = {}, {}
finals = {s for s in seen if is_final(s)}
radj = collections.defaultdict(list)
adj = collections.defaultdict(list)
for s in seen:
    for t, lab in succ(s):
        adj[s].append((t, lab))
        radj[t].append(s)
for f in finals:
    dist[f] = 0
dq = collections.deque(finals)
while dq:
    t = dq.popleft()
    for s in radj[t]:
        if s not in dist:
            dist[s] = dist[t] + 1
            dq.append(s)


def reachable_finals(s):
    seen_local, q = {s}, collections.deque([s])
    out = set()
    while q:
        x = q.popleft()
        if is_final(x):
            out.add(x[0])
            continue
        for t, _ in adj[x]:
            if t not in seen_local:
                seen_local.add(t)
                q.append(t)
    return out


rows = []
counter = collections.Counter()
for s in sorted(seen):
    if is_final(s):
        continue
    e, b, p, q, h = s
    side = "ETH" if e in CAUSE else ("BTC" if b in BCAUSE else "ETH")
    cause, trigger = CAUSE.get(e, BCAUSE.get(b, ("vf", "invariant violated at setup")))
    if b == "BR":
        cause, trigger = BCAUSE["BR"]
        side = "BTC"
    key = e if b != "BR" else "BR"
    counter[key] += 1
    rid = f"D-{key}.{counter[key]}"

    recoveries = sorted({RK.get(lab, "-") for _, lab in adj[s]} - {"-"})
    outs = sorted(reachable_finals(s))
    rows.append({
        "id": rid,
        "side": side,
        "state": name(s),
        "e": e, "b": b, "reorgPrev": p, "bPrev": q, "heldE": int(h),
        "cause": cause,
        "trigger": trigger,
        "recovery": "|".join(recoveries) or "-",
        "steps_to_settle": dist[s],
        "escrow_outcomes": "|".join(outs),
        "settles": "yes" if dist[s] >= 0 else "NO",
    })

csv_path = os.path.join(HERE, "deadlock_conditions_v4.csv")
with open(csv_path, "w", newline="") as fh:
    w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
    w.writeheader()
    w.writerows(rows)

bound = max(r["steps_to_settle"] for r in rows)
eth_rows = [r for r in rows if r["side"] == "ETH"]
btc_rows = [r for r in rows if r["side"] == "BTC"]

md = [
    "# Deadlock conditions — SwapStateMachineV2 (V4)",
    "",
    f"Generated from the model in `reachability_v4.py`. "
    f"**{len(rows)}** non-final reachable states: "
    f"{len(eth_rows)} where the Ethereum axis is waiting, {len(btc_rows)} where the "
    f"mirrored Bitcoin axis is contested. Every one settles the escrow, in at most "
    f"**{bound}** on-chain steps.",
    "",
    "| id | side | state | cause | trigger | recovery | steps | escrow outcome |",
    "|---|---|---|---|---|---|---|---|",
]
for r in rows:
    md.append("| {id} | {side} | `{state}` | {cause} | {trigger} | {recovery} | "
              "{steps_to_settle} | {escrow_outcomes} |".format(**r))
md += [
    "",
    "Cause codes: `ab` abandonment, `st` stall, `rg` reorganisation, `rc` race/dispute,",
    "`vf` setup-invariant violation.",
    "",
    "## What changed against the previous catalogue",
    "",
    "* Conditions on the Bitcoin hold are now **real**. Previously `B_R` appeared in the",
    "  catalogue while no code path could write it, so those rows described a state the",
    "  contract could not enter.",
    "* The `E_R` rows now carry `reorgPrev`, because which transitions a hold preserves",
    "  depends on it. Without that field the catalogue could not distinguish the hold",
    "  that strands the escrow from the hold that does not — which is precisely the",
    "  defect the previous version had.",
    "* Every row's recovery and bound are computed by search over the transition",
    "  relation rather than asserted, so the catalogue cannot disagree with the",
    "  reachability graph.",
]
open(os.path.join(HERE, "deadlock_conditions_v4.md"), "w").write("\n".join(md) + "\n")

# ---------------------------------------------------------------- LaTeX output
# Emitted from the SAME rows as the CSV and the reachability graph, so the paper
# table cannot drift from the figure. The identity
#       reachable states - final states = deadlock conditions
# is printed in the caption so a reviewer can check consistency at a glance.
TEXCAUSE = {"ab": r"abandon", "st": r"stall", "rg": r"reorg", "rc": r"race", "vf": r"verify"}
SHORT = {
    "initiator never escrows": "initiator never escrows",
    "responder never funds the HTLC, or its lock is never mirrored":
        "responder never funds, or the lock is never mirrored",
    "initiator never spends the redeem leaf, or the redeem is never mirrored":
        "redeem never spent, or never mirrored",
    "nobody calls the permissionless settlement": "settlement not triggered",
    "Ethereum reorg hold in force": "Ethereum hold in force",
    "dispute open, verdict not yet delivered": "verdict not yet delivered",
    "the block carrying the mirrored Bitcoin fact was orphaned":
        "the block carrying a mirrored fact was orphaned",
}
groups = collections.OrderedDict()
for r in rows:
    g = r["id"].split(".")[0].replace("D-", "")
    groups.setdefault(g, []).append(r)

def rk(rs):
    out = set()
    for r in rs:
        for x in r["recovery"].split("|"):
            if x != "-": out.add(x)
    return ", ".join(sorted(out))

compact = [
    r"% GENERATED by docs/deadlock_conditions_v4.py -- do not edit by hand.",
    r"\begin{table}[t]\centering\small",
    r"\caption{Deadlock conditions of the product automaton, generated from the same",
    r"transition relation as Fig.~\ref{fig:reach}. The " + str(len(rows)) + r" conditions are",
    r"exactly the non-final reachable states (" + str(reach.__dict__.get('n_states', len(seen))) +
        r"~reachable $-$~" + str(len(finals)) + r"~final), so the table and the figure cannot disagree.",
    r"Every condition settles the escrow, in at most " + str(bound) + r" on-chain steps.}",
    r"\label{tab:deadlock}",
    r"\begin{tabular}{llrlrl}",
    r"\toprule",
    r"State & Cause & \# & Recovery & Steps & Outcome\\",
    r"\midrule",
]
for g, rs in groups.items():
    st = "$B_R$" if g == "BR" else ("$E_R$" if g == "ER" else ("$E_D$" if g == "ED" else "$E_%s$" % g[1]))
    cause = TEXCAUSE.get(rs[0]["cause"], rs[0]["cause"])
    outs = sorted({o for r in rs for o in r["escrow_outcomes"].split("|")})
    outs = ", ".join("$E_%s$" % (o[1] if o[0] == "E" else o) if o.startswith("E") else o for o in outs)
    compact.append(f"{st} & {cause} & {len(rs)} & {rk(rs)} & "
                   f"{max(int(r['steps_to_settle']) for r in rs)} & {outs}\\\\")
compact += [r"\bottomrule", r"\end{tabular}", r"\end{table}", ""]
open(os.path.join(HERE, "deadlock_table_v4.tex"), "w").write("\n".join(compact))

full = [
    r"% GENERATED by docs/deadlock_conditions_v4.py -- do not edit by hand.",
    r"% Full catalogue; requires \usepackage{longtable,booktabs,array}.",
    r"\begin{longtable}{@{}llllr>{\raggedright\arraybackslash}p{0.34\linewidth}@{}}",
    r"\caption{Full deadlock-condition catalogue (" + str(len(rows)) + r" conditions). A hold is",
    r"written with the state it suspends, e.g.\ $E_R[E_2]$; a trailing $\ast$ marks a swap whose",
    r"Ethereum hold has already been used.}\label{tab:deadlock-full}\\",
    r"\toprule",
    r"ID & Side & State & Recovery & Steps & Trigger\\ \midrule\endfirsthead",
    r"\toprule ID & Side & State & Recovery & Steps & Trigger\\ \midrule\endhead",
    r"\bottomrule\endfoot",
]
def texstate(v):
    v = v.replace("*", r"$\ast$")
    for a, b in (("ER[", "$E_R[$"), ("BR[", "$B_R[$")):
        v = v.replace(a, b)
    return v.replace("_", r"\_")
for r in rows:
    full.append(" & ".join([
        r["id"], r["side"], r"\texttt{" + texstate(r["state"]) + "}",
        r["recovery"].replace("|", ", "), str(r["steps_to_settle"]),
        SHORT.get(r["trigger"], r["trigger"])]) + r"\\")
full += [r"\end{longtable}", ""]
open(os.path.join(HERE, "deadlock_table_v4_full.tex"), "w").write("\n".join(full))

print(f"{len(rows)} deadlock conditions  ({len(eth_rows)} ETH-side, {len(btc_rows)} BTC-side)")
print(f"worst-case steps to settle the escrow: {bound}")
print(f"every condition settles: {all(r['settles'] == 'yes' for r in rows)}")
print("wrote deadlock_conditions_v4.csv + .md + deadlock_table_v4.tex + _full.tex")
