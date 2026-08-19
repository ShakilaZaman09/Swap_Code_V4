#!/usr/bin/env python3
"""Audit every MEASURED transition against the contract's own guards, on BOTH axes.

Rules are transcribed from SwapStateMachineV2.sol, including the two clauses that make
the recovery bookkeeping non-obvious:
  _at(s,want)  : s.e == want, OR (s.e == ER and reorgPrev == want), OR (s.e == ED and want == E2)
  _leave(s,n)  : sets s.e = n and CLEARS the hold, so a held action completing exits ER
  _rollbackE   : writes reorgPrev when s.e == ER, otherwise writes s.e
Fails loudly if any observed transition is not permitted.
"""
import json, collections, sys

rows = json.load(open("deadlock_suite_v4.json"))["rows"]
E_AS = {"E2": {"E2", "ED"}, "E3": {"E3"}}          # states that count AS a given e, via _at

def e_ok(op, ef, et):
    if op == "cancelAtE0":       return (ef, et) == ("E0", "ES")
    if op == "refund":           return ef in ("E1", "E2") and et == "E5"
    if op == "finalizeRedeem":   return ef == "E3" and et == "E4"
    if op == "resolveDispute":   return ef == "ED" and et in ("E4", "E5")
    if op == "reorgEscape":      return ef == "ER" and et in ("E4", "E5")
    if op in ("mirrorBtcRefund", "re-mirrorRefund"):
        return ef == et                              # mirrorBtcRefund never moves e
    if op == "re-mirrorRedeem":
        # _at(s,E2) admits E2, ED, and ER[reorgPrev=E2]; _leave then sets e = E3
        return ef in ("E2", "ED", "ER") and et == "E3"
    if op == "resolveBtcReorg":
        # rollback: _at(s,E2) -> E1 (so E2 or ED -> E1); _at(s,E3) -> E2;
        # when s.e == ER only reorgPrev is written, so e is unchanged
        return (ef, et) in (("E2", "E1"), ("ED", "E1"), ("E3", "E2")) or ef == et
    return False

def b_ok(op, bf, bt):
    if op == "cancelAtE0":       return (bf, bt) == ("B0", "BS")
    if op in ("mirrorBtcRefund", "re-mirrorRefund"): return (bf, bt) == ("B1", "B3")
    if op == "re-mirrorRedeem":  return (bf, bt) == ("B1", "B2")
    if op == "resolveBtcReorg":  return bf == "BR" and bt in ("B0", "B1")
    return bf == bt                                   # settlement never moves the mirror

bad, n = [], collections.Counter()
for r in rows:
    for st in r["trace"]:
        op = st["op"].split(":")[1]; n[op] += 1
        ef, bf = st["from"].split("/"); et, bt = st["to"].split("/")
        if not e_ok(op, ef, et): bad.append((r["id"], op, f"ETH {ef}->{et}"))
        if not b_ok(op, bf, bt): bad.append((r["id"], op, f"BTC {bf}->{bt}"))

print("transitions audited :", sum(n.values()))
print("by operation        :", dict(n))
print("ILLEGAL transitions :", len(bad))
for b in bad: print("    ", b)
print("path ends at terminal, all rows:",
      all((not r["trace"]) or r["trace"][-1]["to"] == r["terminal"] for r in rows))
sys.exit(1 if bad else 0)
