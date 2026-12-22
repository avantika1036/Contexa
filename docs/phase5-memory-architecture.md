# Phase 5 — Real-time structured meeting memory

The transcript remains the source of truth. Structured memory is derived only from finalized transcript segments and remains auditable back to the exact evidence-bearing segment(s).

## Subphase status and completion criteria

| Subphase | Scope | Implementation status | Remaining verification |
|---|---|---|---|
| 5.1 | PostgreSQL job queue and processing state | Implemented; validated against the user's PostgreSQL-backed meeting test | Repeatable restart test with a pending job |
| 5.2 | Cursor-based incremental transcript processing | Implemented: high-water targets, bounded batches, overlap context, trigger coalescing and late-final-segment enqueue | PostgreSQL concurrency and long-meeting stress tests |
| 5.3 | Groq extraction with token and cost budgets | Implemented: request/input/output caps, pre-call USD reservations, and provider usage capture | Compare estimated versus reported usage and exercise near-limit cases against the configured Groq account |
| 5.4 | Idempotency, deduplication and retries | Implemented: evidence-first identity with title-key fallback, duplicate-row reconciliation, bounded retries, leases, and atomic memory/cursor commit | User database dry-run/apply of the 21-segment acceptance meeting; broader PostgreSQL crash/retry stress testing remains deployment validation |
| 5.5 | Topics, decisions, proposals, arguments, questions and action items | Supported by schema-constrained extraction and typed memory records | Improve repeated-topic/entity normalization, task deadlines and lifecycle updates using real meetings |
| 5.6 | Evidence quotes, speaker attribution and timestamps | Implemented: strict source-ID validation, quote-bearing segment IDs, quote-specific speaker/channel attribution and time ranges | Evaluate diarization and quote quality across multilingual and overlapping speech |
| 5.7 | Meeting-end extraction, reconciliation and restart recovery | Final jobs, late-segment triggers, lease recovery and final cursor reconciliation implemented; live 21-segment meeting reached `succeeded` with `final_reconciliation_done=true` | Repeat a worker restart while a separate job is pending/processing and test late transcript flushes on PostgreSQL |
| 5.8 | Memory identity and relationship quality closeout | Evidence-first duplicate upserts, historical duplicate merge, lifecycle-history preservation and canonical related-title resolution implemented and covered by regression tests | Apply the dry-run-reviewed duplicate reconciliation to the user's existing PostgreSQL meeting |

A status of "implemented" describes code and automated-test coverage; it does not imply every production or multi-instance scenario has been load-tested.

## Persistence model

- `transcript_segments` stores finalized transcript text, word timestamps, speaker IDs and audio channel.
- `memory_items` stores derived topics, facts, proposals, arguments, questions, decisions, action items, events, people and entities. Same-evidence identity is defined by item type, normalized verbatim quote and overlapping quote-bearing segment IDs; a title key remains a fallback for lifecycle updates across new evidence.
- `memory_items.source_segment_ids` stores the segments supporting the broader memory item.
- `memory_items.evidence_segment_ids` stores the smallest contiguous segment window containing the verbatim evidence quote.
- `memory_items.speaker_id` and `memory_items.audio_channel` describe the quote-bearing segment(s) when attribution is unambiguous.
- `meeting_memory_cursors` stores the last successfully processed `(created_at, segment_id)` tuple, request/input-token reservations, estimated USD reservations, and provider-reported token/cost totals.
- `memory_extraction_jobs` stores durable work items with trigger type, unique dedupe key, high-water target, retry state, availability time, lease metadata, and per-job estimated/actual usage counters.

Migration `20261220_0008` adds the queue and cursor. Migration `20261221_0009` adds exact quote-bearing segment IDs and audio-channel provenance to memory items. Migration `20261221_0010` adds usage and estimated-cost accounting. All migrations are additive; they do not replace or delete meeting/transcript content.


## Memory identity and relation quality

Title text is not sufficient identity for a memory: a structured-output model may use different concise titles for the same statement. The upsert therefore checks same-type rows for an identical normalized evidence quote and overlapping quote-bearing segment IDs before inserting. This makes title variation idempotent without collapsing the same words when they occur in a separate transcript segment. The title hash remains available to recognize a previously tracked item when later evidence advances its lifecycle.

The cleanup helper merges historical rows that meet the same strict evidence identity, retaining their evidence/source segment sets, attribution, lifecycle history, confidence and task metadata. Related-title aliases are redirected to the surviving canonical title. Entity-based resolution is used only if one target record declares the referenced entity; ambiguous relations remain unresolved rather than guessed. See `phase5-8-memory-quality-closeout.md` for the dry-run/apply procedure.

## Trigger and batching policy

1. Each finalized transcript segment is persisted first.
2. The backend counts unprocessed finalized segments after the per-meeting cursor.
3. Once the configured threshold is reached (12 by default), one incremental job is enqueued or the active job's high-water target is advanced.
4. The worker processes up to 20 new segments by default, with up to 4 prior segments as context. A conservative UTF-8 byte-based estimate trims the batch to the per-request input budget.
5. When a meeting ends, a final reconciliation trigger is coalesced into the active job or creates a final job through the latest saved transcript segment.
6. Manual extraction uses the same durable queue; it does not bypass the worker or call Groq inside the HTTP request.

Only one active job per meeting is allowed. The PostgreSQL partial unique index and `FOR UPDATE SKIP LOCKED` protect job creation/claims. A concurrent enqueue collision re-reads and coalesces its latest transcript high-water mark and trigger priority into the winning active job.

## Worker lifecycle and recovery

- Jobs are claimed in a short database transaction. The worker renews its lease while a provider request is in flight.
- A worker verifies that it still owns the lease before persisting a provider response.
- Memory-item upserts and cursor advancement commit in the same transaction. A database failure cannot leave the memory rows committed while the cursor remains behind, or advance the cursor without its memory rows.
- Graceful shutdown releases the current claim to `queued` without increasing the retry count.
- After a crash, expired leases are periodically recovered and requeued. Retries use bounded exponential backoff and stop at the configured maximum.
- If the provider key is absent, the worker does not make a request and leaves queued work durable for later configuration.

## Cost and token guardrails

- Per-meeting request, estimated input-token, and estimated USD ceilings live on `meeting_memory_cursors`.
- Each provider request reserves its estimated input cost plus the full configured output-token cap before the outbound call. A crash or retry cannot reset the local counters.
- Input estimation includes the system prompt, transcript JSON, request framing, and a safety margin; it remains an estimate rather than a provider tokenizer.
- Output tokens are capped independently.
- When provider usage metadata is returned, actual input/output token counts and a list-price cost estimate are recorded separately. The pre-call reservation remains the enforced ceiling.
- A failed request may consume a reservation even if the provider ultimately did not charge it. This is intentionally conservative.
- Default rates are for Groq `openai/gpt-oss-120b` and are configurable. They are not invoices and do not account for free credits, cached-token terms, taxes, or account-specific pricing.

## Evidence and memory quality

- Any candidate containing a source segment ID outside the supplied context is rejected rather than silently accepting a partial source list.
- The verbatim evidence quote must occur in the referenced segments. Quotes spanning adjacent transcript segments retain both evidence IDs.
- Speaker and audio-channel attribution are derived from the segment(s) containing the evidence quote, not unrelated context segments. Mixed/unknown attribution is stored as `NULL` rather than guessed.
- Broader source segments and the item's overall start/end range remain available for context and navigation.
- Decision state only advances when newer evidence supports it; stale extraction cannot regress a decision from decided to an earlier state.

## Delivery guarantee

The queue provides durable, deduplicated, at-least-once provider delivery. The memory-item upsert and cursor update are atomic in PostgreSQL. There is still an unavoidable external crash window where a provider may have accepted and billed a request but the worker dies before the database transaction commits; on retry, the same provider request may be sent again. Exactly-once external API billing requires provider-supported idempotency keys.

## Verification boundary

The current isolated automated suite covers queue batching, coalescing, cursor advancement, retries, stale-lease recovery, request/token/cost budgets, provider-usage metadata, ownership checks, idempotent memory writes, quote validation and atomic persistence. The isolated test run passed 129 backend tests. Migrations through `20261221_0010` were exercised on SQLite and Alembic reported no schema drift. The user's PostgreSQL meeting test already demonstrated one successful incremental job followed by a successful final job; an actual restart while work is pending still needs to be explicitly exercised.

Phase 6 should begin only after pending-job restart recovery and representative live-meeting quality checks pass.


## Provider usage and cost guardrails

Each extraction request reserves its estimated input cost plus the configured maximum output-token cost before contacting the provider. Reservations count against the per-meeting dollar ceiling even if the worker crashes or the provider request fails; this is intentionally conservative and prevents retries from bypassing the spend limit. The estimate includes the system prompt, transcript JSON, request framing, and the full configured output cap.

When the provider returns usage metadata, Contexa also records actual input/output token counts and a list-price cost estimate. Actual usage is diagnostic; the pre-call reservation remains the enforced guardrail. The default rates correspond to Groq `openai/gpt-oss-120b` public list pricing and should be overridden in `.env` when changing model/provider or when rates change. These are estimates, not invoices; free-tier credits, cached-token billing, taxes, and account-specific terms may differ.

## Final Phase 5 verification

- Backend test suite: 152 passed, 1 non-blocking deprecation warning.
- Alembic schema head: 20261222_0012.
- Live PostgreSQL acceptance: 21 transcript segments processed.
- Final memory extraction: succeeded.
- Final reconciliation: completed.
- Canonical memories after duplicate consolidation: 8.
- Evidence and source references: all valid.
- Related-item references: all 5 resolved.

The live acceptance meeting passed memory extraction and
database integrity checks. Production multi-worker stress testing
and additional deployment-level recovery testing remain part
of production hardening.