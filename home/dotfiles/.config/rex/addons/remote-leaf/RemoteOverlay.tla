--------------------------- MODULE RemoteOverlay ---------------------------
EXTENDS Naturals

CONSTANTS MaxSeq, MaxRev

VARIABLES
  rexSessionOurs,     \* BOOLEAN: local Rex.app lastFocusedSession == our session
  rexIntendedTab,     \* "ours" | "other": tab user clicked in Rex.app
  enteredOnOtherTab,  \* BOOLEAN: entered our session directly onto "other" tab
  serverActiveTab,    \* "ours" | "other": active_window_id on remote server
  serverRevision,     \* monotonic Rex session revision
  serverBlockAlive,   \* BOOLEAN: placeholder block still exists on server
  pendingFocusRPC,    \* "none" | "ours" | "other": focus RPC in flight
  inFlightPing,       \* 0 (none) | 1..MaxSeq: correlated ping in flight
  inFlightViews,      \* set of [rev |-> Nat, alive |-> BOOL, tab |-> Tab, seq |-> 0..MaxSeq]
  ovOnOurSession,
  ovHasView,
  ovLastRevision,
  ovBlockAlive,
  ovOnOurTab,
  ovPendingSeq,
  ovAckedSeq,
  ovAwaitingPing,
  ovTerminated

vars == <<rexSessionOurs, rexIntendedTab, enteredOnOtherTab, serverActiveTab,
          serverRevision, serverBlockAlive, pendingFocusRPC, inFlightPing,
          inFlightViews, ovOnOurSession, ovHasView, ovLastRevision,
          ovBlockAlive, ovOnOurTab, ovPendingSeq, ovAckedSeq,
          ovAwaitingPing, ovTerminated>>

IsShown ==
  /\ ~ovTerminated
  /\ ovHasView
  /\ ovBlockAlive
  /\ ovOnOurSession
  /\ ovOnOurTab
  /\ ~ovAwaitingPing
  /\ ovPendingSeq > 0
  /\ ovAckedSeq >= ovPendingSeq

Init ==
  /\ rexSessionOurs = FALSE
  /\ rexIntendedTab = "ours"
  /\ enteredOnOtherTab = FALSE
  /\ serverActiveTab = "ours"
  /\ serverRevision = 1
  /\ serverBlockAlive = TRUE
  /\ pendingFocusRPC = "none"
  /\ inFlightPing = 0
  /\ inFlightViews = {}
  /\ ovOnOurSession = FALSE
  /\ ovHasView = TRUE
  /\ ovLastRevision = 1
  /\ ovBlockAlive = TRUE
  /\ ovOnOurTab = TRUE
  /\ ovPendingSeq = 0
  /\ ovAckedSeq = 0
  /\ ovAwaitingPing = FALSE
  /\ ovTerminated = FALSE

UserLeaveSession ==
  /\ ~ovTerminated
  /\ rexSessionOurs = TRUE
  /\ rexSessionOurs' = FALSE
  /\ enteredOnOtherTab' = FALSE
  /\ UNCHANGED <<rexIntendedTab, serverActiveTab, serverRevision, serverBlockAlive,
                 pendingFocusRPC, inFlightPing, inFlightViews, ovOnOurSession,
                 ovHasView, ovLastRevision, ovBlockAlive, ovOnOurTab,
                 ovPendingSeq, ovAckedSeq, ovAwaitingPing, ovTerminated>>

\* Assumes local 25ms poll observed the user leaving before they return
\* (~human click time >> 25ms).
UserEnterSession(t) ==
  /\ ~ovTerminated
  /\ rexSessionOurs = FALSE
  /\ ovOnOurSession = FALSE
  /\ ovPendingSeq < MaxSeq
  /\ rexSessionOurs' = TRUE
  /\ rexIntendedTab' = t
  /\ enteredOnOtherTab' = (t = "other")
  /\ pendingFocusRPC' = IF t /= serverActiveTab \/ pendingFocusRPC /= "none" THEN t ELSE "none"
  /\ UNCHANGED <<serverActiveTab, serverRevision, serverBlockAlive, inFlightPing,
                 inFlightViews, ovOnOurSession, ovHasView, ovLastRevision,
                 ovBlockAlive, ovOnOurTab, ovPendingSeq, ovAckedSeq,
                 ovAwaitingPing, ovTerminated>>

UserSwitchTabInside ==
  /\ ~ovTerminated
  /\ rexSessionOurs = TRUE
  /\ pendingFocusRPC = "none"
  /\ serverRevision < MaxRev
  /\ LET nextTab == IF rexIntendedTab = "ours" THEN "other" ELSE "ours" IN
     /\ rexIntendedTab' = nextTab
     /\ enteredOnOtherTab' = IF nextTab = "ours" THEN FALSE ELSE enteredOnOtherTab
     /\ pendingFocusRPC' = nextTab
  /\ UNCHANGED <<rexSessionOurs, serverActiveTab, serverRevision, serverBlockAlive,
                 inFlightPing, inFlightViews, ovOnOurSession, ovHasView,
                 ovLastRevision, ovBlockAlive, ovOnOurTab, ovPendingSeq,
                 ovAckedSeq, ovAwaitingPing, ovTerminated>>

ServerApplyFocus ==
  /\ ~ovTerminated
  /\ pendingFocusRPC /= "none"
  /\ serverRevision < MaxRev
  /\ serverActiveTab' = pendingFocusRPC
  /\ serverRevision' = serverRevision + 1
  /\ pendingFocusRPC' = "none"
  /\ inFlightViews' = inFlightViews \cup
       {[rev |-> serverRevision + 1, alive |-> serverBlockAlive, tab |-> pendingFocusRPC, seq |-> 0]}
  /\ UNCHANGED <<rexSessionOurs, rexIntendedTab, enteredOnOtherTab, serverBlockAlive,
                 inFlightPing, ovOnOurSession, ovHasView, ovLastRevision,
                 ovBlockAlive, ovOnOurTab, ovPendingSeq, ovAckedSeq,
                 ovAwaitingPing, ovTerminated>>

LocalTick ==
  /\ ~ovTerminated
  /\ IF ~rexSessionOurs THEN
       /\ ovOnOurSession' = FALSE
       /\ ovAwaitingPing' = FALSE
       /\ UNCHANGED <<ovPendingSeq>>
     ELSE IF ~ovOnOurSession THEN
       /\ ovOnOurSession' = TRUE
       /\ ovPendingSeq' = ovPendingSeq + 1
       /\ ovAwaitingPing' = TRUE
     ELSE
       UNCHANGED <<ovOnOurSession, ovPendingSeq, ovAwaitingPing>>
  /\ UNCHANGED <<rexSessionOurs, rexIntendedTab, enteredOnOtherTab, serverActiveTab,
                 serverRevision, serverBlockAlive, pendingFocusRPC, inFlightPing,
                 inFlightViews, ovHasView, ovLastRevision, ovBlockAlive,
                 ovOnOurTab, ovAckedSeq, ovTerminated>>

\* Fires after the 60ms head-start AND re-checks live rexSessionOurs before sending.
FirePing ==
  /\ ~ovTerminated
  /\ ovAwaitingPing
  /\ pendingFocusRPC = "none"
  /\ IF ~rexSessionOurs THEN
       /\ ovOnOurSession' = FALSE
       /\ ovAwaitingPing' = FALSE
       /\ UNCHANGED <<inFlightPing>>
     ELSE
       /\ ovOnOurSession' = ovOnOurSession
       /\ ovAwaitingPing' = FALSE
       /\ inFlightPing' = ovPendingSeq
  /\ UNCHANGED <<rexSessionOurs, rexIntendedTab, enteredOnOtherTab, serverActiveTab,
                 serverRevision, serverBlockAlive, pendingFocusRPC, inFlightViews,
                 ovHasView, ovLastRevision, ovBlockAlive, ovOnOurTab,
                 ovPendingSeq, ovAckedSeq, ovTerminated>>

ViewStreamReply ==
  /\ ~ovTerminated
  /\ inFlightPing > 0
  /\ inFlightViews' = inFlightViews \cup
       {[rev |-> serverRevision, alive |-> serverBlockAlive, tab |-> serverActiveTab, seq |-> inFlightPing]}
  /\ inFlightPing' = 0
  /\ UNCHANGED <<rexSessionOurs, rexIntendedTab, enteredOnOtherTab, serverActiveTab,
                 serverRevision, serverBlockAlive, pendingFocusRPC, ovOnOurSession,
                 ovHasView, ovLastRevision, ovBlockAlive, ovOnOurTab,
                 ovPendingSeq, ovAckedSeq, ovAwaitingPing, ovTerminated>>

DeliverView(m) ==
  /\ ~ovTerminated
  /\ m \in inFlightViews
  /\ inFlightViews' = inFlightViews \ {m}
  /\ IF m.rev < ovLastRevision THEN
       UNCHANGED <<ovHasView, ovLastRevision, ovBlockAlive, ovOnOurTab, ovAckedSeq, ovTerminated>>
     ELSE
       /\ ovHasView' = TRUE
       /\ ovLastRevision' = m.rev
       /\ ovBlockAlive' = m.alive
       /\ ovOnOurTab' = (m.tab = "ours")
       /\ ovTerminated' = ~m.alive
       /\ ovAckedSeq' = IF m.alive /\ m.seq > ovAckedSeq THEN m.seq ELSE ovAckedSeq
  /\ UNCHANGED <<rexSessionOurs, rexIntendedTab, enteredOnOtherTab, serverActiveTab,
                 serverRevision, serverBlockAlive, pendingFocusRPC, inFlightPing,
                 ovOnOurSession, ovPendingSeq, ovAwaitingPing>>

CloseBlock ==
  /\ ~ovTerminated
  /\ serverBlockAlive = TRUE
  /\ serverRevision < MaxRev
  /\ serverBlockAlive' = FALSE
  /\ serverRevision' = serverRevision + 1
  /\ inFlightViews' = inFlightViews \cup
       {[rev |-> serverRevision + 1, alive |-> FALSE, tab |-> serverActiveTab, seq |-> 0]}
  /\ UNCHANGED <<rexSessionOurs, rexIntendedTab, enteredOnOtherTab, serverActiveTab,
                 pendingFocusRPC, inFlightPing, ovOnOurSession, ovHasView,
                 ovLastRevision, ovBlockAlive, ovOnOurTab, ovPendingSeq,
                 ovAckedSeq, ovAwaitingPing, ovTerminated>>

Terminated ==
  /\ ovTerminated
  /\ UNCHANGED vars

Next ==
  \/ UserLeaveSession
  \/ UserEnterSession("ours")
  \/ UserEnterSession("other")
  \/ UserSwitchTabInside
  \/ ServerApplyFocus
  \/ LocalTick
  \/ FirePing
  \/ ViewStreamReply
  \/ \E m \in inFlightViews : DeliverView(m)
  \/ CloseBlock
  \/ Terminated

\* Safety invariants checked exhaustively by `everystate`:
NoCrossSessionFlash == enteredOnOtherTab => ~IsShown
NoStaleAck == ovAckedSeq <= ovPendingSeq
NeverShownWhenTerminated == ovTerminated => ~IsShown
Convergence ==
  (pendingFocusRPC = "none" /\ inFlightViews = {} /\ ovLastRevision >= serverRevision
    /\ (serverActiveTab /= "ours" \/ ~serverBlockAlive)) => ~IsShown

Spec == Init /\ [][Next]_vars
=============================================================================
