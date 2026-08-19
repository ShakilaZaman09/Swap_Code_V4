# Atomicity — figure A artifact

`figA_atomicity_safety.{pdf,png}` is rendered by `plot_paper.py` from the two JSON files in
this directory, both produced against a live testbed: a Hardhat EVM node and a **real
Bitcoin Core regtest node**. There is no simulated Bitcoin anywhere in the pipeline. Every
Bitcoin fact is a P2WSH HTLC funded by the wallet, spent with a signature Bitcoin Core
accepts, confirmed in a real block, and proven to the on-chain relay with a Merkle path
read out of that block. `src/btc/simnode.ts` and `test/btcFixtures.ts` are imported
nowhere in this pipeline.

## Reproducing

```bash
# coupled scenario runs   -> atomicity_data.json   (5 scenarios x 4 reps = 20 runs)
REPS=4 npx hardhat run scripts/atomicityRun.ts --network localhost

# adversarial campaign    -> atomicity_stress.json
FUZZ=600 REPEATS=5 npx hardhat run scripts/atomicityStress.ts --network localhost

# figure
python3 Final_Result_For_Paper/Atomicity/plot_paper.py
```

Testbed: Hardhat at `http://127.0.0.1:8546`; bitcoind regtest at `127.0.0.1:18453`
(wallet `swapwallet3`). Contract parameters: `BTCMirror(minConf = 3)`,
`SwapStateMachineV2(mirror, minMargin = 3600, reorgWindow = 3600)`, CLTV offset 4 blocks.
The fuzz tier is seeded (`SEED=0xA70319`), so a rerun at the same `FUZZ` reproduces the
same interleavings.

**Run configuration — assumption (A6):** both harnesses enforce (A6) in every execution —
`mirrorBtcLock` is carried on Ethereum before `T_E` for every escrow-backed Bitcoin HTLC
the campaign funds — and `summary.a6Audit` records the per-HTLC audit of that enforcement.

## Scale actually executed

Recorded in the two JSON files, from the run of 2026-08-08:

| tier | executed | result |
|---|---:|---|
| coupled scenario runs | 20 | 20 fair terminals, 0 violations |
| randomised fuzz executions | 600 | 0 violations, 0 grab-both |
| directed battery probes | 34 | 34 held |
| targeted repeats (5 per attack class) | 65 | 65 rejected on-chain |
| property probes | 48 | 48 held |
| **adversarial transactions** | **1,596** | **1,596 mined with receipt status 0** |

Swap executions in panel (a): 600 fuzz + 20 coupled = **620**.

Real Bitcoin work, adversarial campaign: 617 P2WSH HTLCs funded, 324 redeem-leaf spends,
242 CLTV-refund spends, 5,003 blocks mined, 4,761 headers relayed, 1,224 Merkle proofs,
1 real reorganisation (`invalidateblock` + a competing branch), regtest heights
71,740 -> 76,739, 296.75 s wall clock. The coupled campaign adds 12 HTLCs, 8 redeem
spends, 4 CLTV-refund spends, 108 blocks, 118 headers, 24 Merkle proofs, heights
65,413 -> 65,553.

(A6) audit over the adversarial campaign: 617 HTLCs funded, 7 of them deliberately
non-conforming (the content-mismatch probes), 610 in scope, **610 mirrored before `T_E`,
0 misses**.

## What the panels show

- **(a) Swap outcomes.** Realized joint terminals over all 620 coupled runs (the scenario
  runs plus every fuzz execution): `E4/B2` 275, `E5/B3` 239, `E5/B0` 61, `ES/BS` 45. Both
  grab-both cells are drawn and both are 0 — `E5/B2` (initiator refunded **and** redeem
  proven) and `E4/B3` (responder paid **and** CLTV refund proven). No run ended in the
  `b == B1` rest state, so no waiting bar is drawn.
- **(b) Attack attempts rejected, by class.** Adversarial transactions fired at the live
  contract and observed to be **mined with receipt status 0**. Rejection is read off a
  block, never predicted by `eth_estimateGas`.
- **(c) Summary.** 620 executions, 13 attack classes, 1,596 adversarial transactions,
  100% rejected on-chain, 0 atomicity violations, 0 grab-both outcomes.

## Per-class coverage

Every one of the 15 classes the previous version's harness exercised is driven here;
`summary.v2ClassesNotDriven` is empty. Attack classes (each transaction must be
**rejected**) are the bars of panel (b):

| class | group | attempts | rejected on-chain | inapplicable |
|---|---|---:|---:|---:|
| `ordering` | value/ordering | 480 | 480 | 46 |
| `griefing` | access/timing | 297 | 297 | 0 |
| `forged-reorg` | forgery | 255 | 255 | 77 |
| `dispute-abuse` | access/timing | 176 | 176 | 147 |
| `replay` | fund-safety | 83 | 83 | 80 |
| `mistiming` | access/timing | 63 | 63 | 101 |
| `access-control` | access/timing | 47 | 47 | 133 |
| `grab-both` | fund-safety | 42 | 42 | 137 |
| `forged-spv` | forgery | 40 | 40 | 124 |
| `content-mismatch` | forgery | 38 | 38 | 139 |
| `value-tamper` | value/ordering | 36 | 36 | 121 |
| `double-pay` | fund-safety | 32 | 32 | 147 |
| `forged-secret` | forgery | 7 | 7 | 153 |

`forged-reorg` is a V4 surface (`flagBtcReorg` / `resolveBtcReorg`) that did not exist
before, since `BR` was declared but unwritable. It includes a probe fired after a **real**
Bitcoin reorganisation.

### Three V2 classes are not bars in panel (b), and why

V4 neutralizes these **by construction rather than by refusal**: the transaction must
SUCCEED and land on the correct terminal with the correct payee. Drawing them as
"adversarial transactions rejected" would count a transaction that must succeed as one
that was blocked, so they are measured just as hard and reported in
`summary.properties` / `summary.coverage` instead:

| class | probes | held |
|---|---:|---:|
| `front-run-safe` | 18 | 18 |
| `setup-reject` | 12 | 12 |
| `reentrancy` | 6 | 6 |
| `payee-rejection` (V4) | 6 | 6 |
| `hold-suppression` (V4) | 6 | 6 |

`reentrancy` is the one that moved: the previous harness counted the reentrant call as a
rejected transaction. In V4 the malicious payee's re-entry is absorbed and the outer
`finalizeRedeem` **succeeds**, paying exactly once (`payments() <= 1` is asserted), so it
is a property, not a refusal. No class was found inexpressible against V4.

## Accounting rules the numbers obey

- A probe that is **inapplicable** in the state actually reached is recorded as
  inapplicable, never as blocked. Per-class attempts / blocked / inapplicable are in
  `summary.coverage`.
- **Grab-both is decided from Bitcoin ground truth** — whether the HTLC output was really
  spent, read back with `gettxout` — not from the mirrored state, and it is checked in
  both directions.
- `summary.fuzz.invariantViolations` counts only `INV*` findings. Liveness stalls,
  awaiting-evidence states and harness faults are counted separately and are not folded
  into the atomicity-violation tile.
