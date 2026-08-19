------------------------------ MODULE SwapFSM ------------------------------
(***************************************************************************)
(* TLA+ specification of the SwapStateMachineV2 product automaton          *)
(* M_E x M_B.  Faithful to the contract: refund carries the guard b != B2  *)
(* and is disallowed from E3, and Bob has two redeem routes (direct        *)
(* redeemWithSecret + mirrored finalizeRedeem).  This is the SAME relation *)
(* checked by model_check.py and drawn in docs/reachability.pdf.           *)
(*                                                                         *)
(* Run with TLC (SwapFSM.cfg) to independently verify:                     *)
(*   INVARIANT TypeOK, WellFormed, Atomicity   (safety)                    *)
(*   PROPERTY  Termination = <>Terminal        (deadlock-freedom)          *)
(* The distinguishing result vs. the timelock-only baseline is that        *)
(* Atomicity == ~(e=E5 /\ b=B2) is a genuine INVARIANT here: the grab-both *)
(* state is unreachable, not merely timing-excluded.                       *)
(***************************************************************************)
VARIABLES e, b
vars == <<e, b>>

EStates == {"E0","E1","E2","E3","E4","E5","ER","ED","ES"}
BStates == {"B0","B1","B2","B3","BR","BS"}
ETerm   == {"E4","E5","ES"}
BTerm   == {"B2","B3","BS"}

Terminal == (e \in ETerm) /\ (b \in BTerm)
ELive    == e \notin ETerm

Init == e = "E0" /\ b = "B0"

(* ---- Ethereum-side transitions ---- *)
LockEth       == e = "E0" /\ e' = "E1" /\ UNCHANGED b
RejectE       == e = "E0" /\ e' = "ES" /\ UNCHANGED b
MirrorLock    == e = "E1" /\ b = "B0" /\ e' = "E2" /\ b' = "B1"     (* couples e & b *)
FlagReorg     == e \in {"E1","E2","E3"} /\ e' = "ER" /\ UNCHANGED b
SyncRedeem    == e = "E2" /\ b = "B2" /\ e' = "E3" /\ UNCHANGED b   (* mirrorBtcRedeem *)
Finalize      == e = "E3" /\ e' = "E4" /\ UNCHANGED b               (* R2 finalizeRedeem *)
RedeemDirect  == e \in {"E1","E2"} /\ b = "B2" /\ e' = "E4" /\ UNCHANGED b  (* redeemWithSecret *)
RefundGuarded == e \in {"E1","E2"} /\ b # "B2" /\ e' = "E5" /\ UNCHANGED b  (* R1: b != B2 guard *)
OpenDispute   == e = "E2" /\ e' = "ED" /\ UNCHANGED b
Resume        == e = "ER" /\ e' = (IF b \in {"B0","BS"} THEN "E1" ELSE "E2") /\ UNCHANGED b
ReorgEscape   == e = "ER" /\ b # "B2" /\ e' = "E5" /\ UNCHANGED b   (* R3->R1, guarded *)
VerdictClaim  == e = "ED" /\ b = "B2" /\ e' = "E4" /\ UNCHANGED b
VerdictRefund == e = "ED" /\ b # "B2" /\ e' = "E5" /\ UNCHANGED b

(* ---- Bitcoin-side (mirrored view) transitions ---- *)
RejectB     == b = "B0" /\ b' = "BS" /\ UNCHANGED e
MirrorRedeem== b = "B1" /\ ELive /\ b' = "B2" /\ UNCHANGED e        (* Alice's BTC redeem, synced *)
BtcRefund1  == b = "B1" /\ b' = "B3" /\ UNCHANGED e                 (* native CLTV refund *)
ReorgB      == b = "B1" /\ b' = "BR" /\ UNCHANGED e
ResumeB     == b = "BR" /\ b' = "B1" /\ UNCHANGED e
BtcRefund2  == b = "BR" /\ b' = "B3" /\ UNCHANGED e

Progress ==
  \/ LockEth \/ RejectE \/ MirrorLock \/ FlagReorg \/ SyncRedeem \/ Finalize
  \/ RedeemDirect \/ RefundGuarded \/ OpenDispute \/ Resume \/ ReorgEscape
  \/ VerdictClaim \/ VerdictRefund
  \/ RejectB \/ MirrorRedeem \/ BtcRefund1 \/ ReorgB \/ ResumeB \/ BtcRefund2

Done == Terminal /\ UNCHANGED vars        (* terminals stutter *)
Next == Progress \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

(* ---- Properties ---- *)
TypeOK      == e \in EStates /\ b \in BStates
WellFormed  == ~(e \in {"E2","E3"} /\ b \in {"B0","BS"})   (* E2/E3 imply BTC lock mirrored *)
Atomicity   == ~(e = "E5" /\ b = "B2") /\ ~(e = "E4" /\ b = "B3") (* no grab-both / inconsistent *)
Termination == <>Terminal                                   (* deadlock-freedom *)
=============================================================================
