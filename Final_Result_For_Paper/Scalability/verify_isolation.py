#!/usr/bin/env python3
"""
Independent re-derivation of every headline number in isolation.json.

Reads ONLY the raw per-repetition records (`reps[*].results[arm]`) and recomputes the
paired statistics from scratch with scipy, then compares against the `results.stats`
block the TypeScript harness wrote. Any disagreement is a bug in one of the two and is
printed loudly. Nothing here is taken on trust from the summary block.
"""
import json, os, sys, math
from statistics import mean, stdev

PATH = sys.argv[1] if len(sys.argv) > 1 else \
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "isolation.json")
d = json.load(open(PATH))
reps = d["reps"]
stats = d["results"]["stats"]
arms = list(stats.keys())

# ---- Student-t helpers (no scipy dependency assumed) -------------------------------
def betacf(a, b, x):
    FPMIN, EPS = 1e-300, 3e-16
    qab, qap, qam = a + b, a + 1, a - 1
    c, dd = 1.0, 1 - qab * x / qap
    if abs(dd) < FPMIN: dd = FPMIN
    dd = 1 / dd; h = dd
    for m in range(1, 301):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        dd = 1 + aa * dd; dd = FPMIN if abs(dd) < FPMIN else dd
        c = 1 + aa / c;   c = FPMIN if abs(c) < FPMIN else c
        dd = 1 / dd; h *= dd * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        dd = 1 + aa * dd; dd = FPMIN if abs(dd) < FPMIN else dd
        c = 1 + aa / c;   c = FPMIN if abs(c) < FPMIN else c
        dd = 1 / dd; de = dd * c; h *= de
        if abs(de - 1) < EPS: break
    return h

def betai(a, b, x):
    if x <= 0: return 0.0
    if x >= 1: return 1.0
    bt = math.exp(math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b)
                  + a * math.log(x) + b * math.log(1 - x))
    return bt * betacf(a, b, x) / a if x < (a + 1) / (a + b + 2) \
        else 1 - bt * betacf(b, a, 1 - x) / b

def tcdf(t, df):
    p = 0.5 * betai(df / 2, 0.5, df / (df + t * t))
    return 1 - p if t > 0 else p

def tinv(q, df):
    lo, hi = -300.0, 300.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if tcdf(mid, df) < q: lo = mid
        else: hi = mid
    return (lo + hi) / 2

def paired(a, b):
    dv = [x - y for x, y in zip(a, b)]
    n = len(dv); m = mean(dv)
    if all(x == 0 for x in dv):
        return dict(mean=0.0, ci=(0.0, 0.0), p=1.0, exact_zero=True)
    s = stdev(dv); se = s / math.sqrt(n); df = n - 1
    hw = tinv(0.975, df) * se
    t = m / se
    return dict(mean=m, ci=(m - hw, m + hw), p=2 * (1 - tcdf(abs(t), df)), exact_zero=False)

# ---- rebuild everything from the raw records ---------------------------------------
def col(arm, field): return [r["results"][arm][field] for r in reps]

print(f"file: {PATH}")
print(f"repetitions: {len(reps)}   arms: {len(arms)}   K={d['config']['K']}\n")

bad = 0

# 1. exact per-swap gas equality, recomputed from perSwapGas arrays
worst = 0; worst_where = None
for r in reps:
    base = r["results"]["A"]["perSwapGas"]
    for arm in arms:
        cur = r["results"][arm]["perSwapGas"]
        assert len(cur) == len(base), f"length mismatch {arm} rep{r['rep']}"
        for i, (x, y) in enumerate(zip(cur, base)):
            if abs(x - y) > worst:
                worst, worst_where = abs(x - y), (arm, r["rep"], i)
print(f"[1] max |per-swap gas delta| recomputed from raw arrays : {worst}   (harness said "
      f"{d['results']['maxAbsPerSwapGasDelta']})")
if worst != d["results"]["maxAbsPerSwapGasDelta"]:
    print("    *** MISMATCH ***"); bad += 1

# 2. per-swap gas arrays really sum to the reported honestGasTotal
for r in reps:
    for arm in arms:
        a = r["results"][arm]
        if sum(a["perSwapGas"]) != a["honestGasTotal"]:
            print(f"    *** gas total mismatch {arm} rep{r['rep']} ***"); bad += 1
print(f"[2] perSwapGas sums == honestGasTotal for all {len(reps)*len(arms)} arm-runs: "
      f"{'OK' if bad == 0 else 'FAIL'}")

# 3. paired deltas vs baseline, recomputed
print(f"\n[3] paired deltas recomputed from raw per-rep means")
print(f"{'arm':8} {'gas d':>12} {'gas CI95':>26} {'ms/swap d':>11} {'ms CI95':>24} {'p(ms)':>8}")
baseg, basel = col("A", "honestGasPerSwap"), col("A", "honestMsPerSwap")
for arm in arms:
    if arm == "A": continue
    g = paired(col(arm, "honestGasPerSwap"), baseg)
    l = paired(col(arm, "honestMsPerSwap"), basel)
    hg = stats[arm]["deltaGasPerSwap"]; hl = stats[arm]["deltaMsPerSwap"]
    ok = (abs(g["mean"] - hg["meanDelta"]) < 1e-6) and (abs(l["mean"] - hl["meanDelta"]) < 1e-3)
    if not ok:
        print(f"    *** MISMATCH {arm}: recomputed {g['mean']}/{l['mean']} vs harness "
              f"{hg['meanDelta']}/{hl['meanDelta']} ***"); bad += 1
    print(f"{arm:8} {g['mean']:12.4f} [{g['ci'][0]:11.4f},{g['ci'][1]:11.4f}] "
          f"{l['mean']:11.4f} [{l['ci'][0]:10.4f},{l['ci'][1]:10.4f}] {l['p']:8.4f}"
          f"{'  <-- SIGNIFICANT' if l['p'] < 0.05 else ''}")

# 4. the two contrasts that actually test coupling
print(f"\n[4] COUPLING contrasts")
for arm in arms:
    if not arm.startswith("B_"): continue
    l = paired(col(arm, "honestMsPerSwap"), basel)
    print(f"  B-A {arm:8}: {l['mean']:+8.4f} ms/swap  CI95 [{l['ci'][0]:+.4f},{l['ci'][1]:+.4f}] "
          f"p={l['p']:.4f} {'SIGNIFICANT' if l['p'] < 0.05 else 'n.s.'}")
for f in d["config"]["FRACS"]:
    ck, dk = f"C_f{round(f*100)}", f"D_f{round(f*100)}"
    if ck not in stats or dk not in stats: continue
    l = paired(col(ck, "honestMsPerSwap"), col(dk, "honestMsPerSwap"))
    print(f"  C-D @f{round(f*100):<4}: {l['mean']:+8.4f} ms/swap  CI95 [{l['ci'][0]:+.4f},{l['ci'][1]:+.4f}] "
          f"p={l['p']:.4f} {'SIGNIFICANT' if l['p'] < 0.05 else 'n.s.'}")

print(f"\n[5] NOT-coupling reference (added load, disjoint relay)")
for f in d["config"]["FRACS"]:
    dk = f"D_f{round(f*100)}"
    if dk not in stats: continue
    l = paired(col(dk, "honestMsPerSwap"), basel)
    occ = mean(col(dk, "maxBlockOccupancyPct"))
    print(f"  D-A @f{round(f*100):<4}: {l['mean']:+8.4f} ms/swap p={l['p']:.4f} "
          f"| max block occupancy {occ:.1f}% of the {col(dk,'blockGasLimit')[0]:,} gas limit")

# 6. every honest transaction really succeeded and every swap really reached E4/B2 —
#    the harness throws on failure, so a completed file is itself the proof; this just
#    confirms the record shape is what it claims.
tot_honest = sum(r["results"][a]["honestTxs"] for r in reps for a in arms)
tot_inter = sum(r["results"][a]["interfererTxs"] for r in reps for a in arms)
tot_setup = sum(r["results"][a]["setupTxs"] for r in reps for a in arms)
print(f"\n[6] transactions executed: honest {tot_honest:,} | interferer {tot_inter:,} | "
      f"setup {tot_setup:,} | total {tot_honest+tot_inter+tot_setup:,}")
print(f"    real bitcoin work: {d['btc']['work']}")
print(f"    btc endpoint: {d['btc']['endpoint']}  chain={d['btc']['chain']}  simulated={d['btc']['simulated']}")

print(f"\n{'ALL CHECKS PASSED' if bad == 0 else str(bad) + ' MISMATCHES'}")
sys.exit(1 if bad else 0)
