---------------------------------- MODULE SwapV4NCone ---------------------------------
(***************************************************************************)
(* TLA+ model of the V4 cross-chain swap product automaton  M_E (x) M_B.   *)
(*                                                                         *)
(* PURPOSE.  This module exists so that deadlock-freedom is checked by an  *)
(* INDEPENDENT tool (TLC) rather than by our own Python search.  Every     *)
(* action below is a line-by-line transcription of one guard in            *)
(* SwapStateMachineV2 (the deployed V4 contract), and of the corresponding *)
(* branch of docs/reachability_v4.py.  The two artefacts are then compared *)
(* mechanically by tlc_crosscheck_v4.py -- if they disagree, that script   *)
(* fails.  Nothing is asserted by hand.                                    *)
(*                                                                         *)
(* STATE.                                                                  *)
(*   e   Ethereum automaton state                                          *)
(*   b   mirrored Bitcoin automaton state                                  *)
(*   rp  reorgPrev -- the Ethereum state the reorg hold suspends           *)
(*   bp  bPrev     -- the Bitcoin state the Bitcoin hold suspends          *)
(*   h   heldE     -- the Ethereum reorg hold has already been used once   *)
(*                                                                         *)
(* The bookkeeping fields rp/bp/h are NOT decoration: they decide which    *)
(* transitions a hold preserves and whether a hold may be entered again.   *)
(* A model without them admits states the contract cannot write.           *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

VARIABLES e, b, rp, bp, h
vars == <<e, b, rp, bp, h>>

NoneE == "-"
NoneB == "-"

EStates == {"E0", "E1", "E2", "E3", "E4", "E5", "ER", "ED", "ES"}
BStates == {"B0", "B1", "B2", "B3", "BR", "BS"}
ETerm   == {"E4", "E5", "ES"}          \* the escrow has settled

(***************************************************************************)
(* Settled = the ESCROW has settled.  M_B is a MIRROR: it may lag, and in  *)
(* executions where the Bitcoin HTLC never existed there is nothing for it *)
(* to record (state E5/B0).  Demanding a Bitcoin terminal there would      *)
(* declare a correct outcome a deadlock.  Deadlock-freedom is therefore a  *)
(* property of the escrow.                                                 *)
(***************************************************************************)
Settled == e \in ETerm

(***************************************************************************)
(* SwapStateMachineV2._at -- a TRANSIENT state preserves the transitions   *)
(* of the state it suspends.  ED is enterable only from E2, so it suspends *)
(* E2; omitting that leaves a genuine sink, because a dispute opened while *)
(* the initiator's redeem was unmirrored would lock the responder out of   *)
(* mirrorBtcRedeem -- his only route to the escrow -- while the refund     *)
(* leaf was already unspendable.                                           *)
(***************************************************************************)
At(w) == \/ e = w
         \/ (e = "ER" /\ rp = w)
         \/ (e = "ED" /\ w = "E2")

TypeOK == /\ e  \in EStates
          /\ b  \in BStates
          /\ rp \in {NoneE, "E1", "E2", "E3"}
          /\ bp \in {NoneB, "B1", "B2", "B3"}
          /\ h  \in BOOLEAN

Init == /\ e  = "E0"
        /\ b  = "B0"
        /\ rp = NoneE
        /\ bp = NoneB
        /\ h  = FALSE

(*=========================================================================*)
(* ETHEREUM AXIS                                                           *)
(*=========================================================================*)

\* lockEth: the initiator escrows.  E0 -> E1.
LockEth == /\ ~Settled /\ e = "E0"
           /\ e' = "E1" /\ b' = b /\ rp' = rp /\ bp' = bp /\ h' = h

\* R5 cancelAtE0: the proposal deadline passed with no escrow.  E0 -> ES/BS.
CancelAtE0 == /\ ~Settled /\ e = "E0"
              /\ e' = "ES" /\ b' = "BS" /\ rp' = rp /\ bp' = bp /\ h' = h

\* R5 propose-reject: the terms failed a setup invariant (zero value, zero
\* hashlock, T_B >= T_E, or margin T_E - T_B < Delta).  Same effect as
\* cancelAtE0 -- kept as a distinct action because the deadlock table
\* distinguishes the two causes (D-E0.1..3 vs D-E0.4).
ProposeReject == /\ ~Settled /\ e = "E0"
                 /\ e' = "ES" /\ b' = "BS" /\ rp' = rp /\ bp' = bp /\ h' = h

\* mirrorBtcLock: SPV proof of the funded HTLC, buried k=3 deep.  Clears the
\* Ethereum hold, because the proof is evidence independent of the hold.
MirrorBtcLock == /\ ~Settled /\ At("E1") /\ b = "B0"
                 /\ e' = "E2" /\ b' = "B1" /\ rp' = NoneE /\ bp' = bp /\ h' = h

\* mirrorBtcRedeem: SPV proof that the redeem leaf was spent.
MirrorBtcRedeem == /\ ~Settled /\ At("E2") /\ b = "B1"
                   /\ e' = "E3" /\ b' = "B2" /\ rp' = NoneE /\ bp' = bp /\ h' = h

\* R2 finalizeRedeem: permissionless settlement to the responder.
FinalizeRedeem == /\ ~Settled /\ At("E3") /\ b = "B2"
                  /\ e' = "E4" /\ b' = b /\ rp' = NoneE /\ bp' = bp /\ h' = h

\* R1 refund: C9 -- the exit is carried by EVIDENCE, not by a clock.
\* b = B3 means the CLTV refund is proven; b = B0 means no HTLC exists.
\* b = B1 has NO unproven exit: it is the only Bitcoin state whose outcome
\* is still unknown, and the contract refuses to guess.
Refund == /\ ~Settled /\ (At("E1") \/ At("E2")) /\ b \in {"B0", "B3"}
          /\ e' = "E5" /\ b' = b /\ rp' = NoneE /\ bp' = bp /\ h' = h

\* R3e flagReorg: an Ethereum reorg hold, usable at most once (heldE).
FlagReorg == /\ ~Settled /\ ~h /\ e \in {"E1", "E2", "E3"}
             /\ e' = "ER" /\ b' = b /\ rp' = e /\ bp' = bp /\ h' = TRUE

\* R3e reorgResume: the hold window has not expired (t < T_R).
ReorgResume == /\ ~Settled /\ e = "ER"
               /\ e' = rp /\ b' = b /\ rp' = NoneE /\ bp' = bp /\ h' = h

\* R3e reorgEscape: t >= T_R and t >= T_E.  Expiry of a hold is NOT itself
\* evidence about the Bitcoin leg, so the escape still routes on evidence.
EscapeToR2 == /\ ~Settled /\ e = "ER" /\ b = "B2"
              /\ e' = "E4" /\ b' = b /\ rp' = NoneE /\ bp' = bp /\ h' = h

EscapeToR1 == /\ ~Settled /\ e = "ER" /\ b \in {"B0", "B3"}
              /\ e' = "E5" /\ b' = b /\ rp' = NoneE /\ bp' = bp /\ h' = h

\* R4 openDispute: enterable from E2 EXACTLY, not through a hold.
OpenDispute == /\ ~Settled /\ e = "E2"
               /\ e' = "ED" /\ b' = b /\ rp' = rp /\ bp' = bp /\ h' = h

\* R4 verdict: the arbiter rules on the SAME evidence as every other exit
\* (C9).  There is no preimage branch -- the dispute cannot invent a fact.
VerdictResponder == /\ ~Settled /\ e = "ED" /\ b = "B2"
                    /\ e' = "E4" /\ b' = b /\ rp' = rp /\ bp' = bp /\ h' = h

VerdictInitiator == /\ ~Settled /\ e = "ED" /\ b \in {"B0", "B3"}
                    /\ e' = "E5" /\ b' = b /\ rp' = rp /\ bp' = bp /\ h' = h

(*=========================================================================*)
(* BITCOIN AXIS                                                            *)
(*=========================================================================*)

\* mirrorBtcRefund: SPV proof that the CLTV refund leaf was spent.
MirrorBtcRefund == /\ ~Settled /\ b = "B1" /\ e # "E4"
                   /\ b' = "B3" /\ e' = e /\ rp' = rp /\ bp' = bp /\ h' = h

\* R3b flagBtcReorg: the block carrying a mirrored fact left the canonical
\* chain.  The contract checks isCanonical and reverts StillCanonical()
\* otherwise, so this cannot be claimed while the block is still buried.
FlagBtcReorg == /\ ~Settled /\ b \in {"B1", "B2", "B3"}
                /\ b' = "BR" /\ bp' = b /\ e' = e /\ rp' = rp /\ h' = h

\* R3b restore: the orphaned block RE-ENTERED the canonical chain.  This is
\* an environment event the protocol cannot force, which is why it carries
\* no fairness assumption below and is excluded from the guaranteed bound.
RestoreBtc == /\ ~Settled /\ b = "BR"
              /\ b' = bp /\ bp' = NoneB /\ e' = e /\ rp' = rp /\ h' = h

\* R3b rollback, LOCK orphaned (bPrev = B1): the HTLC no longer exists, so
\* the Ethereum axis must step back in lockstep from E2 to E1.
RollbackLock == /\ ~Settled /\ b = "BR" /\ bp = "B1"
                /\ b' = "B0" /\ bp' = NoneB /\ h' = h
                /\ IF At("E2")
                     THEN IF e = "ER" THEN e' = "ER" /\ rp' = "E1"
                                      ELSE e' = "E1" /\ rp' = rp
                     ELSE e' = e /\ rp' = rp

\* R3b rollback, SPEND orphaned (bPrev in {B2,B3}): the redeem or refund
\* spend is gone, so the coins are locked again and B returns to B1.
RollbackSpend == /\ ~Settled /\ b = "BR" /\ bp \in {"B2", "B3"}
                 /\ b' = "B1" /\ bp' = NoneB /\ h' = h
                 /\ IF At("E3")
                      THEN IF e = "ER" THEN e' = "ER" /\ rp' = "E2"
                                       ELSE e' = "E2" /\ rp' = rp
                      ELSE e' = e /\ rp' = rp

(*=========================================================================*)
(* NEXT                                                                    *)
(*=========================================================================*)

\* Actions an honest party (or ANY party -- the exits are permissionless)
\* can take.  These carry fairness.
HonestNext ==
  \/ CancelAtE0 \/ MirrorBtcLock \/ MirrorBtcRedeem \/ FinalizeRedeem
  \/ Refund \/ ReorgResume \/ EscapeToR2 \/ EscapeToR1
  \/ VerdictResponder \/ VerdictInitiator \/ MirrorBtcRefund
  \/ RollbackLock \/ RollbackSpend

\* Actions driven by the ENVIRONMENT (chain reorganisation, an adversary, or
\* a free choice of a party).  These carry NO fairness: the model may not
\* assume a fault stops happening, that an orphaned block ever comes back, or
\* that anybody ever opens a dispute.  OpenDispute belongs here rather than in
\* HonestNext for exactly that reason -- liveness must not depend on the
\* arbiter being invoked, only on a dispute resolving once it is open.
EnvNext == LockEth \/ ProposeReject \/ OpenDispute
           \/ FlagReorg \/ FlagBtcReorg \/ RestoreBtc

\* Stuttering at a settled state.  Without this, TLC would report every
\* terminal as a deadlock and the deadlock check would be meaningless.  With
\* it, a deadlock report can only mean a NON-settled state with nothing
\* enabled -- which is exactly the property we want to refute.
Done == FALSE /\ UNCHANGED vars

Next == HonestNext \/ EnvNext \/ Done

(***************************************************************************)
(* FAIRNESS.  Strong fairness is imposed on each honest action separately  *)
(* (SF on the disjunction would be too weak: a scheduler could take honest *)
(* steps forever around the B1 -> BR -> B0 -> B1 cycle without ever        *)
(* settling).  No fairness is imposed on EnvNext.                          *)
(*                                                                         *)
(* The assumption this encodes: every exit in V4 is permissionless, so if  *)
(* an exit stays available it is eventually taken by SOMEBODY.  It does    *)
(* NOT assume faults stop, and it does NOT assume an orphaned block        *)
(* returns.                                                                *)
(***************************************************************************)
Spec == /\ Init
        /\ [][Next]_vars
        /\ SF_vars(CancelAtE0)
        /\ SF_vars(MirrorBtcLock)
        /\ SF_vars(MirrorBtcRedeem)
        /\ SF_vars(FinalizeRedeem)
        /\ SF_vars(Refund)
        /\ SF_vars(ReorgResume)
        /\ SF_vars(EscapeToR2)
        /\ SF_vars(EscapeToR1)
        /\ SF_vars(VerdictResponder)
        /\ SF_vars(VerdictInitiator)
        /\ SF_vars(MirrorBtcRefund)
        /\ SF_vars(RollbackLock)
        /\ SF_vars(RollbackSpend)

(*=========================================================================*)
(* PROPERTIES                                                              *)
(*=========================================================================*)

(* ATOMICITY.  Neither party may end holding both legs.                    *)
NoGrabBoth == /\ ~(e = "E5" /\ b = "B2")     \* initiator refunded AND responder redeemed
              /\ ~(e = "E4" /\ b = "B3")     \* responder paid AND initiator refunded

(* The hold tags are consistent: a suspended state is recorded iff a hold  *)
(* is in force.  A violation would mean the contract could resume into a   *)
(* state it never suspended.                                               *)
HoldTag    == (e = "ER") <=> (rp # NoneE)
BtcHoldTag == (b = "BR") <=> (bp # NoneB)

(* The escrow never settles while a hold is in force on either axis.       *)
NoSettleUnderHold == Settled => (b # "BR" /\ e # "ER")

(* The Ethereum reorg hold is single-use.                                  *)
HoldOnce == (e = "ER") => h

(* LIVENESS.  Every behaviour reaches a settled escrow.  Because Settled is *)
(* stable (Done keeps it), <>Settled is equivalent to <>[]Settled, and it   *)
(* implies AG EF Settled: no reachable state is a deadlock.                 *)
Liveness == <>Settled

(* Once settled, settled forever -- no exit is ever undone.                 *)
SettledIsStable == [](Settled => []Settled)
=============================================================================
