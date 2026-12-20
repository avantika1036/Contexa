# Phase 5 — Real-time structured meeting memory

## Current implementation boundary: Phase 5.1 + initial 5.2

The transcript is the immutable source of truth. Structured records are derived from finalized transcript segments and must retain evidence references to the exact source segments. Interim Deepgram hypotheses are never sent to the memory extractor.

### Persistence model

- `transcript_segments`: finalized transcript, word timestamps, available speaker IDs and audio channel.
- `memory_items`: validated structured facts, topics, proposals, arguments, questions, decisions, action items, events, people and entities.
- `meeting_memory_cursors`: last successfully processed `(created_at, segment_id)` tuple and conservative per-meeting request/input-token reservations.
- `memory_extraction_jobs`: durable work items with trigger type, unique dedupe key, high-water target, retry state, availability time, lease metadata and counters.

No new table duplicates transcript or memory-item content. Job and cursor rows cascade with their parent meeting and are explicitly deleted when a meeting is discarded or merged.

### Trigger and batching policy

1. Each finalized transcript segment is persisted first.
2. The backend checks the number of unprocessed finalized segments after the cursor.
3. Once the configured threshold is reached (12 by default), one incremental job is enqueued or the current active job's target boundary is advanced.
4. The worker processes up to 20 new segments by default, with up to 4 previous segments as context. A conservative UTF-8 byte-based estimate trims the batch to the per-request input budget.
5. When a meeting ends, a final reconciliation trigger is coalesced into the existing job or creates a final job through the final transcript high-water mark.
6. Manual extraction uses the same durable queue; it does not bypass the worker or call Groq inside the HTTP request.

This deliberately avoids one Groq request per transcript segment. There is one active job per meeting, regardless of whether it was triggered incrementally, at meeting end or manually, so separate triggers cannot race over the same cursor.

### Worker lifecycle and recovery

- Jobs are claimed in a short database transaction with `FOR UPDATE SKIP LOCKED`.
- The job row stores `locked_by` and `locked_at`; the worker renews its lease while a provider request is in flight.
- Graceful shutdown releases the worker's current claim to `queued` without incrementing retry count.
- After a crash, expired leases are periodically recovered and requeued; retry attempts use bounded exponential backoff and stop at the configured maximum.
- If the provider key is absent, the worker does not make a request and leaves queued work durable for later configuration.
- The memory candidate save occurs before cursor advancement. Candidate evidence is checked against the supplied context and `MemoryItem` writes are deduplicated by meeting/category/normalized title.

### Cost and token guardrails

- Per-meeting request and estimated input-token caps live on `meeting_memory_cursors`.
- Each provider request reserves budget in PostgreSQL before making the outbound request; a crash cannot reset the local counter.
- Input estimate is a conservative serialized UTF-8 byte proxy, not a tokenizer or provider-reported usage number.
- Output tokens are capped independently.
- A failed request may consume a reservation even if the provider ultimately did not charge it. This is intentionally conservative.

### Delivery guarantee

The queue provides durable, deduplicated, at-least-once processing. There is an unavoidable crash window where a provider may have accepted and billed a request but the worker dies before persisting candidates and advancing the cursor. On retry, the same batch can be sent again. The idempotent `MemoryItem` upsert prevents duplicate persisted records, but the system cannot promise exactly-once external API billing without provider-supported idempotency keys.

## Phase 5 work remaining

### 5.2 — Incremental processing hardening

- Run multi-meeting and long-meeting concurrency tests on PostgreSQL, not only SQLite.
- Measure actual extraction quality and provider-reported token usage with a small controlled real meeting.
- Tune batch threshold, overlap and budget values from observed latency/cost.
- Add explicit per-job cancellation and operator retry/dead-letter controls if needed.

### 5.3 — Extraction quality and live memory updates

- Reconcile repeated topics and evolving decisions across adjacent batches.
- Avoid replacing stronger evidence with weaker later candidates.
- Preserve language, speaker, channel and temporal provenance.
- Improve entity normalization and explicit owner/deadline extraction.
- Surface incremental memory changes in the UI without excessive polling.

### 5.4 — Final extraction and reconciliation

- Ensure final processing runs after all final Deepgram segments have flushed.
- Reconcile items across all earlier batches and late transcript segments.
- Keep a clear distinction between proposed, tentative and decided outcomes.
- Verify restart recovery from a terminated worker during a real or mocked provider call.

Phase 6 can then build retrieval, temporal catch-up and missed-context recovery on top of the evidence-backed `MemoryItem` and transcript layers.
