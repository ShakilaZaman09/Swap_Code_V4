# Race-condition results — V4 contracts, live chains

Same experiment design as V2's `fig_race_matrix`, re-run against the **V4** contracts.
Nothing is simulated: Ethereum races are same-block mempool contention on a Hardhat node,
Bitcoin races are double-spends of one real P2WSH HTLC output on Bitcoin Core regtest, and
reorgs are real `invalidateblock` orphanings.

## Testbed

| | |
|---|---|
| Ethereum | Hardhat node, chainId 31337, port 8546, automine off during every race |
| Bitcoin | Bitcoin Core `/Satoshi:31.0.0/` regtest — **durable datadir `~/btc-regtest-swap`, RPC 127.0.0.1:18457, wallet `swapwallet3`** (set by `.env`) |
| Contracts | `SwapStateMachineV2` (V4), `BTCMirror(minConf=3)`, `EthLockVerifier` |
| Margin | `minMargin = 4584 s`, `reorgWindow = 3600 s` |
| Reps | 5 per ordering, both intra-block orderings, fresh swap + fresh real HTLC each time |

## Headline numbers (195 contended trials)

| Metric | Result |
|---|---|
| Grab-both realised | **0 / 195** |
| Escrow conserved | **195 / 195** |
| Recipient intact | **195 / 195** |
| Fair terminal | **195 / 195 (100%)** |
| Non-terminal | **0** |
| Arbiter fired as V4 predicts | **195 / 195** |
| Bitcoin exactly-one-spend | 15 / 15 |
| Real reorgs | 10 |
| Mempool secret scrapes | 5 |

Independent re-verification (`scripts/verifyRaceMatrix.ts`, reads every claim back off both
live chains): **1126 checks, 0 failures**, 0/36 (id,ordering) groups varied across repetitions.

## What differs from V2, and why

V4 changed the contract, so the harness had to change with it. Each edit is a V4 semantic,
not a loosening of the test:

1. **`BTCMirror(minConf)`** — proofs are only accepted against a block buried `minConf`
   deep, so the harness now mines and relays the burying headers as a real relayer would.
2. **`mirrorBtcRedeem` / `mirrorBtcRefund` take `rawTx`** — V4 derives the txid from the
   transaction bytes and binds them to the funding outpoint, so the harness passes the
   stripped tx instead of a bare txid.
3. **`resolveDispute` no longer takes a preimage (C9)** — a public preimage is consistent
   with both outcomes, so the verdict reads mirrored evidence. R3.2/R3.3/R4.4 were rewritten
   accordingly.
4. **`refund` requires evidence (C9)** — at `b = B1` the outcome is unknown and there is no
   exit, so R1.2's double-refund race now proves the CLTV refund first; otherwise both
   transactions revert and nothing is being raced.
5. **Custom errors decoded** — V4 replaced most require-strings with custom errors. Both the
   producer and the verifier now resolve selectors against the ABI, which is why panel (b)
   names the guard that fired instead of showing "revert(no reason string)".

## The 30 both-refused races — resolved, and they are the deadlock-freedom evidence

`R4.4`, `R5.3` and `R6.3` are races in which **both** transactions are refused. That is C9
working: at `b = B1` the Bitcoin outcome is not yet proven, so neither party may move the
escrow on a guess. The first pass recorded these as non-terminal only because the harness
raced the refused action and then never supplied the evidence it was waiting for — half an
experiment.

Completed, each one terminalises:

```
ED/B1 --mirror redeem-->      E3/B2 --finalizeRedeem--> E4/B2   (responder paid)
ER/B1 --mirror CLTV refund--> b=B3  --reorgEscape-->    E5/B3   (initiator refunded)
```

A refusal is a **wait**, not a stall: settlement is deferred until the evidence exists, and
the rollback path drains the state once it does. This is why `expect` for these rows is
`both-revert` — the correct V4 prediction — rather than V2's `first-wins`.

## Files

| File | What |
|---|---|
| `fig_race_matrix.{pdf,png}` | full five-panel figure |
| `fig_concurrency_v4.{pdf,png}` | cost of mutual exclusion under load (contention scaling) |
| `concurrency_v4.json` | raw contention-scaling measurements |
| `fig_race_matrix_compact.{pdf,png}` | two-panel version for a tight column |
| `race_table.tex`, `race_table_compact.tex` | LaTeX tables |
| `race_matrix.json` | every row, with both tx hashes, block, decoded revert reason |
| `race_matrix.csv`, `race_btc.csv`, `race_classes.csv` | flat tables |
| `plot_race_matrix.py`, `plot_race_matrix_compact.py` | figure generators |

## Reproduce

```bash
# the Bitcoin node is whatever .env points at — currently port 18453 / swapwallet3
npx hardhat node --port 8546 &
npx hardhat run scripts/deploy.ts        --network localhost
RACE_REPS=5 npx hardhat run scripts/raceMetrics.ts      --network localhost
npx hardhat run scripts/verifyRaceMatrix.ts             --network localhost
cd Final_Result_For_Paper/RaceCondition && python3 plot_race_matrix.py
```

Run the producer against a **freshly started** Hardhat node. A node left with automine off
by an aborted run keeps stragglers in the mempool; those confirm inside the next row's
balance window and show up as phantom conservation failures (seen once as 189/195, which
disappeared on a clean node).

## Provenance — this was executed, not modelled

Every number came off two live nodes, on a datadir that persists. Spot-check re-read after
the run finished:

```
ETHEREUM  R1.1 A-first rep1, block 14
  0xf234b935620380b6eabb85a4dcca93cb99f2275956a1949d4cca3da7636aa1c8   index 0  status 1  COMMITTED
  0xea61487f665ac1ee0249a2046989af871da982f4ed7b401da1c137dd3487c1fe   index 1  status 0  REVERTED -> NotState()
  both transactions in ONE block: genuine same-block contention, loser included and reverted

BITCOIN   R2.1 redeem-first — one HTLC output, both leaves broadcast
  redeem-leaf  9b09d6c550fa2e932090d54e73fad9cc…  CONFIRMED, 271 confirmations
  refund-leaf  95806227cba70d39eb8102ed782ab2a8…  NOT IN CHAIN
  bitcoind rejected it: "insufficient fee, rejecting replacement"
  the output was spent exactly once, arbitrated by Bitcoin consensus, not by the harness
```

Re-verify at any time:

```bash
bitcoin-cli -datadir=$HOME/btc-regtest-swap -rpcport=18457 \
  getrawtransaction 9b09d6c550fa2e932090d54e73fad9ccc7a9de07aa22fb0249ed3891e8e4263f true    # confirmed
bitcoin-cli -datadir=$HOME/btc-regtest-swap -rpcport=18457 \
  getrawtransaction 95806227cba70d39eb8102ed782ab2a809eddc017d4af237eef36e94f67f1810 true    # not in chain
```

The Bitcoin datadir is `~/btc-regtest-swap`, outside any temp directory, so these txids stay
resolvable. (An earlier run used a regtest node under `/private/tmp/...`; it was moved here
precisely because a temp sweep would have destroyed the anchoring chain.) The Hardhat chain
is in-memory by design — `race_matrix.json` carries every block number and tx hash, and
`scripts/verifyRaceMatrix.ts` re-reads them while the node is up.

## Contention under load — `fig_concurrency_v4`

The race matrix shows mutual exclusion is *correct*. This shows what it *costs*, and who
pays. Same testbed; every batch mined as ONE block.

**Experiment A — swap scaling.** `N` concurrent swaps parked at `E3/B2`, each attacked in
the same block by a conflicting `refund` (the grab-both attempt):

| N | block(s) | settled | attacks blocked | gas/settlement | attacker gas | Bob credited exactly |
|---|---|---|---|---|---|---|
| 1 | 1 | 1 | 1 | 47,000 | 25,051 | yes |
| 2 | 1 | 2 | 2 | 47,000 | 50,102 | yes |
| 4 | 1 | 4 | 4 | 47,000 | 100,204 | yes |
| 8 | 1 | 8 | 8 | 46,993 | 200,348 | yes |
| 16 | 1 | 16 | 16 | 46,999 | 400,792 | yes |
| 32 | 1 | 32 | 32 | 46,999 | 801,584 | yes |

**Experiment B — attacker scaling.** One swap, `k` attackers racing the single settlement in
the same block: **exactly one settlement at every k** (1, 2, 4, 8, 16), settlement cost
unchanged, attacker burn linear at 25,051 gas per blocked attempt.

Three claims a reviewer can check from the JSON:

1. **The guard is O(1) per swap** — 46,993–47,000 gas across a 32x load range, a spread of
   0.015%. Contention adds no cost to the honest path.
2. **Contention is paid for by the attacker** — every blocked `refund` burns 25,051 gas of
   the attacker's own money and changes nothing.
3. **Correctness is invariant in N and k** — all settlements commit, all attacks are blocked,
   and Bob is credited exactly `N x vE` at every level.

Occupancy: a contended swap costs ~72k gas including the blocked attack, so a 30M-gas
mainnet block holds roughly 416 of them.

Run: `NS=1,2,4,8,16,32 KS=1,2,4,8,16 npx hardhat run scripts/concurrencyMatrix.ts --network localhost`
