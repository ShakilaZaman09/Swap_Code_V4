#!/usr/bin/env python3
"""
Where everything lives, resolved once.

Every script in this folder needs the same three locations, and hard-coding
`../..` in each of them is how a folder move turns into six silent breakages.
Resolution is by SEARCH, not by counting directory levels, so the folder can be
moved or renamed without touching any script.

  HERE      this folder
  ROOT      the Swap_Code_Version4 checkout (the dir holding docs/ and contracts/)
  DOCS      ROOT/docs        -- the python reachability model we cross-check against
  DEADLOCK  the folder holding deadlock_suite_v4.json (the 30 measured conditions)
"""
import os

HERE = os.path.dirname(os.path.abspath(__file__))


def _find_up(marker, start=HERE, limit=6):
    """Walk up from `start` until a directory contains `marker`."""
    d = start
    for _ in range(limit):
        if os.path.exists(os.path.join(d, marker)):
            return d
        p = os.path.dirname(d)
        if p == d:
            break
        d = p
    raise SystemExit(f"cannot locate '{marker}' above {start}")


ROOT = _find_up(os.path.join("docs", "reachability_v4.py"))
DOCS = os.path.join(ROOT, "docs")
MODEL = os.path.join(DOCS, "reachability_v4.py")
CONTRACT = os.path.join(ROOT, "contracts", "SwapStateMachineV2.sol")


def _find_suite():
    """deadlock_suite_v4.json: beside us, or in a sibling folder."""
    here = os.path.join(HERE, "deadlock_suite_v4.json")
    if os.path.exists(here):
        return HERE
    parent = os.path.dirname(HERE)
    for d in sorted(os.listdir(parent)):
        cand = os.path.join(parent, d, "deadlock_suite_v4.json")
        if os.path.exists(cand):
            return os.path.join(parent, d)
    raise SystemExit("cannot locate deadlock_suite_v4.json (the 30 measured conditions)")


DEADLOCK = _find_suite()
SUITE = os.path.join(DEADLOCK, "deadlock_suite_v4.json")

if __name__ == "__main__":
    for k in ("HERE", "ROOT", "DOCS", "MODEL", "CONTRACT", "DEADLOCK", "SUITE"):
        print(f"{k:9s} {globals()[k]}")
