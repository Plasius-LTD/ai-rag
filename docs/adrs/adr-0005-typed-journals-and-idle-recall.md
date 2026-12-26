# ADR 0005: typed source journals and idle recall views

Status: accepted for implementation. Work: site Feature2606 / Stories2681,2683 / ai-rag79. Rollout inherits `harmony.actor.services.enabled`, kept off.

Keep exact immutable conversation and typed gameplay sources in an owner-scoped, verified conditional record store. Share the existing conversation catalogue, receipt, generation and pinned traversal machinery; preserve conversation-memory0.2 source formats and APIs. A typed journal must not encode gameplay as conversation strings.

Expose bounded source pages and a separate replaceable idle view. A view contains at most16 recent source records and a bounded deterministic extractive summary of older sources, with exact source IDs, digests, classification and coverage metadata. Sixteen counts source records (separately received input and response are two records), not sixteen model calls. Hosts may configure smaller limits. Summary omissions and any uncompacted tail must be explicit; full originals are never removed by compaction. Corrections remain attributed evidence rather than silently rewriting an original claim.

Maintenance is resumable and budgeted, pins the catalogue root, verifies originals, and atomically publishes only completed views. A concurrent tail cannot disappear: reads report its sequence gap; hosts refresh/pull the bounded tail or wait for a later maintenance pass. Erasure generations fence publication and reads. A failed/restarted job preserves the last good view. No model calls, credentials, world authority, activity policy or Azure provisioning belong in this package.

Host backend scheduling tracks activity/idle leases and walks registered owner scopes with bounded concurrency, page and time limits. Offline maintenance targets16+summary, never a storage retention limit. Returning players receive the current view plus an explicit uncovered-tail indication. Local Analyst caches are derived and disposable; raw archives allow reconstruction from scratch.

Validate old archive compatibility, typed schema checks, repeated versus duplicate event IDs, complete raw reconstruction, source provenance, corruption, concurrent append/compaction, restart, stale generations, partial publication and bounded work. Private infrastructure and authenticated ownership are host obligations; no private narrative belongs in public fixtures or logs.
