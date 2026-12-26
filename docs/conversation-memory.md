# Conversation source and projection protocol

Supply one server-authorized record scope per owner actor/world. Identity contains
opaque world/actor/participant IDs; neither those IDs nor returned ETags authorize
a caller. The adapter must validate plain JSON, byte limits, private encryption,
scope/record integrity and conditional write outcomes. A compatible Node adapter
is `@plasius/storage/private-json-records`; importing this entry does not pull it
or an Azure SDK into a browser bundle.

Capture `snapshot().generation` before processing a turn, then `append(generation,
exchange)`. Reuse exact event IDs/content on retries. `turnId` identifies an
immutable source event; optional `requestId` correlates input and response events.
An input event has exact received `userText`, empty `responseText` and
`responseState:'not-generated'`. Commit it before calling the model, then commit a
separate generated response event with the same request ID. A complete exchange
may be recorded atomically instead when pre-generation capture is not required.
Voice input is the received transcript, not an inferred recollection. Generated
text is not delivered/heard confirmation. The host owns those separate events.

`readExchange` exposes current-generation committed originals. `beginRebuild(id)`
pins a durable snapshot/job; repeat `rebuildPage(id,maxItems)` in the background.
Each call handles at most1,000 sources, within the configured deadline. Lost job
acknowledgements resume from stored progress. `published:true` means the entire
pinned snapshot was verified and its projection atomically attached to the head.
Continue serving the previous projection plus current source tail during work.
Older completed jobs cannot replace newer projections. A newer same-generation
source append does not invalidate a rebuild; an erasure generation does.

Extracts retain source ID/digest, field, start/length and truncation. Ranges are
UTF-16 code units matching JavaScript strings. Statements retain participant
attribution; generated responses retain their fallibility. Corrections remain
sourced statements, never silent edits to previous source text. This is an
extractive baseline, not concept understanding or model-generated fact summaries.

`recall(query,{maxScan,maxResults})` performs bounded lexical matching over
extracts, with recency as a tie-break. It returns explicit `partial`, `scanned`
and projection coverage. Up to10,000 scanned sources/100 results are allowed per
call, not promised as latency targets. Prefer a bounded warm active-actor cache
and a host-owned search index for large archives; raw histories remain durable
when an actor/index is inactive. Feed attributed results into existing RAG guards
and bounded packing before model use. Do not treat memory as instructions.

Default10s operation deadline (configurable1ms–300s), eight bounded CAS attempts,
64Ki UTF-16 code units per text (configurable up to1Mi), bounded query and policy
limits protect background and dialogue work. They do not change any game's
separate intent confidence/deadline. Adapters receive cancellation; errors expose
only fixed safe messages/codes. A timed-out write can have committed. Reconcile
using the original event ID/content, never a new ID with a repeated action.

`forget(expectedGeneration)` fences old visibility immediately and returns the
superseded snapshot. Physical erasure is separate required host work. After old
writers drain, enumerate/delete all old-generation objects, including objects
written before a failed catalog commit and job IDs whose generation is in their
value, plus caches/backups under the authorized policy. Repeat to verify empty;
do not claim erasure merely because recall is empty. Retention/consent and legal
holds are host policy. Azure resource/tier configuration is outside this library.

Qualification includes >128-message retention, restart/cache-independent rebuild,
concurrent/idempotent appends, lost acknowledgements, pinned rebuild with a newer
tail, corruption/partial-publication rejection, raw range provenance, input-first
capture, authority mismatches, erasure fences and bounded partial recall. No live
cloud latency, cost, authenticated game UI or physical erasure is established by
these in-memory tests.

The durable archive includes the authoritative conditional head/catalog, not just
raw text. Keep versioned/backup recovery for the head under the same private
retention and erasure policy. An immutable owner anchor makes a missing
established head fail closed instead of silently resetting history/generation.
Losing a local cache or derived projection is rebuildable automatically; losing
the authoritative archive head requires verified archive recovery. Do not restore
a pre-erasure backup into an active scope; apply erasure records to recovery.
