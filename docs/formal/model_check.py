#!/usr/bin/env python3
"""
Explicit-state model checking of SwapStateMachineV2 (product automaton M_E x M_B).

We model the contract as a finite Kripke structure  M = (S, s0, R, L):
  * S  : product states (e,b), e in M_E, b in M_B (Ethereum's mirrored view of BTC)
  * s0 : (E0,B0)
  * R  : the transition relation `succ`, faithful to SwapStateMachineV2.sol, i.e. the SAME
         relation drawn in docs/reachability.pdf.  Distinguishing feature vs. the baseline: refund
         carries the guard b != B2 and is disallowed from E3, and there are two redeem routes
         (single mirrored route: mirrorBtcRedeem -> finalizeRedeem; no direct route).
  * L  : atomic propositions Terminal, Inconsistent (grab-both), Contradictory (ill-formed).

By exhaustive fixpoint computation (what TLC/SPIN do internally for finite systems) we check:
  (P1) AG EF Terminal                 -- deadlock-freedom (no sink; every state reaches T_f)
  (P2) AG (~Terminal => EX true)      -- no immediate sink
  (P3) AG ~Contradictory              -- well-formedness / state-synchronization invariant
  (P4) recovery diameter k            -- every state reaches a terminal in <= k steps
  (P5) AG ~Inconsistent               -- ATOMICITY: the grab-both terminal E5/B2 is never reached
                                         (holds structurally here, unlike the timelock-only baseline)
  (RF) race-freedom                   -- P5 verified over ALL interleavings = no schedule is unfair

It also enumerates every reachable simple path to a terminal (for reachable_paths.pdf).

Run:  python3 model_check.py       (pure Python)
Out:  model_check.{txt,json}, and the path list consumed by make_paths_pdf.py
"""
import os, json, collections

HERE = os.path.dirname(os.path.abspath(__file__))

E_TERM = {"E4", "E5", "ES"}; B_TERM = {"B0", "B2", "B3", "BS"}   # B0 = never funded, nothing outstanding
def is_terminal(s): e, b = s; return e in E_TERM and b in B_TERM
def e_live(e): return e not in E_TERM
def inconsistent(s):                    # grab-both: one leg redeemed while the other refunded
    e, b = s
    return (e == "E5" and b == "B2") or (e == "E4" and b == "B3")
def contradictory(s):                   # E2/E3 presuppose the BTC lock is mirrored (b >= B1)
    e, b = s
    return e in ("E2", "E3") and b in ("B0", "BS")

def succ(s):
    """Transition relation FAITHFUL to SwapStateMachineV2.sol.  Returns (dst, label) pairs.

    Faithfulness notes (each of these was wrong in the earlier model):
      * The mirrored Bitcoin axis does NOT move on its own. b is written only by the
        Ethereum transitions that write it: mirrorBtcLock (B0->B1, with E1->E2),
        mirrorBtcRedeem (B1->B2, with E2->E3), the R4 claim verdict (->B2), _reject
        (->BS, with ->ES), and mirrorBtcRefund (B1->B3) which is the ONLY transition
        that moves b alone.
      * reorgResume returns to s.reorgPrev, not to a state guessed from b. Because b is
        written together with e, reorgPrev is a FUNCTION of b: B0=>E1, B2=>E3, else E2.
      * There is no redeemWithSecret: the direct route was deleted from the contract, so
        the only ETH redeem route is mirrorBtcRedeem -> finalizeRedeem.
      * There is no BR hold: nothing in the contract can write one.
      * reorgEscape at b==B2 COMPLETES to E4 (R3->R2); without it ER/B2 is a dead end.
      * The R4 claim verdict is blocked once b==B3 (else Bob takes BTC and ETH).
    """
    e, b = s
    if is_terminal(s): return []
    out = []
    if e == "E0":
        out += [(("E1", b), "lockEth"), (("ES", "BS"), "R5 reject / cancelAtE0")]
    elif e == "E1":
        if b == "B0": out += [(("E2", "B1"), "mirrorBtcLock")]        # writes e AND b
        out += [(("ER", b), "R3 flagReorg")]
        if b != "B2": out += [(("E5", b), "R1 refund")]
    elif e == "E2":
        if b == "B1": out += [(("E3", "B2"), "mirrorBtcRedeem")]      # writes e AND b
        out += [(("ER", b), "R3 flagReorg"), (("ED", b), "R4 openDispute")]
        if b != "B2": out += [(("E5", b), "R1 refund")]
    elif e == "E3":
        out += [(("E4", b), "finalizeRedeem"), (("ER", b), "R3 flagReorg")]   # no refund from E3
    elif e == "ER":
        prev = "E1" if b == "B0" else ("E3" if b == "B2" else "E2")   # == s.reorgPrev
        out += [((prev, b), "R3 reorgResume")]
        if b == "B2": out += [(("E4", b), "R3->R2 escape")]           # settle, never strand
        else:         out += [(("E5", b), "R3->R1 escape")]
    elif e == "ED":
        if b != "B3": out += [(("E4", "B2"), "R4 verdict: claim")]    # guarded: no claim after refund
        out += [(("E5", b), "R4 verdict: refund")]
    if b == "B1":
        out += [((e, "B3"), "mirrorBtcRefund")]                       # the only b-only move
    return out

# ---------- reachable state space (explicit-state) ----------
s0 = ("E0", "B0")
S = {s0}; R = []; q = collections.deque([s0])
while q:
    s = q.popleft()
    for t, lab in succ(s):
        R.append((s, t, lab))
        if t not in S: S.add(t); q.append(t)
terminals = {s for s in S if is_terminal(s)}

# ---------- EF Terminal : backward reachability + distance ----------
pre = collections.defaultdict(list)
for s, t, _ in R: pre[t].append(s)
EF_T = set(terminals); dist = {s: 0 for s in terminals}; q = collections.deque(terminals)
while q:
    t = q.popleft()
    for s in pre[t]:
        if s not in EF_T: EF_T.add(s); dist[s] = dist[t] + 1; q.append(s)

# ---------- CTL properties ----------
nonterm  = [s for s in S if not is_terminal(s)]
P1_sinks = [s for s in S if s not in EF_T]
P2_dead  = [s for s in nonterm if not succ(s)]
P3_bad   = [s for s in S if contradictory(s)]
diameter = max((dist[s] for s in nonterm), default=0)
incons   = sorted(f"{e}/{b}" for (e, b) in S if inconsistent((e, b)))
P1, P2, P3, P5 = len(P1_sinks) == 0, len(P2_dead) == 0, len(P3_bad) == 0, len(incons) == 0

# ---------- all reachable simple paths to terminals (with labels) ----------
paths = []
def dfs(s, trail, visited):
    if is_terminal(s):
        paths.append(list(trail) + [(s, None)]); return
    for t, lab in succ(s):
        if t in visited: continue
        dfs(t, trail + [(s, lab)], visited | {t})
dfs(s0, [], {s0})
by_term = collections.Counter(p[-1][0] for p in paths)

lines = []
def w(x): lines.append(x); print(x)
w("EXPLICIT-STATE MODEL CHECK  --  SwapStateMachineV2 product automaton  M_E x M_B")
w(f"  reachable states |S|                    : {len(S)}")
w(f"  transitions |R|                         : {len(R)}")
w(f"  terminal states                         : {sorted('/'.join(t) for t in terminals)}")
w("")
w(f"  (P1) AG EF Terminal  (deadlock-freedom) : {'HOLDS' if P1 else 'FAILS'}"
  + ("" if P1 else f"  sinks={sorted('/'.join(s) for s in P1_sinks)}"))
w(f"  (P2) AG (~Terminal => EX true)          : {'HOLDS' if P2 else 'FAILS'}"
  + ("" if P2 else f"  dead={sorted('/'.join(s) for s in P2_dead)}"))
w(f"  (P3) AG ~Contradictory (state sync)     : {'HOLDS' if P3 else 'FAILS'}"
  + ("" if P3 else f"  bad={sorted('/'.join(s) for s in P3_bad)}"))
w(f"  (P4) bounded recovery: diameter k       : {diameter}")
w(f"  (P5) AG ~Inconsistent (atomicity)       : {'HOLDS' if P5 else 'reachable: ' + str(incons)}")
w(f"  (RF) race-freedom (P5 over all schedules): {'HOLDS' if P5 else 'FAILS'}")
w("")
w(f"  reachable simple paths to terminals     : {sum(by_term.values())} total  ->  "
  + ", ".join(f"{'/'.join(t)}={by_term[t]}" for t in sorted(by_term)))
verdict = P1 and P2 and P3 and P5
w(f"  RESULT: atomicity + deadlock-freedom + race-freedom "
  f"{'VERIFIED' if verdict else 'NOT verified'} over all {len(S)} reachable states.")

json.dump({"states": len(S), "transitions": len(R),
           "terminals": sorted('/'.join(t) for t in terminals),
           "P1_deadlock_free": P1, "P2_no_sink": P2, "P3_state_sync_wellformed": P3,
           "P4_diameter": diameter, "P5_atomicity_no_grabboth": P5,
           "RF_race_free": P5, "grab_both_reachable": bool(incons),
           "paths_to_terminals": {'/'.join(t): by_term[t] for t in sorted(by_term)},
           "verified": verdict},
          open(os.path.join(HERE, "model_check.json"), "w"), indent=2)
open(os.path.join(HERE, "model_check.txt"), "w").write("\n".join(lines) + "\n")

# expose the paths for make_paths_pdf.py
def get_paths(): return paths
if __name__ == "__main__":
    print("\nwrote model_check.{txt,json}")
