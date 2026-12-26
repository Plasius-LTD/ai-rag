# ADR0004: Conversation sources and rebuildable memory projections

Accepted 2026-12-26; Task76, parent Feature2606 / Story2681. The consuming
host inherits `harmony.actor.services.enabled`, currently disabled.

Add an optional portable `@plasius/ai-rag/conversation-memory` entry. Reuse the
root's context packing/provenance/injection guards after recall. The host injects
an authorized, private, encrypted, integrity-verifying bounded record store.
The library has no Azure, filesystem, credentials, model, game-rules or UI
dependency. Existing root exports remain unchanged.

Keep exact sources separately from extractive summaries. A complete exchange or
separate received-input/generated-response events can be archived, correlated by
request ID. Persist received input before generation when complete recovery is
required. A generated response is not proof of hearing or a verified world event.
Never pass hidden planner prompts or private reasoning into the source API.

A conditional head points to an immutable reverse catalog. Committing a pending
head is the source's logical commit. Any caller can finish its immutable receipt
before another catalog append advances, so lost acknowledgements and concurrent
retries cannot duplicate a committed source. Bounded CAS attempts fail explicitly
under contention; no background unbounded retries. Uncommitted sources/nodes can
become orphans and require host retention/erasure sweeps.

Background rebuild jobs pin a source snapshot and persist progress by CAS. Each
page verifies node ordering and raw-source digests before extracting exact UTF-16
source ranges. No paid model or unsupported fact inference occurs. Only a fully
covered snapshot publishes its projection pointer in the same atomic owner head.
Newer sources remain an uncovered recall tail. A partial/corrupt job leaves the
last good projection intact. Use a new policy version when extraction changes.

Forgetting atomically advances the generation and clears source/projection
pointers. Old writes/rebuilds cannot publish into the new generation. This is an
immediate visibility fence, not physical erasure: hosts must drain old writers,
sweep all old-generation sources/nodes/receipts/projections/jobs and local caches,
including orphan objects, and verify deletion before claiming erasure. Do not
configure undeletable WORM retention for erasable conversations.

Recall scans have explicit limits and partial status. This baseline lexical
extractive scan is not a full-catalog semantic index or a250ms cloud benchmark.
Hosts should warm bounded active-actor indexes/caches and refresh authoritative
heads; immutable caches never replace ownership or erasure checks. Archive data
is never truncated to satisfy a recall/cache budget.
