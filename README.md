# Swap_Code_version2 — mirror-first state-machine atomic swap (ETH ⇄ BTC)

A redesign of the state-machine cross-chain atomic swap. **Alice is the initiator
on Ethereum** (locks ETH, holds the secret); **Bob is the responder on Bitcoin**
(locks BTC, receives ETH). The two legs are coupled by one hashlock
`H = sha256(secret)`.

Design, the 28-condition deadlock table, race table, rollback primitives, and the
machine-checked reachability figure all live in **[docs/](docs/)** (see
[docs/README.md](docs/README.md)).

Synchronization is **asymmetric**: BTC → ETH is *enforced* (SPV Merkle proof +
content-check, stored on-chain as `s.b`); ETH → BTC is a *commitment* (verifier +
folded `OP_RETURN`). Mirroring adds **safety** (once `s.b == B2`, anyone can block
Alice's refund even past `T_E`) and **liveness** (Bob won't lock BTC until Alice's
ETH lock is verified) beyond a base HTLC. Bob has **two redeem routes**: a direct
1-tx `redeemWithSecret` (liveness) and the SPV redeem-mirror (sync/safety).

## Ethereum automaton `M_E`

| State | Name | Type |
|---|---|---|
| **E0** | `PROPOSED` | initial |
| **E1** | `ETH_LOCKED` | intermediate |
| **E2** | `BTC_LOCK_MIRRORED` | intermediate (SPV + content-checked) |
| **E3** | `BTC_REDEEM_MIRRORED` | intermediate (secret synced) |
| **E4** | `REDEEMED` | terminal ✓ (ETH → Bob) |
| **E5** | `REFUNDED` | terminal ↩ (ETH → Alice) |
| **ER** | `REORG_HOLD` | transient (R3) |
| **ED** | `DISPUTED` | transient (R4) |
| **ES** | `REJECTED` | terminal ✗ (R5) |

```
E0 propose ─► E1 lockEth ─► E2 mirrorBtcLock ─► E3 mirrorBtcRedeem ─► E4 finalizeRedeem
                  │  └────────── redeemWithSecret (direct, 1 tx) ──────────► E4
                  │                    │
                  └────────────────────┴──(t ≥ T_E, b ≠ B2)──► E5 refund
   rollback: E1|E2|E3 ─► ER ─► {resume | E5}   ·   E2 ─► ED ─► {E4 | E5}   ·   E0 ─► ES
```

## Bitcoin automaton `M_B` (emulated)

Bitcoin is scriptless and holds no persistent state, so `M_B` is **emulated**: each
state is evidenced on-chain by a transaction or an HTLC spending path, not by
contract storage. The HTLC (P2WSH, `OP_IF` redeem-with-secret / `OP_ELSE` CLTV
refund) is reused; its two spending paths stand in for the redeem/refund states.

| State | Name | Evidenced by |
|---|---|---|
| **B0** | `PROPOSED` | HTLC terms agreed, P2WSH address derived, not funded |
| **B1** | `LOCKED` | ETH-lock **verified** via `EthLockVerifier`, its commitment written to an `OP_RETURN`, and the HTLC funded (one folded tx) — ETH-lock mirror **+** BTC lock |
| **B2** | `REDEEMED` | redeem-leaf (`OP_IF`) spent → secret revealed on Bitcoin |
| **B3** | `REFUNDED` | refund-leaf (`OP_ELSE`, CLTV) spent → rollback |

```
B0 propose ─► B1 LOCKED (verify ETH lock → OP_RETURN commit + fund HTLC) ─► B2 REDEEMED
                                                          └───────────────► B3 REFUNDED
```

### ETH → BTC verification (the B0 → B1 step)
Bitcoin cannot verify Ethereum, so before Bob funds BTC he **queries the
`EthLockVerifier` contract** (the source of truth on Ethereum):
- `isEthLocked(swapId)` → is Alice's ETH actually escrowed right now?
- `ethLockCommitment(swapId)` → the 32-byte ETH `stateHash` to embed in the `OP_RETURN`.
- `verify(swapId, claimed)` → does a commitment decoded from an `OP_RETURN` match live state?
- `attest(swapId)` → event-logged, PoW-independent timestamp of the commitment.

This direction is **commitment-grade only** (a passive `OP_RETURN` audit record);
enforcement of atomicity stays entirely on the BTC → ETH SPV path. The asymmetry
is fundamental: Ethereum can verify Bitcoin (SPV Merkle proofs), Bitcoin cannot
verify Ethereum.

### Coupling M_E ⇄ M_B
```
M_E:  E0 ───► E1 ─────────────► E2 ───────────► E3 ───────► E4
             (ETH locked)   (BTC lock mir.)  (BTC redeem mir.) (pay Bob)
               │  ▲  verify (EthLockVerifier)  ▲ SPV        ▲ SPV
               │  │                            │            │
M_B:  B0 ───► B1 ─────────────────────────────► B2
             (verify ETH lock + OP_RETURN + fund)  (redeem, reveal secret)
```

## Flow (happy path)
1. **E0** `propose` — Alice registers `(participant, amount, H, T_E)`.
2. **E1** `lockEth` — Alice escrows exactly `amount` wei.
3. Bob funds a P2WSH HTLC on Bitcoin under the same `H`, refund timelock `T_B < T_E`.
4. **E2** `mirrorBtcLock` — SPV proof of Bob's funding tx → stored on Ethereum.
5. Alice redeems the BTC HTLC with `secret`, revealing it on Bitcoin.
6. **E3** `mirrorBtcRedeem` — SPV proof of Alice's redeem tx + preimage → secret stored.
7. **E4** `ethRedeem` — ETH released to Bob.

## Safety properties (see `test/swapV2.test.ts`)
- **No grab-both.** ETH reaches Bob only via `E3 → E4`, and E3 is reachable only
  through an SPV-proven BTC redeem. `refund` is valid only from E1/E2, so it can
  never race a mirrored redeem. With `T_B < T_E`, Alice must reveal the secret
  before `T_B`, leaving `[T_B, T_E]` for Bob to mirror and claim.
- **Preimage is self-certifying.** The redeem mirror checks `sha256(secret) == H`
  rather than parsing the Bitcoin witness; the SPV proof independently attests the
  redeem confirmed. Provenance of the secret is irrelevant to security.
- **Front-run safe.** `ethRedeem` pays `participant`, never the caller.
- **Ordering enforced.** Each transition guards on the exact predecessor state.

## Layout
```
contracts/                         Solidity — the enforced Ethereum side
  SwapStateMachineV2.sol             M_E state machine (core)
  EthLockVerifier.sol                ETH-lock verification endpoint (M_B B0->B1)
  BTCMirror.sol                      SPV relay (Bitcoin -> Ethereum)
  libraries/BtcMerkle.sol            Merkle-proof verification
src/                               Bitcoin Core harness — the emulated Bitcoin side
  config.ts
  btc/{iface,rpc,htlc,merkle}.ts     RPC + P2WSH HTLC + OP_RETURN + SPV proof builder
scripts/                           orchestration
  deploy.ts                          deploy the 3 contracts
  runSwap.ts                         coupled M_E <-> M_B end-to-end (Hardhat + bitcoind)
  common.ts                          shared helpers (ESTATE / BSTATE)
test/swapV2.test.ts                unit tests (mock SPV, no bitcoind needed)
docs/                              design & formal analysis (see docs/README.md)
  DESIGN.md, deadlock_table.tex, deadlock_conditions.csv,
  reachability.py, reachability.{pdf,png,dot}, reachability_report.txt
```

## Run
```bash
npm install
npm run build          # hardhat compile
npm test               # unit tests (no bitcoind)
# end-to-end (needs bitcoind regtest + a hardhat node):
npm run node           # shell 1
npm run deploy         # shell 2
npm run swap           # shell 2  (walks E0 → E5 against real Bitcoin Core)
```
