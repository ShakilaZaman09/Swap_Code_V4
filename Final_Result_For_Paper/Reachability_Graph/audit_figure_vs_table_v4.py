#!/usr/bin/env python3
"""Check the RENDERED reachability figure against the table's measured rollback paths.

The model labels an edge in one of two styles -- by recovery primitive ("R3b rollback")
or by contract call ("mirrorBtcRefund") -- so a transition matches if EITHER the primitive
prefix or the call name is present. Fails loudly on a missing edge or an unattributable one.
"""
import json, os, re, sys

from paths import HERE, SUITE

dot = open(os.path.join(HERE, "reachability_model_v4.dot")).read()
lab = {}
for a, b, l in re.findall(r'^"([^"]+)" -> "([^"]+)" \[label="([^"]*)"', dot, flags=re.M):
    if not a.startswith("k"):
        lab[(a, b)] = set(l.split(r"\n"))

def matches(op, labels):
    prim, call = op.split(":")[0], op.split(":")[1].lower().replace("re-mirror", "mirrorbtc")
    for l in labels:
        low = l.lower().replace(" ", "")
        if l.startswith(prim + " ") or l == prim:  return True      # primitive style
        if call in low:                            return True      # contract-call style
    return False

rows = json.load(open(SUITE))["rows"]
bad, n = [], 0
for r in rows:
    tr = r["trace"]
    if not tr:                                    # rejected inside propose
        n += 1
        if "R5 propose-reject" not in lab.get(("E0/B0", r["terminal"]), set()):
            bad.append((r["id"], "E0/B0->ES/BS", "propose-reject label absent"))
        continue
    for st in tr:
        n += 1
        e = (st["from"], st["to"])
        if e not in lab:
            bad.append((r["id"], f"{e[0]}->{e[1]}", "EDGE ABSENT FROM FIGURE")); continue
        if not matches(st["op"], lab[e]):
            bad.append((r["id"], f"{e[0]}->{e[1]}", st["op"], sorted(lab[e])))

print(f"transitions checked : {n}")
print(f"figure edges        : {len(lab)}")
print(f"mismatches          : {len(bad)}")
for b in bad: print("    ", b)
print("VERDICT:", "PASS — every table transition is present and correctly labelled in the figure"
      if not bad else "FAIL")
sys.exit(1 if bad else 0)
