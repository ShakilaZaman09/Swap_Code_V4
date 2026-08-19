#!/usr/bin/env python3
"""
EDGE CATALOGUE for the V4 reachability graph.

The figure is deliberately unlabelled -- 52 labels make it unreadable in print.
This script writes the missing half: for every edge of the graph, WHAT event it
is, WHO may cause it, WHAT it must prove, and WHY the edge has to exist.

The state pairs under each entry are generated from TLC's own dump, not typed by
hand, so the catalogue cannot drift from the verified graph. The prose is keyed
to the deployed contract (contracts/SwapStateMachineV2.sol) with line numbers.

The script fails if the graph contains an action with no entry, or an entry that
names no edge in the graph -- so neither list can silently rot.

In:  tlc_graph_v4.json
Out: edge_catalogue_v4.txt, tab_edges_v4.tex
"""
import json, os, collections

from paths import HERE
G = json.load(open(os.path.join(HERE, "tlc_graph_v4.json")))
edges = [(tuple(s), tuple(t), lab) for s, t, lab in G["edges"]]
PROJ = lambda s: f"{s[0]}/{s[1]}"

# ---------------------------------------------------------------------------------
# One entry per TLA+ action. Fields:
#   op      the name used in the paper / the deadlock table
#   fn      the contract function, with its line in SwapStateMachineV2.sol
#   who     who may call it -- this is the difference between a liveness assumption
#           and a liveness guarantee, so it is stated for every edge
#   guard   the precondition the contract checks
#   proof   what the caller must PROVE (not merely assert)
#   event   what is actually happening in the world
#   why     why the edge exists, and what would break without it
# ---------------------------------------------------------------------------------
CAT = {
"ProposeReject": dict(
    op="R5 propose-reject", fn="propose L282 / _reject L313", who="anyone (the proposer)",
    guard="a setup invariant fails: zero value or zero hashlock, T_B >= T_E, "
          "margin T_E - T_B < minMargin, or T_E already past",
    proof="none needed -- the terms are on-chain and checked arithmetically",
    event="the swap is registered with terms that cannot be settled safely, so it is "
          "refused at birth instead of accepted",
    why="Without it a swap with T_B >= T_E would be accepted, and the initiator's refund "
        "could open before the responder's Bitcoin refund -- the classic one-sided loss. "
        "V4 writes nothing before validation, so a rejected id leaves no terms behind."),

"CancelAtE0": dict(
    op="R5 cancelAtE0", fn="cancelAtE0 (L322)", who="anyone",
    guard="e = E0, not funded, and t >= proposalDeadline (propose + 1 hour)",
    proof="none -- non-funding is observable from the contract's own state",
    event="the initiator proposed and then never escrowed; the proposal is closed out",
    why="Gives the abandoned-at-setup case a terminal. Without it E0 would sit open "
        "forever holding the hashlock reservation."),

"LockEth": dict(
    op="lockEth", fn="lockEth (L337)", who="the initiator only",
    guard="e = E0, not funded, msg.value = v_E exactly, t < proposalDeadline, "
          "and the hashlock is not already in use",
    proof="the value itself -- the escrow is the evidence",
    event="the initiator escrows exactly v_E on Ethereum; the swap becomes live",
    why="The first forward edge. C7: the hashlock is reserved HERE and not at propose, "
        "because reserving at propose let one free transaction permanently reject a "
        "victim's swap by front-running its H."),

"MirrorBtcLock": dict(
    op="mirrorBtcLock", fn="mirrorBtcLock (L356)", who="anyone (permissionless)",
    guard="_at(E1) and b = B0",
    proof="an SPV Merkle inclusion proof of the funding tx in a block buried k = 3 deep, "
          "plus content checks: the output is P2WSH of the given witness script, its "
          "value equals v_B, and the script's hashlock equals H",
    event="the responder funded the Bitcoin HTLC and somebody proved it to Ethereum",
    why="This is where BTC -> ETH enforcement happens. The content checks are what make "
        "the mirror a mirror: a lock for the wrong amount or the wrong hashlock is "
        "rejected, so B1 cannot be written for an HTLC that does not match the terms. "
        "The observed CLTV height is recorded here and is what the refund mirror is "
        "later checked against."),

"MirrorBtcRedeem": dict(
    op="mirrorBtcRedeem", fn="mirrorBtcRedeem (L396)", who="anyone (permissionless)",
    guard="_at(E2) and b = B1",
    proof="sha256(secret) = H, an SPV proof of the spending tx, and -- C4 -- that the tx "
          "SPENDS THE FUNDING OUTPOINT",
    event="the initiator took the bitcoin by spending the redeem leaf, revealing the "
          "preimage; the spend is mirrored on Ethereum",
    why="C4: the outpoint binding is the fix for a redeem that was previously tied to "
        "the swap only by the preimage. The secret is not persisted -- it is already "
        "public in the Bitcoin witness; atomicity is carried by the recorded b = B2, "
        "which blocks the conflicting refund permissionlessly."),

"FinalizeRedeem": dict(
    op="R2 finalizeRedeem", fn="finalizeRedeem (L427)", who="anyone (permissionless)",
    guard="_at(E3) and b = B2",
    proof="none beyond the already-mirrored state -- the evidence was checked at E3",
    event="the escrow is paid to the responder, completing the swap",
    why="C1: enabled INSIDE the Ethereum hold, which is exactly what removes the "
        "ER/B2 sink of the earlier design. Permissionless and with the payee fixed to "
        "the responder, so it is front-run safe; C6: settlement can never revert -- a "
        "failed push is credited for withdrawal instead of leaving a sink."),

"Refund": dict(
    op="R1 refund", fn="refund (L444)", who="anyone (permissionless), pays the initiator",
    guard="_at(E1) or _at(E2), and the verdict is 2",
    proof="C9 -- EVIDENCE, not a clock: either b = B3 (the CLTV refund is proven) or "
          "b = B0 with t >= T_E (no HTLC was ever mirrored). At b = B2 it reverts "
          "BtcRedeemed; at b = B1 or BR it reverts, because the outcome is unknown",
    event="the escrow returns to the initiator, on proof that she did not take the "
          "bitcoin",
    why="The single most important guard in V4. A timeout-only refund would let the "
        "initiator redeem on Bitcoin and refund on Ethereum -- the grab-both edge. "
        "B1 is the only Bitcoin state with no unproven exit, and the contract refuses "
        "to guess there; the Bitcoin hold always resolves within one window, so "
        "refusing cannot stall."),

"MirrorBtcRefund": dict(
    op="mirrorBtcRefund", fn="mirrorBtcRefund (L468)", who="anyone (permissionless)",
    guard="b = B1 and e != E4",
    proof="SPV proof of the spend, that it spends the funding outpoint, and -- C4 -- "
          "that its locktime and its block height both reach the CLTV height READ FROM "
          "the funding script",
    event="the responder reclaimed his bitcoin through the CLTV leaf after the "
          "initiator failed to redeem",
    why="C4: checking against the height read from the script, not a unix timestamp "
        "Bitcoin never enforced, is what stops an unbound B3 from becoming a griefing "
        "vector -- the R4 verdict reads b = B3 to refuse a claim. C8: refusing this "
        "once e = E4 removes (E4,B3) from the reachable space rather than leaving it "
        "to an assumption."),

"FlagReorg": dict(
    op="R3e flagReorg", fn="flagReorg (L505)", who="a party only, and at most once",
    guard="not heldE, e in {E1, E2, E3}",
    proof="NONE -- and deliberately so",
    event="a party claims an Ethereum reorganisation and suspends the Ethereum axis",
    why="A contract cannot observe a reorg of its own chain: such a reorg rewinds the "
        "contract's state atomically with the chain, so there is nothing left to "
        "inspect. The hold therefore takes no evidence and is made safe by "
        "CONSTRUCTION instead -- it only EXTENDS T_E, so it can never remove the "
        "initiator's refund and can only buy the responder time. The initiator has no "
        "incentive to call it; the responder may call it once. That bounds liveness "
        "without an oracle."),

"ReorgResume": dict(
    op="R3e reorgResume", fn="reorgResume (L524)", who="anyone (permissionless)",
    guard="e = ER and t < T_R",
    proof="none",
    event="the claimed reorg cleared before the hold window expired; the axis returns "
          "to the state it suspended",
    why="Makes the hold transient rather than absorbing. reorgPrev is what the machine "
        "returns to, which is why the model carries it."),

"EscapeToR2": dict(
    op="R3e escape -> R2", fn="reorgEscape (L538)", who="anyone (permissionless)",
    guard="e = ER, t >= T_R AND t >= T_E, b = B2, and b != BR",
    proof="the same evidence every other exit reads (verdict 1: the redeem is mirrored)",
    event="the hold expired while the Bitcoin redeem was already proven; the swap "
          "COMPLETES to the responder",
    why="C2: the hold is strictly harder to exit than R1, so it cannot produce an "
        "outcome the suspended state could not. At b = B2 it must complete rather than "
        "refund -- refunding there would be exactly the grab-both edge ER/B2 -> E5/B2. "
        "Expiry of a hold is not itself evidence about the Bitcoin leg."),

"EscapeToR1": dict(
    op="R3e escape -> R1", fn="reorgEscape (L538)", who="anyone (permissionless)",
    guard="e = ER, t >= T_R AND t >= T_E, b in {B0, B3}, and b != BR",
    proof="verdict 2: the CLTV refund is proven, or no HTLC was ever mirrored",
    event="the hold expired with the Bitcoin leg proven not taken; the escrow returns "
          "to the initiator",
    why="Same evidence rule as R1. Without the t >= T_E conjunct the hold would be an "
        "EASIER exit than the refund it suspends, and a party could use it to escape "
        "a state the refund guard would have blocked."),

"FlagBtcReorg": dict(
    op="R3b flagBtcReorg", fn="flagBtcReorg (L566)", who="anyone (permissionless)",
    guard="the escrow has not settled, b in {B1, B2, B3}",
    proof="btcMirror.isCanonical(blk) must be FALSE -- otherwise it reverts "
          "StillCanonical()",
    event="the block carrying a mirrored Bitcoin fact left the canonical chain; the "
          "Bitcoin axis is suspended",
    why="C3: unlike an Ethereum reorg, a Bitcoin reorg IS verifiable here, because the "
        "relay reports which block holds each height. So this hold is permissionless "
        "and cannot be faked -- the evidence is on-chain, not a party's claim. In the "
        "earlier version B_R appeared in the enum and in one guard while no code path "
        "could write it, so four states of the published space were unreachable."),

"RestoreBtc": dict(
    op="R3b restore", fn="resolveBtcReorg (L592)", who="anyone (permissionless)",
    guard="b = BR and the orphaned block is canonical again",
    proof="btcMirror.isCanonical(blk) is TRUE again",
    event="the reorganisation reversed itself and the orphaned block re-entered the "
          "canonical chain; the mirrored fact stands",
    why="The ONLY edge excluded from the recovery bound. It fires solely if the "
        "environment puts the block back, which no party can force, so a liveness "
        "claim may not use it. It is drawn grey in the figure for that reason, and the "
        "second negative control removes the alternative exit to show the bound really "
        "does not depend on it."),

"RollbackLock": dict(
    op="R3b rollback (lock)", fn="resolveBtcReorg L592 / _rollbackE L619",
    who="anyone (permissionless)",
    guard="b = BR, bPrev = B1, and t >= T_RB",
    proof="the block is still not canonical when the window expires",
    event="the funding transaction is gone for good; the mirrored HTLC is erased and "
          "the Ethereum axis steps back from E2 to E1 in the same call",
    why="The lockstep rollback is what stops the two axes disagreeing. Without it "
        "Ethereum would still believe a Bitcoin HTLC exists that no longer does, and "
        "the refund guard would keep refusing at b = B1 forever. Under an Ethereum "
        "hold the rollback rewrites reorgPrev instead of e, so the hold survives."),

"RollbackSpend": dict(
    op="R3b rollback (spend)", fn="resolveBtcReorg L592 / _rollbackE L619",
    who="anyone (permissionless)",
    guard="b = BR, bPrev in {B2, B3}, and t >= T_RB",
    proof="the block is still not canonical when the window expires",
    event="the redeem or refund spend is gone; the coins are locked again, so the "
          "Bitcoin axis returns to B1 and E3 steps back to E2",
    why="Together with the lock rollback this gives BR two exits, one of which is "
        "ALWAYS enabled -- which is precisely why a Bitcoin hold cannot stall. It is "
        "also why the guaranteed recovery diameter is 3 and not unbounded."),

"OpenDispute": dict(
    op="R4 openDispute", fn="openDispute (L627)", who="a party only",
    guard="e = E2 EXACTLY -- not through a hold",
    proof="none",
    event="a party escalates a contended settlement to the arbiter",
    why="ED suspends E2, so every transition E2 had stays enabled during a dispute. "
        "C1a: omitting that widening leaves a genuine sink -- a dispute opened while "
        "the initiator's redeem was unmirrored would lock the responder out of "
        "mirrorBtcRedeem, his only route to the escrow, while the refund leaf was "
        "already unspendable."),

"VerdictResponder": dict(
    op="R4 verdict -> responder", fn="resolveDispute (L646)", who="anyone (permissionless)",
    guard="e = ED, b = B2, and b != BR",
    proof="verdict 1 -- the redeem is mirrored",
    event="the arbiter would rule for the responder and pay him the escrow",
    why="UNREACHABLE, and that is a result rather than an oversight: the only way to "
        "reach b = B2 is mirrorBtcRedeem, and that call moves e out of ED to E3 in the "
        "same transaction (_leave). So a dispute can only ever be resolved FOR THE "
        "INITIATOR; the responder's way out of a dispute is to mirror the redeem and "
        "finalize, both permissionless, not to wait for a verdict. The branch stays in "
        "the contract as a defensive default. C9: it takes NO preimage -- the previous "
        "claim branch paid on a preimage alone, and a preimage can become public "
        "without the redeem ever confirming (a fee-bumped CLTV refund can replace a "
        "broadcast redeem), after which the responder holds his bitcoin AND the "
        "preimage, so a public preimage cannot decide between the two outcomes."),

"VerdictInitiator": dict(
    op="R4 verdict -> initiator", fn="resolveDispute (L646)", who="anyone (permissionless)",
    guard="e = ED, b in {B0, B3}, and b != BR",
    proof="verdict 2 -- the CLTV refund is proven, or no HTLC exists and t >= T_E",
    event="the arbiter rules for the initiator and the escrow is returned",
    why="The dispute reads the SAME evidence as every other exit, so it cannot invent "
        "a fact or reach an outcome the ordinary path could not. The arbiter chooses "
        "nothing; it only applies the rule earlier than a party would."),
}

# ---------------------------------------------------------------- consistency checks
by_act = collections.defaultdict(set)
for s, t, lab in edges:
    if PROJ(s) != PROJ(t):
        by_act[lab].add((PROJ(s), PROJ(t)))
missing = sorted(set(by_act) - set(CAT))
assert not missing, f"graph has actions with no catalogue entry: {missing}"

# A contract branch that no reachable state enables. VerdictResponder is the one such
# branch and the catalogue explains why; pinning the set here means a FUTURE change
# that silently kills a different edge still fails this build.
UNREACHABLE = {"VerdictResponder"}
dead = set(CAT) - set(by_act)
assert dead == UNREACHABLE, f"unreachable actions changed: expected {UNREACHABLE}, got {dead}"

n_pairs = len({(PROJ(s), PROJ(t)) for s, t, _ in edges if PROJ(s) != PROJ(t)})

ORDER = ["ProposeReject", "CancelAtE0", "LockEth", "MirrorBtcLock", "MirrorBtcRedeem",
         "FinalizeRedeem", "Refund", "MirrorBtcRefund", "FlagReorg", "ReorgResume",
         "EscapeToR2", "EscapeToR1", "FlagBtcReorg", "RestoreBtc", "RollbackLock",
         "RollbackSpend", "OpenDispute", "VerdictResponder", "VerdictInitiator"]
assert set(ORDER) == set(CAT), "ORDER must list every catalogue entry exactly once"


def wrap(text, width, indent):
    out, line = [], ""
    for w in text.split():
        if len(line) + len(w) + 1 > width:
            out.append(line)
            line = w
        else:
            line = (line + " " + w).strip()
    out.append(line)
    return ("\n" + " " * indent).join(out)


L = ["EDGE CATALOGUE  --  V4 product automaton  M_E x M_B",
     "=" * 78, "",
     "What every edge of fig_reachability_tlc_v4 is, and why it exists.",
     f"{len(CAT)} contract events produce the {n_pairs} edges between the 19 (e,b) states",
     f"observable on-chain ({len(UNREACHABLE)} of the {len(CAT)} is unreachable and says so).",
     "The state pairs under each entry are generated from TLC's own state dump; the",
     "prose is keyed to contracts/SwapStateMachineV2.sol.",
     "",
     "WHO may call an edge is stated for every entry, because that is the difference",
     "between a liveness ASSUMPTION and a liveness GUARANTEE: an edge only a party can",
     "take cannot be relied on, and none of the exits below are of that kind.",
     ""]
for k in ORDER:
    c = CAT[k]
    pairs = sorted(by_act[k])
    L += ["-" * 78,
          f"{c['op']}      [{k}]" + ("   *** UNREACHABLE ***" if k in UNREACHABLE else ""),
          f"  contract : {c['fn']}",
          f"  who      : {c['who']}",
          f"  guard    : {wrap(c['guard'], 64, 13)}",
          f"  proves   : {wrap(c['proof'], 64, 13)}",
          f"  event    : {wrap(c['event'], 64, 13)}",
          f"  why      : {wrap(c['why'], 64, 13)}",
          f"  edges({len(pairs)}) : " + (wrap(", ".join(f"{a}->{b}" for a, b in pairs), 64, 13)
                                        if pairs else "none -- no reachable state enables it"),
          ""]
txt = "\n".join(L)
open(os.path.join(HERE, "edge_catalogue_v4.txt"), "w").write(txt + "\n")

# ------------------------------------------------------------------------ LaTeX
esc = lambda s: (s.replace("\\", r"\textbackslash{}").replace("_", r"\_")
                 .replace("&", r"\&").replace("%", r"\%").replace("#", r"\#")
                 .replace(">=", r"$\ge$").replace("!=", r"$\ne$").replace("->", r"$\to$"))
rows = []
for k in ORDER:
    c = CAT[k]
    pairs = sorted(by_act[k])
    rows.append(
        f"\\textbf{{{esc(c['op'])}}} & {esc(c['who'])} & {esc(c['guard'])} & "
        f"{esc(c['proof'])} & {esc(c['event'])}\\\\\n"
        f"\\multicolumn{{5}}{{@{{}}p{{\\dimexpr\\textwidth-2\\tabcolsep}}@{{}}}}{{%\n"
        f"\\footnotesize\\itshape\\hspace{{1em}}{esc(c['why'])}\\quad"
        + (f"[{len(pairs)} edge{'s' if len(pairs) != 1 else ''}: "
           f"{esc(', '.join(f'{a}->{b}' for a, b in pairs))}]"
           if pairs else r"[\textbf{no reachable state enables it}]")
        + "}\\\\[2pt]")

tex = r"""%% Generated by gen_edge_catalogue_v4.py -- do not edit by hand.
\begin{table*}[!t]
\centering
\caption{\textbf{What every edge of Fig.~\ref{fig:reachability-tlc-v4} is.} The """ + str(len(CAT)) + r"""
events below generate all """ + str(n_pairs) + r""" transitions between the 19 on-chain-observable states of
$\mathcal{M}_E \otimes \mathcal{M}_B$. \emph{Who} matters as much as \emph{what}: an exit only a
party can take cannot carry a liveness guarantee, and every settlement and rollback edge here is
permissionless. \emph{Proves} separates the edges that require on-chain evidence from the one
edge (\textsc{flagReorg}) that cannot, and is made safe by construction instead. The italic line
gives the reason the edge exists and what breaks without it.}
\label{tab:edges-v4}
\renewcommand{\arraystretch}{1.15}
\setlength{\tabcolsep}{3.5pt}
\scriptsize
\begin{tabular}{@{}p{0.115\textwidth} p{0.10\textwidth} p{0.235\textwidth} p{0.235\textwidth} p{0.235\textwidth}@{}}
\toprule
\textbf{Edge} & \textbf{Who may call} & \textbf{Guard} & \textbf{Must prove} & \textbf{What is happening}\\
\midrule
""" + "\n".join(rows) + r"""
\bottomrule
\end{tabular}
\end{table*}
"""
open(os.path.join(HERE, "tab_edges_v4.tex"), "w").write(tex)

print(f"{len(CAT)} events -> {n_pairs} projected edges, all accounted for")
for k in ORDER:
    print(f"  {CAT[k]['op']:26s} {len(by_act[k]):2d} edge(s)")
print("wrote edge_catalogue_v4.txt and tab_edges_v4.tex")
