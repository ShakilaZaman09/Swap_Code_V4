#!/usr/bin/env python3
"""
Bitcoin-side WORK per level, measured on a wallet reset to a comparable state each time.

WHY THIS EXISTS. The ten-run sweep records `btcPrepMs`, but that number is not usable as
a protocol measurement: across the ten runs at N=500 it grew 24.8s -> 87.5s for identical
work. Nothing about the protocol changed; the wallet's UTXO set fragmented, because every
HTLC funding spends one output and returns a smaller change output, so bitcoind's coin
selection had progressively more, smaller candidates to sift. Publishing that curve would
be publishing the harness's wallet state.

WHAT THIS MEASURES. Before each level the wallet is emptied back to the funding wallet and
re-funded with N+80 fresh 1-BTC outputs, so every level starts from the same shape. The
level then runs once and its `btcPrepMs` is recorded. That figure covers the real Bitcoin
work: building and signing N P2WSH HTLC fundings, broadcasting them, spending N redeem
leaves (Core validates OP_SHA256 against the preimage), confirming both in real blocks,
extending the chain to bury them under minConf, and building 2N Merkle proofs.

WHAT IT IS NOT. It is not confirmation latency. Regtest mines on demand, so a regtest
block interval is zero by construction and no amount of measurement here can produce one.
Confirmation latency is a network parameter, not an observable of this testbed; it enters
the projection separately as k_B*tau_B.

Out: btc_work_v4.json
"""
import json, os, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
LEVELS = [int(x) for x in (sys.argv[1] if len(sys.argv) > 1 else "100,200,300,400,500").split(",")]

CLI = ["bitcoin-cli", "-regtest", "-rpcuser=swapuser", "-rpcpassword=swappass",
       "-rpcport=18457"]
FUND, BENCH = "swapwallet", "swapwallet3"


def cli(*a, wallet=None):
    cmd = CLI + ([f"-rpcwallet={wallet}"] if wallet else []) + [str(x) for x in a]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        sys.exit(f"bitcoin-cli {a[0]} failed: {r.stderr.strip()[:300]}")
    return r.stdout.strip()


WALLET_DIR = os.path.expanduser(
    "~/Library/Application Support/Bitcoin/regtest/wallets/" + BENCH)


def reset_wallet(n):
    """Recreate the bench wallet, then fund it with n+80 fresh single-BTC outputs.

    Sweeping the old wallet instead (`sendall`) fails once it has accumulated thousands
    of fragmented outputs -- bitcoind rejects the sweep with "Transaction too large",
    which is the same fragmentation this reset exists to remove. Deleting and recreating
    is O(1) in the mess and leaves every level starting from an identical wallet."""
    addr_fund = cli("getnewaddress", wallet=FUND)
    if BENCH in json.loads(cli("listwallets")):
        cli("unloadwallet", BENCH)
    if os.path.isdir(WALLET_DIR):
        shutil.rmtree(WALLET_DIR)
    cli("createwallet", BENCH)
    addrs = {cli("getnewaddress", wallet=BENCH): 1.0 for _ in range(n + 80)}
    cli("-named", "sendmany", "amounts=" + json.dumps(addrs), wallet=FUND)
    cli("generatetoaddress", 3, addr_fund)
    return len(json.loads(cli("listunspent", wallet=BENCH)))


rows = []
for n in LEVELS:
    utxos = reset_wallet(n)
    out = f"/tmp/btcwork_{n}.json"
    env = dict(os.environ, COUNTS=str(n), RUNS="1", OUTJSON=out)
    t0 = time.time()
    r = subprocess.run(["npx", "hardhat", "run", "scripts/benchmarkConcurrent.ts"],
                       cwd=ROOT, env=env, capture_output=True, text=True)
    if r.returncode:
        sys.exit(f"level {n} failed:\n{r.stdout[-1500:]}\n{r.stderr[-800:]}")
    pt = json.load(open(out))["runs"][0][0]
    rows.append({
        "swaps": n,
        "utxosBefore": utxos,
        "btcWorkMs": pt["btcPrepMs"],
        "btcWorkPerSwapMs": round(pt["btcPrepMs"] / n, 3),
        "evmExecMs": pt["execMs"],
        "lockHeight": pt["lockHeight"],
        "redeemHeight": pt["redeemHeight"],
        "wallMs": round((time.time() - t0) * 1000),
    })
    print(f"  N={n:4d}  utxos={utxos:4d}  btcWork={pt['btcPrepMs']:6d} ms "
          f"({rows[-1]['btcWorkPerSwapMs']:6.2f} ms/swap)  evm={pt['execMs']:5d} ms", flush=True)

json.dump({
    "version": "V4",
    "what": "Bitcoin-side work per level, wallet reset to a comparable UTXO shape before "
            "each level so the number is protocol cost and not coin-selection cost",
    "notLatency": "Regtest mines on demand; there is no block interval to measure. "
                  "Confirmation latency is a network parameter and enters the projection "
                  "separately as k_B*tau_B.",
    "btc": {"real": True, "regtest": True, "wallet": BENCH, "minConf": 3},
    "levels": LEVELS, "rows": rows,
}, open(os.path.join(HERE, "btc_work_v4.json"), "w"), indent=1)
print("wrote btc_work_v4.json")
