---------------------------- MODULE Handoff ----------------------------
\* bridge.ts: one parent session, its worker pool and the reload handoff.
EXTENDS Naturals, FiniteSets
CONSTANTS Workers, MaxReloads, Slots, Bug
VARIABLES phase, epoch, jobs, writes, ack, stale, steer, proc
vars == <<phase, epoch, jobs, writes, ack, stale, steer, proc>>

Terminal(s) == s \in {"completed", "error", "stopped"}
Done(s) == Terminal(s) \/ s = "evicted"
Live == {"queued", "running"}
Init == /\ phase = "on" /\ epoch = 0 /\ stale = FALSE
        /\ jobs = [w \in Workers |-> "new"]
        /\ writes = [w \in Workers |-> 0] /\ ack = {}
        /\ steer = [w \in Workers |-> "none"] /\ proc = {}

\* A slot is charged from fork until the OS exit, not until the result.
\* api.start(): drain() launches at once when a slot is free.
HasSlot == Bug = "unbounded" \/ Cardinality(proc) < Slots
Start(w) == /\ phase = "on" /\ jobs[w] = "new"
            /\ jobs' = [jobs EXCEPT ![w] = IF HasSlot THEN "running" ELSE "queued"]
            /\ proc' = IF HasSlot THEN proc \cup {w} ELSE proc
            /\ UNCHANGED <<phase, epoch, writes, ack, stale, steer>>
\* drain() after an exit or attach. Never while detached: pool.launch is unset.
Launch(w) == /\ phase = "on" /\ jobs[w] = "queued" /\ HasSlot
             /\ jobs' = [jobs EXCEPT ![w] = "running"] /\ proc' = proc \cup {w}
             /\ UNCHANGED <<phase, epoch, writes, ack, stale, steer>>
\* A process that already reported its result exits later.
Exit(w) == /\ w \in proc /\ Terminal(jobs[w]) /\ proc' = proc \ {w}
           /\ UNCHANGED <<phase, epoch, jobs, writes, ack, stale, steer>>

\* publish() runs synchronously in an IPC callback or session_start. A fault
\* can precede the append or follow it before the caller observes success.
\* In the latter case a retry consults the per-session journal by worker id.
Publish(todo, bad, fault) ==
    /\ writes' = [w \in Workers |->
          IF w \in todo /\ ~(w = bad /\ fault = "before")
             /\ (writes[w] = 0 \/ Bug = "blind")
          THEN writes[w] + 1 ELSE writes[w]]
    /\ ack' = ack \cup (IF fault = "ok" THEN todo ELSE todo \ {bad})
FailPending(w) == IF steer[w] = "pending" /\ Bug # "leak" THEN "failed" ELSE steer[w]

\* finish(): first result, IPC error, exit or operator stop wins; later
\* callbacks stutter. Workers can exit while detached; nothing publishes then.
\* `gone`: the exit handler finishes and frees the slot in one callback.
Finish(w, result, fault, gone) ==
    /\ phase # "quit" /\ jobs[w] = "running"
    /\ jobs' = [jobs EXCEPT ![w] = result]
    /\ proc' = IF gone THEN proc \ {w} ELSE proc
    /\ steer' = [steer EXCEPT ![w] = FailPending(w)]
    /\ IF phase = "gap" THEN UNCHANGED <<writes, ack>>
       ELSE Publish({w}, w, fault)
    /\ UNCHANGED <<phase, epoch, stale>>
\* api.stop() on a queued job settles it without a process.
Cancel(w, fault) == /\ phase = "on" /\ jobs[w] = "queued"
                    /\ jobs' = [jobs EXCEPT ![w] = "stopped"]
                    /\ steer' = [steer EXCEPT ![w] = FailPending(w)]
                    /\ Publish({w}, w, fault)
                    /\ UNCHANGED <<phase, epoch, stale, proc>>

\* api.steer(): one outstanding nonce per worker in this model. Only the
\* worker's acknowledgement makes it queued; the deadline makes it failed.
Steer(w) == /\ phase = "on" /\ jobs[w] \in Live /\ steer[w] # "pending"
            /\ steer' = [steer EXCEPT ![w] = "pending"]
            /\ UNCHANGED <<phase, epoch, jobs, writes, ack, stale, proc>>
Ack(w) == /\ phase # "quit" /\ jobs[w] = "running" /\ steer[w] = "pending"
          /\ steer' = [steer EXCEPT ![w] = "queued"]
          /\ UNCHANGED <<phase, epoch, jobs, writes, ack, stale, proc>>
Timeout(w) == /\ steer[w] = "pending"
              /\ steer' = [steer EXCEPT ![w] = "failed"]
              /\ UNCHANGED <<phase, epoch, jobs, writes, ack, stale, proc>>

Detach == /\ phase = "on" /\ epoch < MaxReloads /\ phase' = "gap"
          /\ UNCHANGED <<epoch, jobs, writes, ack, stale, steer, proc>>
Pending == {w \in Workers : Terminal(jobs[w]) /\ w \notin ack}
\* Reattach drains the outbox before returning the new API. At most one
\* failing worker per attach, with any number of later retry failures.
Attach == /\ phase = "gap" /\ phase' = "on" /\ epoch' = epoch + 1
          /\ \E w \in Workers, f \in {"ok", "before", "after"} : Publish(Pending, w, f)
          /\ UNCHANGED <<jobs, stale, steer, proc>>
Retry(w, fault) == /\ phase = "on" /\ w \in Pending
                   /\ Publish({w}, w, fault)
                   /\ UNCHANGED <<phase, epoch, jobs, stale, steer, proc>>
\* evict(): the sweeper timer or api.dismiss(). Only a delivered job whose process
\* has exited; Bug "evict" drops both guards.
Evict(w) == /\ phase = "on" /\ Terminal(jobs[w])
            /\ (Bug = "evict" \/ (w \in ack /\ w \notin proc))
            /\ jobs' = [jobs EXCEPT ![w] = "evicted"]
            /\ UNCHANGED <<phase, epoch, writes, ack, stale, steer, proc>>
\* current() must reject an API from an earlier activation, even after attach.
OldCommand == /\ phase = "on" /\ epoch > 0 /\ ~stale
              /\ stale' = (Bug = "stale")
              /\ UNCHANGED <<phase, epoch, jobs, writes, ack, steer, proc>>
\* shutdown(): quit or switch, or a failed reload whose grace period expired.
Close == /\ phase' = "quit"
         /\ jobs' = [w \in Workers |-> IF jobs[w] \in Live THEN "stopped" ELSE jobs[w]]
         /\ steer' = [w \in Workers |-> FailPending(w)]
         /\ UNCHANGED <<epoch, writes, ack, stale, proc>>
Quit == phase = "on" /\ Close
Expire == phase = "gap" /\ Close
Next == \/ Detach \/ Attach \/ OldCommand \/ Quit \/ Expire
        \/ \E w \in Workers : Start(w) \/ Launch(w) \/ Exit(w) \/ Evict(w) \/ Steer(w) \/ Ack(w) \/ Timeout(w)
        \/ \E w \in Workers, f \in {"ok", "before", "after"} :
             \/ Retry(w, f) \/ Cancel(w, f)
             \/ \E s \in {"completed", "error", "stopped"}, g \in BOOLEAN : Finish(w, s, f, g)

\* Progress assumes a replacement eventually binds or the grace period ends,
\* that the operator retries outstanding deliveries successfully, and that the
\* ack deadline fires. No assertion that an agent terminates.
Spec == Init /\ [][Next]_vars /\ WF_vars(Attach \/ Expire)
        /\ \A w \in Workers : WF_vars(Retry(w, "ok")) /\ WF_vars(Timeout(w))
TypeOK == /\ phase \in {"on", "gap", "quit"} /\ epoch \in 0..MaxReloads
          /\ jobs \in [Workers -> {"new", "queued", "running", "completed", "error", "stopped", "evicted"}]
          /\ writes \in [Workers -> 0..2] /\ ack \subseteq Workers /\ stale \in BOOLEAN
          /\ steer \in [Workers -> {"none", "pending", "queued", "failed"}] /\ proc \subseteq Workers
AtMostOnce == \A w \in Workers : writes[w] <= 1
Sound == \A w \in Workers : /\ (w \in ack => writes[w] = 1)
                             /\ (writes[w] > 0 => Done(jobs[w]))
Fenced == ~stale
EvictSafe == \A w \in Workers : jobs[w] = "evicted" => (w \in ack /\ writes[w] = 1 /\ w \notin proc)
Bounded == /\ Cardinality(proc) <= Slots
           /\ \A w \in Workers : jobs[w] = "running" => w \in proc
SettledSteer == \A w \in Workers : (Terminal(jobs[w]) \/ phase = "quit") => steer[w] # "pending"
Progress == \A w \in Workers : Terminal(jobs[w]) ~> (w \in ack \/ phase = "quit")
SteerResolves == \A w \in Workers : steer[w] = "pending" ~> steer[w] \in {"queued", "failed"}
==========================================================================
