# Scalability: per-state cost and latency

Artifacts behind `fig_cost_latency.{pdf,png}` — the per-state Ethereum gas, Bitcoin
transaction size and on-chain latency of the V4 cross-chain swap protocol
(`contracts/SwapStateMachineV2.sol`), plus an ablation that prices its dependability
layer.

Every number in this directory came from a real run against a live Hardhat node and a
live Bitcoin Core regtest node on **2026-08-07**. Nothing is estimated, modelled or
carried forward from an earlier version of the protocol. Where a number is a single run,
this file says so.

---

## 1. Files

| File | What it is |
|---|---|
| `fig_cost_latency.pdf` / `.png` | The three-panel figure. Rendered 2026-08-07 19:48Z from the three JSONs below. |
| `plot_cost_latency.py` | The renderer. Contains **no data literals** — every value is read from the JSONs. |
| `base_vs_full.json` | Ablation: `SwapStateMachineBaseV4` vs `SwapStateMachineV2`, per state. Source for panel (a). |
| `per_state_cost.json` | Full protocol per-state gas, `submitHeader` gas, and real Bitcoin vsizes. Source for panel (b). |
| `latency_states.json` | 50 real coupled swaps, per-state wall-clock. Source for panel (c). Holds all 50 raw records in `allRuns`. |
| `xcheck_path_totals.json` | Cross-check isolating why these totals differ from the totals quoted elsewhere in the paper (§6). |
| `vanilla_htlc.json` | Vanilla-HTLC cost floor, measured for the LIMITS discussion (§8). Not plotted. |

---

## 2. Testbed

| | |
|---|---|
| Machine | Apple M4 (Mac16,13), 10 cores, 16 GB RAM |
| OS | macOS 15.5 (24F74) |
| Node.js | v24.4.1 |
| Hardhat | 2.28.6 (`HardhatNetwork/2.28.6/@nomicfoundation/edr/0.3.8`), standalone node on `http://127.0.0.1:8546`, chainId 31337 |
| Bitcoin Core | 31.0.0 (`/Satoshi:31.0.0/`), regtest, RPC `127.0.0.1:18453`, wallet `swapwallet3` |
| solc | 0.8.24 |
| Optimizer | enabled, `runs: 200`, `viaIR: true` |
| EVM target | `cancun` (V4 uses EIP-1153 transient storage) |
| Protocol params | `minConf` (k) = 3, `minMargin` = 3600 s, `reorgWindow` = 3600 s |
| Escrow value | v_E = 1.0 ETH, v_B = 1,000,000 sats |

Deployed bytecode size, `SwapStateMachineV2`: 14,317 bytes (EIP-170 limit 24,576).

All three measurement scripts **self-deploy**. They do not read `deployments.json`, which
is stale: it was written 2026-07-30 and `eth_getCode` returns `0x` for all of its
addresses on the currently running node (verified). `scripts/deploy.ts` is also still
V2-era and would fail today.

---

## 3. How to reproduce

The testbed must already be running (a Hardhat node on 8546, a bitcoind regtest on 18453
with a funded `swapwallet3`). From `/Volumes/Software/Projects/Swap_Code_Version4`:

```bash
npx hardhat compile

# panel (a) — ablation, ~20 s
npx hardhat run scripts/measureBaseVsFull.ts --network localhost

# panel (b) + full-protocol per-state gas, ~10 s
npx hardhat run scripts/perStateCost.ts --network localhost

# panel (c) — 50 coupled swaps, ~4 min
npx hardhat run scripts/measureLatency.ts --network localhost

# context numbers (not plotted)
npx hardhat run scripts/xcheckPathTotals.ts --network localhost
npx hardhat run scripts/measureVanillaBaseline.ts --network localhost

# ablation correctness suite (in-process EVM, synthetic + real SPV fixtures)
npx hardhat test test/baseV4Ablation.test.ts

# figure
python3 Final_Result_For_Paper/Scalability/plot_cost_latency.py
```

Do **not** run `scripts/measureVanilla.ts` against `--network localhost`: it calls
`hardhat_reset`, which would wipe the shared node. `scripts/measureVanillaBaseline.ts`
is the non-destructive replacement used here.

Each measurement script refuses to write its JSON unless the swaps it measured actually
settled. `measureBaseVsFull.ts` asserts, **per contract variant**, that the happy path
reached (E4,B2) with the responder paid, the abort path reached (E5,B3) with the
initiator paid, and the b==B0 refund returned the escrow. All six gates passed on the run
recorded here.

---

## 4. Panel (a): the ablation

### 4.1 What is being differenced

`SwapStateMachineBaseV4` (`contracts/SwapStateMachineBaseV4.sol`, 428 lines) is a
purpose-built ablation of `SwapStateMachineV2` (745 lines). It keeps the happy path and
**all** of V4's atomicity machinery and drops the dependability layer.

It is *not* the older `contracts/SwapStateMachineBase.sol`. That file is a V2-era artifact
whose refund rule is timeout-carried (`t >= T_E && b != B2`); differencing against it
would have charged the dependability layer with the cost of V4's C9 protocol change as
well. `SwapStateMachineBaseV4` carries C9 verbatim, so the residual is the dependability
layer alone. Nothing in this pipeline references the old file.

**Kept in the base** (verified by reading both contracts side by side): the staggered
timelock invariant `T_B < T_E` and the `minMargin` separation at propose; SPV
verification against a canonical, k-buried header at every mirror; the lock content check
(`hash256(rawTx) == provenTxid`, P2WSH commitment to the supplied witnessScript, value
`== v_B`, hashlock read out of the script, CLTV height read out of the script); outpoint
binding on both spend mirrors; the CLTV checks on the refund mirror; the C8 guard that
keeps (E4,B3) unreachable; the preimage guard at the redeem mirror; strict per-transition
ordering; and checks-effects-interactions at both settlements.

`_verdict` — the C9 evidence rule — is character-for-character identical in the two
contracts:

```solidity
if (s.b == BState.B2_BTC_REDEEMED) return 1;                        // responder
if (s.b == BState.B3_BTC_REFUNDED) return 2;                        // initiator
if (s.b == BState.B0_PROPOSED && block.timestamp >= s.TE) return 2; // initiator
return 0;                                                           // B1: no exit
```

### 4.2 Everything the full contract does that the base does not

This is the complete per-call difference. Every entry is a dependability mechanism; none
is an atomicity guard.

| Call | Present in full, absent in base | Dropped item |
|---|---|---|
| `propose` | writes `proposalDeadline`; routes invalid terms to `ES_REJECTED` instead of reverting; `Transition` carries 2 extra fields (`cause`, `rollback`) | proposal deadline, R5 reject path, Cause taxonomy |
| `lockEth` | `funded` flag; `proposalDeadline` expiry check; `hashlockActive[H]` check + cold SSTORE; extra event fields | C7 hashlock registry, proposal deadline, Cause taxonomy |
| `mirrorBtcLock` | `_at()` hold predicate instead of state equality; `s.lockBlk = blockHashLE` (cold SSTORE); `_leave()`; extra event fields | ETH reorg hold, BTC reorg hold provenance, Cause taxonomy |
| `mirrorBtcRedeem` | `_at()`; `s.spendBlk` cold SSTORE; `_leave()`; extra event fields | same |
| `finalizeRedeem` | `nonReentrant` (EIP-1153); `_at()`; `_leave()`; `s.cause` write; `hashlockActive[H] = false`; 50k-stipend call with `owed` fallback; extra event fields | reentrancy guard, reorg hold, C7 registry, C6 deferred payout, Cause taxonomy |
| `mirrorBtcRefund` | `s.spendBlk` cold SSTORE; extra event fields | BTC reorg hold provenance, Cause taxonomy |
| `refund` | `nonReentrant`; `_at()` ×2; `b == BR_REORG_HOLD` check; `_leave()`; `s.cause` write; `hashlockActive[H] = false`; stipend + `owed` fallback; extra event fields | reentrancy guard, both reorg holds, C7 registry, C6 deferred payout, Cause taxonomy |

Also dropped, on paths not measured here: the Ethereum reorg hold (`ER_REORG_HOLD`,
`flagReorg`, `reorgResume`, `reorgEscape`), the Bitcoin reorg hold (`BR_REORG_HOLD`,
`flagBtcReorg`, `resolveBtcReorg`), the dispute states (`ED_DISPUTED`, `openDispute`,
`resolveDispute`), `cancelAtE0`, and `withdraw()`.

Two structural facts that matter for reading the numbers:

* **`propose` writes the same five cold storage slots in both contracts.** Full's
  `proposalDeadline` shares slot 2 with `T_B`, so it costs no extra SSTORE. The +959 gas
  is therefore a genuine result, not a packing artifact: V4's base deliberately keeps all
  of propose's admissibility checks, so only the reject-path branches and the wider event
  remain.
* **The base struct is 6 slots, the full struct 8.** The two extra are `lockBlk` and
  `spendBlk`, which exist only so a mirrored fact's block can later be re-tested for
  canonicity — i.e. they *are* the Bitcoin reorg hold. Their cold SSTOREs (~22.1k each)
  are the dominant term in the three mirror deltas, which is why those three deltas are
  all ~23k and nearly equal.

### 4.3 Verification performed

* `test/baseV4Ablation.test.ts` — **14 passing**, re-run during this audit. Seven
  scenarios are run twice, once against each contract, and both land in the same joint
  state with the same party paid: happy path to (E4,B2); abort via a real SPV-proven CLTV
  refund to (E5,B3); abort with no HTLC ever mirrored to (E5,B0); C9 refusal at b==B1 even
  past `T_E`; no grab-both; **no double payout against a reentrant payee despite the
  dropped transient guard**; and the individual atomicity guards still firing (bad
  preimage, unbound spend, wrong value, `T_B >= T_E`).
* Contract source mtimes confirm `SwapStateMachineV2.sol` (Aug 3), `BTCMirror.sol` (Aug 2)
  and both libraries (Aug 2) were untouched by this work. The protocol under measurement
  did not change while being measured.

### 4.4 Results — `base_vs_full.json`, run 2026-08-07 19:44:25Z

Both variants passed all three settlement gates before any number was written.

| State | Base (atomicity only) | Full (V4) | Δ dependability | Δ % |
|---|---:|---:|---:|---:|
| `propose` | 137,280 | 138,239 | +959 | +0.7% |
| `lockEth` | 31,261 | 58,618 | +27,357 | +87.5% |
| `mirrorBtcLock` | 87,096 | 110,521 | +23,425 | +26.9% |
| `mirrorBtcRedeem` | 57,893 | 81,100 | +23,207 | +40.1% |
| `finalizeRedeem` | 42,976 | 47,000 | +4,024 | +9.4% |
| `mirrorBtcRefund` | 54,904 | 77,770 | +22,866 | +41.6% |
| `refund` (at E2,B3) | 41,112 | 45,417 | +4,305 | +10.5% |
| `refundNoBtcLock` (at B0) | 43,274 | 47,230 | +3,956 | +9.1% |
| **Completion path, excl. propose** | **219,226** | **297,239** | **+78,013** | **+35.6%** |
| **Completion path, incl. propose** | **356,506** | **435,478** | **+78,972** | **+22.2%** |

Deployment: `BTCMirror` 654,595 · `SwapStateMachineBaseV4` 1,840,535 ·
`SwapStateMachineV2` 3,151,604.

Two rows need their measurement point stated, because C9 changed the shape of the abort
path. V4 has **no exit at b == B1**, so once a Bitcoin HTLC has been mirrored the ETH
refund is reachable only after `mirrorBtcRefund` has proven the CLTV spend:

* `refund` is measured at **(E2,B3)** — after `mirrorBtcRefund`. This is V4's real abort
  route and is what panel (a) plots.
* `refundNoBtcLock` is measured at **b == B0, t >= T_E** — no HTLC ever mirrored. This is
  the state the earlier version's `refund` row was measured in, kept so the two are
  directly comparable. It is in the JSON but not in the figure.

---

## 5. Panels (b) and (c)

### 5.1 Bitcoin transaction size — `per_state_cost.json`, 19:46:37Z

Real `vsize` reported by Bitcoin Core for fully signed transactions. The two Lock variants
are built from the **same UTXO with the same output set**, so the delta isolates the
OP_RETURN output and nothing else.

| Transaction | vbytes |
|---|---:|
| Lock, no OP_RETURN | 153 |
| Lock, with folded OP_RETURN commitment | 196 |
| — OP_RETURN overhead | **+43** |
| Redeem | 142 |
| Refund | 133 |

`submitHeader`: **98,488 gas** per 80-byte header, and V4 requires **3 headers per
mirrored Bitcoin fact** (canonical *and* buried under k = 3). See §8 for why this is not
folded into the per-swap totals.

*Single run.* The Redeem row is the one figure here that is not bit-stable: a re-run
during this audit produced 142 vB where the earlier run produced 141 vB. The cause is
the one-byte variability of DER signature encoding. Lock (153/196) and Refund (133)
reproduced exactly.

### 5.2 Latency — `latency_states.json`, 19:18:23Z

**N = 50** real coupled swaps; each iteration runs a full happy swap *and* a full abort
swap. All 50 raw per-run records are in `allRuns`. Every statistic in `stats` was
recomputed from those records during this audit and matched exactly; `std` is the
population standard deviation (divided by n).

Milliseconds:

| State | Chain | mean | sd | 95% CI | p50 | p95 | min | max |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `propose` | ETH | 1.20 | 0.54 | [1.05, 1.35] | 1.07 | 1.54 | 0.91 | 4.55 |
| `lockEth` | ETH | 1.15 | 0.96 | [0.89, 1.42] | 0.95 | 1.94 | 0.77 | 7.36 |
| `btcLock` | BTC | 8.46 | 1.47 | [8.05, 8.87] | 8.20 | 9.50 | 7.37 | 16.61 |
| `mirrorBtcLock` | ETH | 6.08 | 1.01 | [5.80, 6.36] | 5.85 | 8.03 | 4.91 | 9.92 |
| `btcRedeem` | BTC | 11.30 | 1.33 | [10.93, 11.67] | 10.94 | 12.60 | 9.59 | 16.69 |
| `mirrorBtcRedeem` | ETH | 5.54 | 0.73 | [5.33, 5.74] | 5.43 | 6.83 | 4.29 | 8.33 |
| `finalizeRedeem` | ETH | 0.92 | 0.11 | [0.89, 0.95] | 0.91 | 1.12 | 0.77 | 1.20 |
| **completion total** | | **34.65** | | | | | | |
| `btcRefund` | BTC | 11.45 | 1.64 | [11.00, 11.91] | 10.91 | 15.48 | 9.71 | 16.98 |
| `mirrorBtcRefund` | ETH | 5.81 | 1.56 | [5.37, 6.24] | 5.40 | 7.81 | 4.74 | 15.13 |
| `ethRefund` | ETH | 1.01 | 0.50 | [0.87, 1.15] | 0.89 | 1.31 | 0.77 | 4.12 |

`sd`, `95% CI`, `p50` and `p95` were computed for this README from `allRuns`; the JSON
stores mean/min/max/std. Panel (c) plots the seven completion-path states with min–max
whiskers; the abort-path states are measured and stored but not plotted.

**Excluded, and why:**

* `offPathFundWallet` — the funder wallet's coin selection, mean 83.9 ms. Off-path;
  excluded from every state and from the total.
* `testbed.burial{Lock,Redeem,Refund}` — 11.4 / 11.6 / 12.0 ms, the on-demand generation
  of the k−1 extra regtest blocks needed to bury a transaction to `minConf = 3`. On a real
  chain this is *waiting*, not work; on regtest it is a `generatetoaddress` call.
  Including it would report a testbed artifact as protocol latency.

**Included, do not add twice:** `testbed.hdrSync{Lock,Redeem,Refund}` — 4.6 / 4.3 / 4.6 ms,
the 3-header relay. This is on-path and is already **inside** the corresponding
`mirrorBtc*` state; it is broken out only as a breakdown.

**Integrity guard:** every mirrored fact cost exactly 3 headers in all 50 runs
(`nHdrLock`/`nHdrRedeem`/`nHdrRefund` all min = max = 3, verified during this audit). The
script fails the run otherwise.

---

## 6. Path totals, and why they differ from the totals quoted elsewhere

Summing the full-contract per-state figures in this directory:

| | completion | abort |
|---|---:|---:|
| `base_vs_full.json` | 435,478 | 430,565 |
| `per_state_cost.json` | 435,442 | 430,565 |
| **Totals quoted in `newpaper/tab_direction_cost.tex`** | **430,189** | **425,291** |
| Gap | **+5,289** | **+5,274** |

**These do not agree, and the discrepancy is real, understood, and demonstrated — not an
error.** `scripts/xcheckPathTotals.ts` runs both Bitcoin-data regimes against the same
freshly deployed bytecode in a single process (`xcheck_path_totals.json`):

| State | synthetic BTC data | real bitcoind data | diff |
|---|---:|---:|---:|
| `propose` | 138,239 | 138,239 | 0 |
| `lockEth` | 58,618 | 58,618 | 0 |
| `mirrorBtcLock` | 107,168 | 112,054 | +4,886 |
| `mirrorBtcRedeem` | 79,164 | 81,088 | +1,924 |
| `finalizeRedeem` | 47,000 | 47,000 | 0 |
| `mirrorBtcRefund` | 75,837 | 77,782 | +1,945 |
| `refund` | 45,405 | 45,417 | +12 |
| **completion** | **430,189** | 436,999 | |
| **abort** | **425,267** | 432,110 | |

The synthetic regime **reproduces the quoted completion total 430,189 exactly**, and the
quoted abort total 425,291 to within 24 gas — inside the run-to-run jitter band of §7.
`propose`, `lockEth`, `finalizeRedeem` and `refund` take no raw Bitcoin transaction and
agree to the gas across regimes, which proves the bytecode is identical. The entire gap
sits in the three `mirrorBtc*` calls, and has two causes:

1. **Raw transaction length.** The mirrors take the raw Bitcoin transaction as calldata,
   hash it (`hash256(rawTx) == txid`) and parse it on-chain. The quoted totals come from a
   *minimal synthetic* funding transaction: 1 input, 1 output, 94 bytes. This directory
   mirrors what bitcoind actually produced: in the cross-check run, 3 wallet-selected
   inputs and 2 outputs, 219 bytes (`xcheck_path_totals.json → rawTxBytes`). +125 B →
   +4,886 gas.
2. **Merkle proof depth.** A synthetic single-leaf block yields an *empty* proof; a real
   regtest block also contains a coinbase, so `verifyTx` gets a 1-sibling proof. That is
   the ~+1,930 gas seen uniformly on `mirrorBtcRedeem` and `mirrorBtcRefund`, whose raw
   transactions are 82 bytes in *both* regimes.

**Consequence for the paper.** The numbers here are the honest ones for a figure captioned
as an end-to-end measurement, because they price the Bitcoin transactions a real wallet
actually produces. 430,189 / 425,291 are a *lower bound* achievable only with a minimal
one-input Bitcoin transaction. If `fig_cost_latency` and `tab_direction_cost.tex` appear
in the same paper they will visibly disagree on the mirror rows. **They must be reconciled
to one regime and the caption must say which.** This is an open item, not a resolved one.

---

## 7. Reproducibility and variance

**EVM gas is deterministic given identical bytecode, identical storage state and identical
calldata.** It is not deterministic across runs of these harnesses, because the calldata
is not identical: every run draws a fresh random 32-byte `swapId`, and the resulting
zero/non-zero byte mix changes the calldata cost (4 vs 16 gas per byte).

That is the whole of the observed variance. Each gas figure here is a **single run**, and
the reproducibility argument is empirical, not asserted:

* `measureBaseVsFull.ts` was re-run during this audit against the same live testbed. Every
  one of the 16 gas figures reproduced **within ±12 gas** (exactly one calldata byte
  flipping), and every dependability delta within **±24 gas**. Worst case: 12 / 31,261 =
  **0.04%**.
* `perStateCost.ts` was likewise re-run: every row within ±12 gas, `mirrorBtcLock`
  reproduced to the gas, and the two harnesses' full-contract figures agree with each
  other within ±12 gas on every shared row.

So single-run gas figures are defensible **to ±12 gas**, which is three orders of magnitude
below the effects being reported (deltas of 4k–27k). A reviewer should not expect
bit-identical re-runs.

**One caveat that is not covered by that argument.** `mirrorBtcLock` gas also depends on
the *length* of the funding transaction, which depends on how many inputs the bitcoind
wallet selects. `measureBaseVsFull.ts` runs the two contract variants as two independent
passes, each creating its own `sendToAddress` funding transaction, so the base and full
`mirrorBtcLock` figures are **not measured on byte-identical Bitcoin data**. Empirically
this did not bite — the `mirrorBtcLock` delta reproduced at 23,449 and 23,425 across two
independent runs — but it is not pinned by construction, and a run in which the wallet
selects a different number of inputs for one variant would shift that delta by several
hundred gas. Across three runs today with different funding-transaction shapes,
`mirrorBtcLock` ranged 110,521–112,054. Pinning both variants to one pre-built funding
transaction would remove this entirely.

Latency figures are **not** deterministic and are reported as N = 50 with dispersion (§5.2).

---

## 8. Limits

Read these before quoting anything from this directory.

**Latency is execution latency, not confirmation latency.** Regtest mines on demand. The
milliseconds in panel (c) are RPC round-trips and EVM execution on one machine. They are
**not** mainnet block times and contain **no** proof-of-work waiting. On mainnet the
completion path is bounded by k = 3 Bitcoin confirmations (~30 min at 10 min/block) plus
Ethereum finality — four to five orders of magnitude above the 34.6 ms reported here.
Panel (c) measures the protocol's *computational and RPC* overhead per state, which is
what it can measure on a local testbed, and nothing else. The 34.6 ms total must never be
presented as end-to-end swap latency.

**Min–max whiskers are not a dispersion measure.** Panel (c) draws min and max over 50
samples. Extreme order statistics are unstable and grow with N, and these distributions
are right-skewed (`lockEth`: mean 1.15, p95 1.94, max 7.36 — the max is 6.5 sd above the
mean and is almost certainly a JIT/GC or RPC scheduling artifact). §5.2 gives sd, 95% CI,
p50 and p95 computed from the same raw data. **Mean ± 95% CI, or median + IQR, would be
the defensible choice; the figure should be changed.** The means themselves are tight
(all CI half-widths ≤ 0.45 ms), so N = 50 is adequate for the means — it is the whisker
*definition*, not the sample size, that is the weakness.

**BTCMirror header relay is measured but not charged.** V4 admits a Bitcoin fact only from
a canonical block buried under k = 3, so each mirrored fact needs 3 headers relayed, at
98,488 gas each. That is **295,464 gas per mirrored fact**, or 590,928 for the two facts a
completion path uses — larger than the entire swap. It is excluded from every per-swap
figure because `BTCMirror` is a shared public good: headers are relayed once and serve all
concurrent swaps, so the per-swap share falls as utilisation rises. **We do not measure
that amortisation, and no utilisation model is given.** At one swap per header epoch the
true cost is roughly 2.4× what this directory reports. A referee will ask who pays for the
relay and at what assumed utilisation; this directory cannot answer that.

**No fee-market or USD translation.** Gas is reported as gas. No gas price, no ETH price,
no Bitcoin fee rate, no sensitivity to any of them. The Bitcoin vsizes in panel (b) are
likewise not converted to sats at any fee rate.

**No sensitivity to k.** Everything here is k = 3. Mirror gas is k-independent (`verifyTx`
does one burial comparison), but the relay burden is linear in k and the burial *latency*
is k Bitcoin blocks. No sweep was run.

**No throughput or concurrency measurement.** Every figure is single-swap. There is no
swaps/second, no contention on the shared `BTCMirror`, no gas-limit or block-space
analysis, no behaviour under load. "Scalability" here means per-state cost scaling, not
system throughput.

**Panel (a) mixes two mutually exclusive paths.** `finalizeRedeem` is on the completion
path; `mirrorBtcRefund` and `refund` are on the abort path. A swap takes one or the other,
never both. The seven bars must not be summed. `mirrorBtcRefund` is shown because under C9
the ETH refund is unreachable without it, so plotting `refund` alone would understate the
abort path by 77,770 gas — but the panel does not visually separate the two paths.

**The settlement deltas are net of EVM gas refunds.** Full clears `hashlockActive[H]` at
settlement, an SSTORE-clear that earns a refund under EIP-3529 (capped at gasUsed/5). The
reported `finalizeRedeem` and `refund` deltas (+4,024, +4,305) are therefore net figures;
the gross work the dependability layer adds at settlement is larger, and the net figure
depends on the transaction's total gas. This was not decomposed.

**The ablation baseline is not a shippable protocol.** `SwapStateMachineBaseV4` pays out
with a plain `call` that forwards all gas and reverts on failure, where full sends with a
50k stipend and credits `owed` on failure. A payee that rejects ETH strands the base's
escrow permanently. This is the correct direction for an ablation — the fallback shows up
as a capability full has and base lacks, not as a gas discount — but the base must not be
described as a viable lightweight variant.

**Single-run figures.** All gas figures and all Bitcoin vsizes are single runs (with the
±12 gas reproducibility evidence of §7, and the ±1 vB Redeem caveat of §5.1). Only the
latency figures are replicated (N = 50).

**Not measured at all:** contract upgrade/migration cost, calldata cost under EIP-4844
blobs, comparison against any other published cross-chain swap protocol, adversarial or
worst-case gas (all paths measured are honest-party paths), and cost on any non-Hardhat
EVM.

---

## 9. Comparison baseline: vanilla HTLC

`vanilla_htlc.json`, measured 2026-08-07 19:47:54Z on the same node, same solc settings,
same 1.0 ETH escrow. `contracts/HtlcVanilla.sol` is the classic primitive: a hashlock and
a timelock, no cross-chain state mirror, no SPV, no state machine. Both paths were
verified to pay the right party before the file was written.

| | gas |
|---|---:|
| `lock` | 138,152 |
| `redeem` | 64,410 |
| `refund` | 60,991 |
| **completion (lock + redeem)** | **202,562** |
| **abort (lock + refund)** | **199,143** |
| deploy | 380,868 |

Against V4's ETH leg (§6, real Bitcoin data):

| | completion gas | × vanilla |
|---|---:|---:|
| Vanilla HTLC | 202,562 | 1.00× |
| V4 atomicity only (`SwapStateMachineBaseV4`) | 356,506 | 1.76× |
| V4 full (`SwapStateMachineV2`) | 435,478 | 2.15× |

So verifiable cross-chain synchronisation — SPV mirroring, content and outpoint binding,
evidence-carried settlement — costs about **0.76×** the vanilla primitive, and the
dependability layer on top costs a further **0.39×**. The vanilla contract offers none of
V4's guarantees and is quoted only to size the overhead; it is not a competing design.

*Caveat:* this comparison is ETH-leg-only and ignores the header-relay cost discussed in
§8. A vanilla HTLC swap needs no mirror at all, so under a per-swap (unamortised) relay
charge the ratio would be far worse for V4.

---

## 10. Open items for the authors

1. **Reconcile the path totals with `newpaper/tab_direction_cost.tex`** (§6). The table
   currently quotes the synthetic-Bitcoin-data regime; this figure uses real bitcoind
   transactions. They disagree by ~5.3k gas on both paths and will be noticed.
2. **The panel (a) legend currently reads "Atomicity only (no error handling)" and
   "+ Error handling (paid on every swap)".** Both strings are inaccurate for what was
   actually ablated. The dropped set includes an EIP-1153 reentrancy guard (a security
   control), the C7 hashlock registry (anti-griefing), the Cause taxonomy (observability)
   and `cancelAtE0` (garbage collection) — none of which is "error handling". And
   "paid on every swap" is false for the `BTC Refund Mirror` and `Refund` bars, which lie
   on the abort path. The contract's own documentation, the ablation rationale and this
   README all use **"dependability layer"**; the figure should too.
3. **Pin both ablation variants to one pre-built funding transaction** so the
   `mirrorBtcLock` delta is exact by construction rather than by observation (§7).
4. **Replace min–max whiskers with 95% CI or IQR** in panel (c) (§8). The data to do it is
   already in `latency_states.json["allRuns"]`.
5. **State the header-relay amortisation assumption explicitly** in the caption (§8), or
   add a utilisation sweep.
6. **`scripts/deploy.ts` is stale** (V2-era `BTCMirror.deploy()` with no args, and writes
   `minMargin = 4584`), and `deployments.json` points at addresses with no bytecode. Any
   other harness calling `loadDeployments()` is currently broken against the running node.
   The three scripts in this pipeline self-deploy and are unaffected.
