# Structured meeting memory

## How it works

1. Deepgram Nova-3 Multi streams interim and finalized transcript segments to the browser and backend.
2. Final transcript segments are persisted to PostgreSQL before memory processing. Interim results are not sent to the memory extractor.
3. When at least `MEMORY_INCREMENTAL_MIN_SEGMENTS` unprocessed finalized segments accumulate (12 by default), Contexa enqueues or coalesces one incremental job. It does not make a Groq request for every transcript segment.
4. A persistent worker processes bounded batches using a per-meeting cursor. Each request includes up to `MEMORY_BATCH_SEGMENTS` new segments (20 by default) plus up to `MEMORY_CONTEXT_OVERLAP_SEGMENTS` previous segments (4 by default) for continuity.
5. When the meeting ends, Contexa enqueues a final reconciliation job that advances the same cursor through the final saved transcript range.
6. A schema-constrained model extracts topics, facts, entities, proposals, arguments, questions, open questions, decisions, action items, events and explicitly named people.
7. Each candidate must cite supplied transcript segment IDs and a verbatim evidence quote. Candidates with any unknown source ID, or whose quote is absent from the referenced segments, are rejected.
8. Candidates are upserted by meeting, category and normalized title. Repeated items merge source segment IDs and time ranges; decision state only advances when supported by evidence.
9. Saved memory items are returned to the frontend and are also available through REST. The original transcript remains the source of truth.

## Configuration

Preferred configuration for Groq is in the repository-root `.env` file. Never commit the actual `.env` file or expose the API key to frontend code.

```dotenv
GROQ_API_KEY=your_groq_api_key
GROQ_BASE_URL=https://api.groq.com/openai/v1
MEMORY_MODEL=openai/gpt-oss-120b

# Live incremental batches and final meeting-end reconciliation
MEMORY_INCREMENTAL_ENABLED=true
MEMORY_INCREMENTAL_MIN_SEGMENTS=12
MEMORY_BATCH_SEGMENTS=20
MEMORY_CONTEXT_OVERLAP_SEGMENTS=4
MEMORY_AUTO_EXTRACT_ON_END=true

# Per-meeting spend guardrails (input tokens are conservative estimates)
MEMORY_MAX_REQUESTS_PER_MEETING=24
MEMORY_MAX_ESTIMATED_TOKENS_PER_MEETING=60000
MEMORY_MAX_ESTIMATED_TOKENS_PER_REQUEST=6000
MEMORY_MAX_OUTPUT_TOKENS=1600

# Persistent worker behavior
MEMORY_JOB_MAX_ATTEMPTS=4
MEMORY_JOB_LEASE_SECONDS=180
MEMORY_WORKER_POLL_SECONDS=2.0
MEMORY_WORKER_ENABLED=true

# Legacy compatibility only; does not enable per-segment extraction
MEMORY_AUTO_EXTRACT=false
```

- Set `MEMORY_INCREMENTAL_ENABLED=false` to disable live batch extraction.
- Set `MEMORY_AUTO_EXTRACT_ON_END=false` to disable the final meeting-end reconciliation pass.
- Set both to `false` for manual-only mode. The Memory panel's explicit extraction action still enqueues a durable job.
- Set `MEMORY_WORKER_ENABLED=false` only when deliberately running an external worker; queued jobs remain persisted.
- Increasing batch sizes or budgets can increase provider usage. Token counts are estimates, not actual provider usage values.

The previous `XAI_API_KEY` and `XAI_BASE_URL` names remain supported for compatibility. If using those names with a Groq key, set `XAI_BASE_URL=https://api.groq.com/openai/v1`. When `GROQ_API_KEY` is configured, it takes precedence over the compatibility aliases.

This is separate from `DEEPGRAM_API_KEY`, which is used for speech-to-text. Groq usage is subject to the current account's rate limits and billing rules; check the provider account before processing long meetings.

For multilingual transcription, set:

```dotenv
DEEPGRAM_MODEL=nova-3
DEEPGRAM_LANGUAGE=multi
# Optional hints; blank means no language bias
DEEPGRAM_LANGUAGE_HINTS=en,hi
```

Language hints bias language detection and do not restrict the model to those languages.

## Persistent queue and cursor

Phase 5.1 adds two tables through Alembic revision `20261220_0008`. Revision `20261221_0009` adds quote-level evidence provenance to `memory_items`:

- `memory_extraction_jobs` stores job type, status, dedupe key, transcript high-water mark, retry count, lease owner, next eligible time, and processing/budget counters.
- `meeting_memory_cursors` stores the last successfully processed transcript segment and per-meeting request/token reservations.
- `memory_items.evidence_segment_ids` identifies the exact transcript segment(s) containing the evidence quote; `memory_items.audio_channel` preserves local-microphone versus meeting-audio attribution when unambiguous.

Only one active job per meeting is permitted. Repeated incremental, final or manual triggers are coalesced into that job and its target boundary is advanced. The queue uses a PostgreSQL partial unique index and `FOR UPDATE SKIP LOCKED` to protect claims. The default app lifespan starts one worker task per FastAPI process.

A job commits validated memory-item upserts and cursor advancement in the same database transaction. A database failure cannot leave the candidate rows committed while the cursor remains behind, or advance the cursor without its memory rows. The outbound provider request remains at-least-once across a crash after provider acceptance but before that transaction commits; a retry can therefore repeat an externally billed request.

Jobs reserve their estimated input budget before a provider request. This is conservative: a request that fails after reservation still consumes the local budget counter. The estimate uses serialized UTF-8 context size as a proxy and is not an exact tokenizer result. Output tokens are capped separately.

Leases are renewed while a worker is processing a job. On graceful API shutdown, the claimed job is returned to the queue. After a crash, another worker periodically requeues expired leases; retries use bounded exponential backoff and jobs become `dead` after `MEMORY_JOB_MAX_ATTEMPTS` attempts. If `GROQ_API_KEY` is missing, jobs stay queued and the worker does not call the provider.

## Database migration

From `backend/`, inspect the current revision:

```powershell
python -m alembic current
```

Apply additive migrations:

```powershell
python -m alembic upgrade head
```

Do not drop the PostgreSQL volume, delete meeting data, or stamp an existing database to head to bypass missing migrations. If the database has an unknown or partially migrated history, inspect the revision first and resolve it without resetting the data.

## API endpoints

- `GET /api/memory/status` reports provider configuration, queue/schema readiness, extraction timing and budget limits.
- `GET /api/meetings/{meeting_id}/memory` returns saved items for one meeting.
- `GET /api/meetings/{meeting_id}/memory?item_type=decision` filters by category.
- `GET /api/meetings/{meeting_id}/memory/status` reports the latest durable job, processing state, cursor and budget usage.
- `POST /api/meetings/{meeting_id}/memory/extract` enqueues an asynchronous extraction request and returns HTTP `202` with a job ID; poll the status endpoint for completion.

## Memory types and decision progression

Derived memory item types are `fact`, `topic`, `entity`, `proposal`, `argument`, `question`, `open_question`, `decision`, `action_item`, `event` and `person`. The literal transcript remains in `transcript_segments`.

Decision records have a separate `decision_state`: `proposed` → `discussing` → `tentative` → `decided`. State only advances when supported by evidence and never regresses because a stale extraction is processed. The extractor should preserve the language(s) used in the transcript evidence rather than translating everything to English.

## Operational limitations

- Extracted candidates can be wrong or incomplete. Source quotes and timestamps make them auditable but do not guarantee correctness.
- The cursor and queue are persistent, but provider delivery is at-least-once across a crash between provider acceptance and database commit. Idempotent persistence prevents duplicate `MemoryItem` records; it cannot guarantee zero duplicate external API charges in that edge case.
- Input-token budgeting is approximate and conservative. It does not replace provider-reported usage or account-level billing controls.
- The worker is designed around one active job per meeting, with PostgreSQL-safe claims for multiple workers. Production multi-instance load testing is still part of Phase 7.
- Grounded Q&A remains keyword-based; pgvector retrieval and catch-up narratives are Phase 6 work.

See [phase5-memory-architecture.md](phase5-memory-architecture.md) for the implementation decisions and remaining Phase 5 milestones.
