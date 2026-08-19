#!/usr/bin/env python3
"""
Independent re-derivation of every headline number in adversarial_load.json (Q4b).

Reads ONLY the raw per-repetition, per-arm records (`experiments[*].reps[*].results[share]`)
and recomputes, from scratch:

  * honest throughput per share, with a 95 % t CI, and the ratio to the 0 % arm
  * honest gas/swap per share and the PAIRED difference from the 0 % arm
  * the exact per-swap gas difference from the 0 % arm (must be 0 everywhere)
  * gas burned by rejected traffic
  * the amplification ratio  (window gas at share s - window gas at 0) / attacker gas
  * the attacker's gas per percentage point of honest throughput lost
  * the DERIVED mainnet capacity, 30 M gas block / 12 s slot
  * the safety oracle: honest failures, wrong settlements, adversarial acceptances

and then compares each one against the summary block the TypeScript harness wrote.
Any disagreement is a bug in one of the two and is printed loudly. Nothing is taken on
trust from the summary.

Run: python3 verify_adversarial.py [path/to/adversarial_load.json]
"""
import json, os, sys, math
from statistics import mean, stdev

PATH = sys.argv[1] if len(sys.argv) > 1 else \
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "adversarial_load.json")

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

def t_cdf(t, df):
    p = 0.5 * betai(df / 2, 0.5, df / (df + t * t))
    return 1 - p if t > 0 else p

def t_inv(q, df):
    lo, hi = -300.0, 300.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if t_cdf(mid, df) < q: lo = mid
        else: hi = mid
    return (lo + hi) / 2

def ci95(a):
    n = len(a)
    if n < 2: return (None, None)
    m, s = mean(a), stdev(a)
    hw = t_inv(0.975, n - 1) * s / math.sqrt(n)
    return (m - hw, m + hw)

FAIL = []
def check(name, got, want, tol=1e-3, rel=False):
    if got is None or want is None:
        FAIL.append(f"{name}: missing (got={got} want={want})"); return
    d = abs(got - want)
    ok = d <= (tol * max(1.0, abs(want)) if rel else tol)
    if not ok: FAIL.append(f"{name}: recomputed {got!r} != reported {want!r} (|d|={d})")

d = json.load(open(PATH))
print(f"file      : {PATH}")
print(f"experiment: {d.get('experiment')}")
print(f"script    : {d.get('script')}\n")

for exp in d["experiments"]:
    label = exp["label"]
    cfg = exp["config"]
    K = cfg["K"]
    shares = cfg["SHARES"]
    reps = exp["reps"]
    per = exp["perShare"]
    derived = exp["derivedMainnetCapacity"]
    BGL = cfg["blockGasLimit"]
    SLOT = cfg["ethSlotSeconds"]
    base = str(0) if str(0) in per else str(0.0)

    print("=" * 100)
    print(f"EXPERIMENT {label}: K={K}, shares={shares}, reps={len(reps)}, "
          f"block gas limit={BGL:,}, slot={SLOT}s")
    print("=" * 100)

    col = lambda s, f: [f(r["results"][str(s)]) for r in reps]

    b_tp  = col(0, lambda r: r["honestThroughputSwapsPerSec"])
    b_gas = col(0, lambda r: r["honestGasPerSwap"])
    b_win = col(0, lambda r: r["totalWindowGas"])
    b_blk = col(0, lambda r: r["honestSwapsPerBlock"])

    print(f"{'share':>6} {'atk txs':>8} {'honest swaps/s':>16} {'95% CI':>22} {'vs 0%':>8} "
          f"{'gas/swap':>11} {'atk gas':>11} {'ampl':>6} {'gas/1%':>10}")
    for s in shares:
        R = per[str(s)]
        tp  = col(s, lambda r: r["honestThroughputSwapsPerSec"])
        g   = col(s, lambda r: r["honestGasPerSwap"])
        ag  = col(s, lambda r: r["attackGasTotal"])
        win = col(s, lambda r: r["totalWindowGas"])
        blk = col(s, lambda r: r["honestSwapsPerBlock"])
        lo, hi = ci95(tp)

        # ---- against the harness's own summary ------------------------------------
        check(f"[{label}] {s} throughput mean", mean(tp), R["honestThroughputSwapsPerSec"]["mean"], 1e-3)
        check(f"[{label}] {s} gas/swap mean",  mean(g),  R["honestGasPerSwap"]["mean"], 1e-3)
        check(f"[{label}] {s} attacker gas",   mean(ag), R["attackerGasBurned"]["mean"], 1.0)
        if lo is not None:
            check(f"[{label}] {s} throughput ci-lo", lo, R["honestThroughputSwapsPerSec"]["ci95"][0], 1e-2)
            check(f"[{label}] {s} throughput ci-hi", hi, R["honestThroughputSwapsPerSec"]["ci95"][1], 1e-2)

        vs = 100.0 * mean(tp) / mean(b_tp)
        drop = 100.0 * (1 - mean(tp) / mean(b_tp))
        check(f"[{label}] {s} vs-baseline pct", vs, R["honestThroughputVsBaselinePct"], 1e-2)
        if s != 0:
            check(f"[{label}] {s} throughput drop pct", drop, R["honestThroughputDropPct"], 1e-2)

        # paired gas delta, and the EXACT per-swap delta
        dg = [g[i] - b_gas[i] for i in range(len(g))]
        if s != 0:
            check(f"[{label}] {s} paired gas delta", mean(dg), R["deltaHonestGasPerSwap"]["meanDelta"], 1e-6)
        mx = 0
        for r in reps:
            a = r["results"][str(s)]["perSwapGas"]; bb = r["results"][base]["perSwapGas"]
            mx = max(mx, max(abs(a[i] - bb[i]) for i in range(len(a))))
        check(f"[{label}] {s} max |per-swap gas delta|", mx, R["maxAbsPerSwapGasDeltaVsBaseline"], 0)

        ampl = None
        if s != 0 and mean(ag) > 0:
            ampl = (mean(win) - mean(b_win)) / mean(ag)
            check(f"[{label}] {s} amplification", ampl, R["amplification"]["ratio"], 1e-3)
        gpp = None
        if s != 0 and drop > 0:
            gpp = mean(ag) / drop
            check(f"[{label}] {s} gas per 1% drop", gpp, R["attackerCost"]["gasPerPctThroughputDrop"], 1.0)

        # PAIRED drop, recomputed per repetition (the primary estimator)
        if s != 0:
            dp = [100.0 * (1 - tp[i] / b_tp[i]) for i in range(len(tp))]
            check(f"[{label}] {s} paired drop mean", mean(dp),
                  R["honestThroughputDropPctPaired"]["mean"], 1e-3)
            lo2, hi2 = ci95(dp)
            if lo2 is not None:
                check(f"[{label}] {s} paired drop ci-lo", lo2, R["honestThroughputDropPctPaired"]["ci95"][0], 1e-2)
                check(f"[{label}] {s} paired drop ci-hi", hi2, R["honestThroughputDropPctPaired"]["ci95"][1], 1e-2)
            if mean(dp) > 0:
                check(f"[{label}] {s} gas per 1% drop (paired)", mean(ag) / mean(dp),
                      R["attackerCost"]["gasPerPctThroughputDropPaired"], 1.0)
            gpp = mean(ag) / mean(dp) if mean(dp) > 0 else gpp

        # DERIVED mainnet capacity, recomputed from the measured gas alone
        hshare = mean(col(s, lambda r: r["honestGasShare"]))
        spb = BGL * hshare / mean(g)
        check(f"[{label}] {s} DERIVED swaps/block", spb, derived[str(s)]["honestSwapsPerBlock"], 1e-2)
        check(f"[{label}] {s} DERIVED swaps/s", spb / SLOT, derived[str(s)]["honestSwapsPerSec"], 1e-3)

        print(f"{s*100:5.0f}% {mean(col(s, lambda r: r['attackTxs'])):8.0f} "
              f"{mean(tp):16.2f} {('[%.1f, %.1f]' % (lo, hi)) if lo is not None else '-':>22} "
              f"{vs:7.2f}% {mean(g):11.1f} {mean(ag):11.0f} "
              f"{(('%.4f' % ampl) if ampl is not None else '-'):>6} "
              f"{(('%.0f' % gpp) if gpp is not None else '-'):>10}")

    # ---- DERIVED table -------------------------------------------------------------
    print(f"\nDERIVED mainnet capacity ({BGL:,} gas block, {SLOT}s slot) "
          f"[computed from MEASURED gas/swap and MEASURED honest gas share]")
    b_spb = BGL * mean(col(0, lambda r: r["honestGasShare"])) / mean(b_gas)
    for s in shares:
        hshare = mean(col(s, lambda r: r["honestGasShare"]))
        spb = BGL * hshare / mean(col(s, lambda r: r["honestGasPerSwap"]))
        print(f"  {s*100:5.0f}%  honest gas share {hshare*100:6.2f}%  "
              f"{spb:8.3f} swaps/block  {spb/SLOT:7.4f} swaps/s  drop {100*(1-spb/b_spb):6.2f}%")

    # ---- measured block occupancy: is block space actually scarce here? -------------
    print("\nMEASURED block occupancy inside the timed window")
    for s in shares:
        occ = col(s, lambda r: r["maxBlockOccupancyPct"])
        nb = col(s, lambda r: r["blocksInWindow"])
        full = sum(col(s, lambda r: r["blocksAtGasLimit"]))
        print(f"  {s*100:5.0f}%  blocks {mean(nb):5.2f}  max occupancy {mean(occ):6.2f}%  "
              f"blocks >95% full: {full}  honest swaps/block {mean(col(s, lambda r: r['honestSwapsPerBlock'])):7.3f}")

    # ---- safety oracle, recounted from the raw records ------------------------------
    hf = sum(col(s, lambda r: r["honestFailed"]) [i] for s in shares for i in range(len(reps)))
    ws = sum(col(s, lambda r: r["wrongSettlement"])[i] for s in shares for i in range(len(reps)))
    aa = sum(col(s, lambda r: r["attackAccepted"]) [i] for s in shares for i in range(len(reps)))
    ar = sum(col(s, lambda r: r["attackReverted"]) [i] for s in shares for i in range(len(reps)))
    oog = sum(col(s, lambda r: r["attackOutOfGas"])[i] for s in shares for i in range(len(reps)))
    done = sum(col(s, lambda r: r["honestCompleted"])[i] for s in shares for i in range(len(reps)))
    audit_ok = all(r["results"][str(s)]["ethAudit"]["allExact"] for r in reps for s in shares)
    parked_ok = all(r["results"][str(s)]["parkedCohortUnchanged"] for r in reps for s in shares)
    check(f"[{label}] honest failed total", hf, exp["safety"]["honestFailedTotal"], 0)
    check(f"[{label}] wrong settlement total", ws, exp["safety"]["wrongSettlementTotal"], 0)
    check(f"[{label}] adversarial accepted total", aa, exp["safety"]["adversarialAcceptedTotal"], 0)
    check(f"[{label}] adversarial rejected total", ar, exp["safety"]["adversarialRejectedTotal"], 0)

    print(f"\nSAFETY (recounted from raw records)")
    print(f"  honest swaps completed        : {done} / {K * len(shares) * len(reps)}")
    print(f"  honest swaps FAILED           : {hf}")
    print(f"  honest swaps settled to WRONG : {ws}")
    print(f"  adversarial txs rejected      : {ar}")
    print(f"  adversarial txs ACCEPTED      : {aa}")
    print(f"  adversarial txs out of gas    : {oog}  (0 => the pinned limits never bound)")
    print(f"  wei-exact settlement audit    : {audit_ok}")
    print(f"  parked adversary cohort frozen: {parked_ok}")

    # ---- WHICH LEG BINDS, under attack ------------------------------------------------
    # DERIVED, and from TWO real-run artifacts:
    #   Ethereum leg  <- this file's MEASURED gas/swap and MEASURED honest gas share
    #   Bitcoin  leg  <- saturation.json's MEASURED per-swap weight, read back from real
    #                    regtest blocks (fund tx + redeem tx median weight)
    # The adversarial stream is Ethereum-only: an attacker cannot make an honest Bitcoin
    # transaction fail, and a malformed HTLC is simply an unspendable output that costs him
    # his own fees. So the Bitcoin ceiling is INVARIANT under this attack and the Ethereum
    # one is not -- which is the whole point of the comparison.
    try:
        sat = json.load(open(PATH.rsplit("/", 1)[0] + "/saturation.json"))
        leg = sat["analysis"]["bitcoinLeg"]
        wu = leg["perSwapWeightUnits"]
        btc_limit = sat["config"]["btcBlockWeightLimit"]
        btc_sec = sat["config"]["btcBlockSeconds"]
        btc_sps = (btc_limit / wu) / btc_sec
        print(f"\nWHICH LEG BINDS  [DERIVED from two measured artifacts]")
        print(f"  Bitcoin  : {wu} WU/swap measured (fund {leg['fundTxMedianWeight']} + "
              f"redeem {leg['redeemTxMedianWeight']}), {btc_limit:,} WU block, {btc_sec}s "
              f"-> {btc_limit/wu:.1f} swaps/block = {btc_sps:.3f} swaps/s   [source: saturation.json]")
        print(f"           this ceiling is UNCHANGED by the attack (no adversarial Bitcoin traffic)")
        for s in shares:
            hshare = mean(col(s, lambda r: r["honestGasShare"]))
            eth_sps = (BGL * hshare / mean(col(s, lambda r: r["honestGasPerSwap"]))) / SLOT
            binds = "ETHEREUM" if eth_sps < btc_sps else "BITCOIN"
            print(f"  {s*100:5.0f}%  Ethereum {eth_sps:7.4f} swaps/s  vs Bitcoin {btc_sps:7.4f}  "
                  f"-> binding leg: {binds}  (end-to-end ceiling {min(eth_sps, btc_sps):.4f} swaps/s)")
    except (FileNotFoundError, KeyError) as e:
        print(f"\nWHICH LEG BINDS: not computed ({type(e).__name__}: {e}); "
              f"saturation.json's measured bitcoinLeg block is required")

    # ---- attack catalogue coverage ---------------------------------------------------
    cat = exp["attackCatalogue"]
    print(f"\nATTACK CATALOGUE ({cat['classes']} classes from scripts/atomicityStress.ts)")
    for cls, c in cat["byClass"].items():
        print(f"  {cls:<17} n={c['txs']:>6}  rejected={c['rejected']:>6}  accepted={c['accepted']:>3}  "
              f"mean gas={c['meanGasPerTx']:>7}  guards={' / '.join(c['reasons'].keys())}")
    if cat["classesNotDriven"]:
        FAIL.append(f"[{label}] classes not driven: {cat['classesNotDriven']}")
    print()

print("=" * 100)
if FAIL:
    print(f"*** {len(FAIL)} DISAGREEMENT(S) between the raw records and the summary block:")
    for f in FAIL: print("   " + f)
    sys.exit(1)
print("OK — every headline number re-derives from the raw per-repetition records.")
