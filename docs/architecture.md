# Contexa — Architecture

## Objective

Build a real-time AI meeting copilot that maintains structured, time-aware meeting memory for context recovery and grounded Q&A.

## Current session lifecycle

See `docs/session-lifecycle.md` for how one real meeting maps to one session (deferred end, resume, cleanup).

1. Manual sessions use `POST /api/meetings`. Automatic capture uses `POST /api/meetings/auto`
   when the detector has an explicit stable meeting ID; otherwise it uses the best-effort local
   continuity path.
2. Store a unique meeting ID, title, status, optional audio source and (when available) stable
   external capture key in PostgreSQL. A partial unique index prevents duplicate active sessions
   for the same stable key.
3. Connect the client to `/ws/meeting/{meeting_id}` for an active session.
4. Capture only after explicit user consent. For Chrome meetings, Electron accepts audio only from the exact tab authorized through the Contexa extension and native-messaging bridge; Chrome process loopback is disabled. Other browser processes fail closed to microphone-only capture until they have an isolated tab integration. Native meeting applications continue to use process-scoped loopback. Meeting/tab audio and the local microphone remain on separate stereo channels.
5. Stream audio chunks to the selected meeting's WebSocket.
6. Stop capture and end the session through `POST /api/meetings/{meeting_id}/end`.
7. Retrieve prior session records from `GET /api/meetings`.

## End-to-end workflow

1. After the user grants consent and enables Auto Capture, Electron detects supported meeting windows. Chrome meeting audio is captured from the user-authorized tab through the extension; native meeting apps use process-loopback, and unsupported browsers do not fall back to browser-wide capture. The physical microphone remains on a separate channel.
2. Stream captured audio to Deepgram for real-time speech-to-text. Multilingual mode uses Deepgram Nova-3 Multi (`DEEPGRAM_LANGUAGE=multi`) and optional language hints.
3. Persist finalized transcript segments with timestamps, confidence, word timing, and available speaker IDs.
4. Finalized transcript segments are accumulated into bounded incremental batches. A PostgreSQL-backed
   queue schedules extraction after the configured segment threshold; a final reconciliation job is
   queued when the meeting ends. No Groq call is made per transcript segment.
5. A cursor-based worker extracts source-grounded topics, facts, proposals, arguments, questions,
   decisions and action items, then persists validated candidates as `MemoryItem` rows.
6. Ask Contexa retrieves relevant transcript segments (keyword match plus recent context) and saved
   memory, and returns a grounded answer with validated evidence quotes (`docs/meeting-qa.md`).
7. Next: semantic retrieval, temporal catch-up, "I'm lost", contradiction handling and richer memory views.

## Technology stack

- Frontend: React + TypeScript
- Backend: Python + FastAPI
- Live communication: WebSockets
- Database: PostgreSQL + pgvector
- Schema migrations: Alembic
- Speech-to-text: Deepgram streaming Listen API
- Structured extraction: Groq OpenAI-compatible API using a configured model such as `openai/gpt-oss-120b`
- Transcription continues without Groq; structured-memory extraction requires Groq API configuration and a migrated database schema

## MVP priorities

- Timestamped, traceable meeting context
- Grounded answers with supporting evidence
- Transparent handling of missing information
- Recording consent and secure data handling
- Separate session IDs so meeting data does not get mixed across meetings

## Current limitations

Raw audio is not stored by Contexa. Interim transcript results are transient; finalized transcript segments are persisted. Structured-memory extraction is incremental and durable, but items may be incomplete or incorrect, so they retain source quotes and timestamps for review. Grounded Q&A is implemented, but retrieval is keyword-based (pgvector is installed but not yet used); temporal catch-up and "I'm lost" experiences remain Phase 6 work. Authentication and authorization are not implemented; keep the development server local. Browser per-window audio support varies; the Chrome integration uses explicitly authorized tab capture, while native desktop capture remains process-scoped.

Platform-specific meeting integrations and advanced multi-agent workflows are deferred until the core MVP works.

## Streaming transcription

The browser sends MediaRecorder WebM/Opus chunks to the Contexa WebSocket. FastAPI relays them to Deepgram's streaming Listen API. Interim results are sent to the UI but not persisted. Final segments are stored with start/end timestamps, confidence, word timestamps and speaker IDs when provided. Audio payloads are not persisted. The Deepgram API key is loaded from the repository-root `.env` and must never be sent to the browser or committed.

For multilingual speech, set `DEEPGRAM_LANGUAGE=multi`. Optional `DEEPGRAM_LANGUAGE_HINTS=en,hi` values bias detection toward those languages but do not restrict recognition to them. See [Deepgram's language prompting docs](https://developers.deepgram.com/docs/nova-3-language-prompting).

## Structured meeting memory

Structured memory is extracted from finalized transcript segments through a durable PostgreSQL queue. The transcript remains the source of truth; `MemoryItem` rows are derived, auditable records rather than replacements for the transcript.

The default workflow queues an incremental job after at least 12 unprocessed finalized segments (`MEMORY_INCREMENTAL_MIN_SEGMENTS`). Each request handles at most 20 new segments (`MEMORY_BATCH_SEGMENTS`) and includes up to 4 previous segments as context (`MEMORY_CONTEXT_OVERLAP_SEGMENTS`). This is deliberately batch-triggered, not one provider request per segment. When a meeting ends, a final job advances the same cursor to the final transcript high-water mark.

The queue is stored in `memory_extraction_jobs`; `meeting_memory_cursors` stores the per-meeting transcript cursor and conservative request/token budget reservations. One active job is allowed per meeting so incremental, final and manual triggers cannot race each other over the same cursor. PostgreSQL workers claim jobs with `FOR UPDATE SKIP LOCKED`. Worker leases are renewed while a provider request is in flight; a graceful shutdown releases its active job, and expired leases are periodically recovered after a crash.

Retries use bounded exponential backoff. Queue deduplication coalesces repeated triggers and updates the target transcript boundary of an active job. Input-token budgets are conservative estimates based on serialized UTF-8 context size; they are not provider-reported token usage. Budget reservations are committed before outbound requests so a crash cannot reset the spend guard. A failure after the provider accepts a request but before the cursor commits can cause that batch to be requested again; persisted memory writes are idempotent, but exactly-once external API billing cannot be guaranteed across that crash window.

The extractor returns schema-constrained candidates in these categories:

- Topics and facts
- Proposals and supporting/opposing arguments
- Questions and open questions
- Decisions with an evidence-supported decision state
- Action items and explicit owners
- Events, people and entities

Each persisted item includes a meeting ID, source transcript segment IDs, exact quote-bearing evidence segment IDs, start/end timestamps, an evidence quote, related entities, speaker/audio-channel attribution when unambiguous, and extraction metadata. Quote provenance is validated against every referenced segment; a candidate with any unknown source ID is rejected. Quote-level attribution comes from the segment(s) containing the quote rather than unrelated context. Memory-item upserts and cursor advancement commit atomically; provider delivery remains at-least-once across a crash before the database commit.

`GET /api/memory/status` reports provider configuration, schema readiness, queue readiness and budget limits. `GET /api/meetings/{meeting_id}/memory/status` reports the latest job, cursor and budget usage. `POST /api/meetings/{meeting_id}/memory/extract` enqueues an asynchronous manual/final job and returns HTTP 202; it no longer holds the request open while Groq runs. The worker only makes provider calls when a key is configured. Queued jobs remain persisted if the provider key is absent, but are not processed until configuration is restored and FastAPI is restarted.

The default compatible API endpoint is `https://api.groq.com/openai/v1`, with `openai/gpt-oss-120b` as the example model. The API key stays on the backend. Transcript text is sent to the configured provider only when this feature is enabled; raw audio is not stored or sent to the memory extractor.

See [structured-memory.md](structured-memory.md) for configuration and [phase5-memory-architecture.md](phase5-memory-architecture.md) for the queue lifecycle, recovery semantics and next Phase 5 work.
