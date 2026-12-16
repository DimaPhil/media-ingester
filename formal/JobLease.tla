------------------------------ MODULE JobLease ------------------------------
(*
 * TLA+ specification of the Media Ingest durable job lease-fencing protocol
 * (ADRs 0003, 0015, 0016). Mirrors the executable exhaustive model checker in
 * packages/sdk/test/formal-protocol.test.ts.
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Workers,               \* e.g. {"w1", "w2"}
  Chunks,                \* e.g. {0, 1}
  MaxEpoch,              \* finite bound on issued lease tokens
  MaxInterrupted         \* MAX_INTERRUPTED_ATTEMPTS = 3

VARIABLES
  status,                \* "queued" | "running" | "completed" | "failed"
  leaseToken,            \* 0 (none) or 1..MaxEpoch
  leaseExpired,          \* BOOLEAN
  epoch,                 \* monotonic lease token counter (0..MaxEpoch)
  planSaved,             \* BOOLEAN
  savedChunks,           \* SUBSET Chunks
  interrupted,           \* 0..MaxInterrupted
  resultArchived,        \* BOOLEAN (processed_media durability)
  workerToken            \* [Workers -> 0..MaxEpoch]

vars == <<status, leaseToken, leaseExpired, epoch, planSaved, savedChunks,
          interrupted, resultArchived, workerToken>>

Init ==
  /\ status = "queued"
  /\ leaseToken = 0
  /\ leaseExpired = FALSE
  /\ epoch = 0
  /\ planSaved = FALSE
  /\ savedChunks = {}
  /\ interrupted = 0
  /\ resultArchived = FALSE
  /\ workerToken = [w \in Workers |-> 0]

CanClaim ==
  \/ status = "queued"
  \/ (status = "running" /\ leaseExpired)

Claim(w) ==
  /\ CanClaim
  /\ epoch < MaxEpoch
  /\ LET nextEpoch == epoch + 1
         nextInterrupted ==
           IF status = "running"
           THEN IF interrupted < MaxInterrupted THEN interrupted + 1 ELSE MaxInterrupted
           ELSE interrupted
     IN /\ epoch' = nextEpoch
        /\ status' = "running"
        /\ leaseToken' = nextEpoch
        /\ leaseExpired' = FALSE
        /\ interrupted' = nextInterrupted
        /\ workerToken' = [workerToken EXCEPT ![w] = nextEpoch]
        /\ UNCHANGED <<planSaved, savedChunks, resultArchived>>

ExpireLease ==
  /\ status = "running"
  /\ ~leaseExpired
  /\ leaseExpired' = TRUE
  /\ UNCHANGED <<status, leaseToken, epoch, planSaved, savedChunks,
                 interrupted, resultArchived, workerToken>>

HoldsLiveFence(w) ==
  /\ status = "running"
  /\ ~leaseExpired
  /\ workerToken[w] # 0
  /\ workerToken[w] = leaseToken

SavePlan(w) ==
  /\ HoldsLiveFence(w)
  /\ interrupted < MaxInterrupted
  /\ planSaved' = TRUE
  /\ interrupted' = IF ~planSaved THEN 0 ELSE interrupted
  /\ UNCHANGED <<status, leaseToken, leaseExpired, epoch, savedChunks,
                 resultArchived, workerToken>>

SaveChunk(w, c) ==
  /\ HoldsLiveFence(w)
  /\ planSaved
  /\ c \in Chunks
  /\ interrupted < MaxInterrupted
  /\ savedChunks' = savedChunks \cup {c}
  /\ interrupted' = IF c \notin savedChunks THEN 0 ELSE interrupted
  /\ UNCHANGED <<status, leaseToken, leaseExpired, epoch, planSaved,
                 resultArchived, workerToken>>

Complete(w) ==
  /\ HoldsLiveFence(w)
  /\ planSaved
  /\ savedChunks = Chunks
  /\ status' = "completed"
  /\ leaseToken' = 0
  /\ leaseExpired' = FALSE
  /\ resultArchived' = TRUE
  /\ UNCHANGED <<epoch, planSaved, savedChunks, interrupted, workerToken>>

Fail(w) ==
  /\ HoldsLiveFence(w)
  /\ status' = "failed"
  /\ leaseToken' = 0
  /\ leaseExpired' = FALSE
  /\ UNCHANGED <<epoch, planSaved, savedChunks, interrupted, resultArchived, workerToken>>

(* A client cancels a queued or running job; clearing the lease fences out its attempt. *)
Cancel ==
  /\ status \in {"queued", "running"}
  /\ status' = "failed"
  /\ leaseToken' = 0
  /\ leaseExpired' = FALSE
  /\ UNCHANGED <<epoch, planSaved, savedChunks, interrupted, resultArchived, workerToken>>

Retry ==
  /\ status = "failed"
  /\ status' = "queued"
  /\ interrupted' = 0
  /\ leaseToken' = 0
  /\ leaseExpired' = FALSE
  /\ UNCHANGED <<epoch, planSaved, savedChunks, resultArchived, workerToken>>

Next ==
  \/ ExpireLease
  \/ Cancel
  \/ Retry
  \/ \E w \in Workers : Claim(w) \/ SavePlan(w) \/ Complete(w) \/ Fail(w)
  \/ \E w \in Workers, c \in Chunks : SaveChunk(w, c)

(* Safety invariants checked across all reachable states *)
TypeOK ==
  /\ status \in {"queued", "running", "completed", "failed"}
  /\ leaseToken \in 0..MaxEpoch
  /\ leaseExpired \in BOOLEAN
  /\ savedChunks \subseteq Chunks
  /\ interrupted \in 0..MaxInterrupted

LeaseMatchesStatus ==
  (status = "running") <=> (leaseToken # 0)

CompletedImpliesAllChunksAndArchive ==
  (status = "completed") => (planSaved /\ savedChunks = Chunks /\ resultArchived)

NoResultWithoutCompletion ==
  resultArchived => (status = "completed")

SingleLiveFenceHolder ==
  \A w1, w2 \in Workers :
    (HoldsLiveFence(w1) /\ HoldsLiveFence(w2)) => (w1 = w2)

Spec == Init /\ [][Next]_vars
=============================================================================
