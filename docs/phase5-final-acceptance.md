# Phase 5 — Structured meeting memory: completion and acceptance

Phase 5 is complete when the following capabilities are present and the local acceptance checks pass.

## 5.1 Persistent queue and processing state

- Jobs and per-meeting cursors are stored in PostgreSQL.
- Only one active cursor consumer is allowed per meeting; PostgreSQL workers claim with `FOR UPDATE SKIP LOCKED`.
- Evidence-backed memory writes and cursor advancement commit atomically.

## 5.2 Cursor-based incremental processing

- Transcript finalization enqueues bounded batches after a configurable segment threshold.
- Jobs coalesce newer high-water marks while a worker is active.
- Each batch advances the cursor only after candidate validation and persistence succeed.
- A small prior-segment overlap is included for conversational continuity, but overlap segments are not re-counted as newly processed rows.

## 5.3 Provider and budget controls

- Request count, estimated input tokens and conservative estimated cost are reserved before each provider invocation.
- Failed or interrupted attempts retain their reservation.
- Provider-reported input/output token usage and derived actual cost are recorded when the API returns usage metadata.
- SDK-level retries are disabled; the persistent queue owns retry and budget accounting.

## 5.4 Idempotency, deduplication and retries

- Memory upserts use evidence-first identity: same item type + same normalized verbatim quote + overlapping quote-bearing transcript segment IDs. Title keys remain as a compatibility fallback for lifecycle updates across distinct evidence. Repeated words in different transcript segments remain distinct occurrences. Historical same-evidence duplicates can be reconciled with an idempotent dry-run/apply script.
- Retry backoff and maximum attempts are persisted on jobs.
- Worker ownership is checked again after the provider call before memory/cursor commit.
- An expired worker cannot commit after a replacement worker has reclaimed the lease.
- Provider requests remain at-least-once: a crash after provider acceptance but before database commit can repeat a billable call. Database memory writes remain idempotent.

## 5.5 Structured meeting intelligence

- Extracts topics, facts, entities, proposals, arguments, questions/open questions, decisions, events, people and action items.
- Tracks lifecycle status and decision-state transitions with supporting transcript quotes.
- Stores explicit task owners, spoken deadline text, argument stance and related-item titles without inventing missing metadata. Related titles are canonicalized to persisted item titles where the target is unambiguous; uncertain references are not guessed.

## 5.6 Evidence, speaker and timeline provenance

- Every saved item must cite real transcript segment IDs belonging to the same meeting.
- The evidence quote must be present verbatim (after Unicode NFC and whitespace/case normalization) in the cited contiguous source window.
- Speaker and audio-channel attribution are read from persisted transcript rows and are only set when all quote-bearing segments agree.
- Evidence segment IDs are narrower than optional surrounding source segment IDs.
- Quote-level timestamps use mapped word timestamps when exact word alignment is available; otherwise they fall back to the quote-bearing transcript segment bounds.
- Multi-speaker or multi-channel evidence is deliberately left unattributed rather than guessed.

## 5.7 Final reconciliation and restart recovery

- Ending a meeting queues a final job even if incremental extraction has already advanced the cursor through the latest segment.
- A final job first ingests all rows through its high-water mark, then performs a separate bounded pass over the meeting tail.
- The `final_reconciliation_done` stage flag is persisted, so a worker restart during this stage replays it safely.
- A late final transcript flush extends/reopens the same active final job or creates a later high-water job if the prior one has already completed.
- Expired processing leases are recovered; exhausted jobs become dead-lettered with the error retained.

## Local acceptance commands

From `backend`:

```powershell
.\.venv\Scripts\python.exe -m alembic upgrade head
.\.venv\Scripts\python.exe -m alembic current
.\.venv\Scripts\python.exe -m pytest -q
```

From `frontend`:

```powershell
npm run build
```

Expected schema head for this closeout is `20261222_0012`.

## Memory-quality acceptance

Run the duplicate reconciliation dry-run and inspect the target meeting before applying it:

```powershell
.\.venv\Scripts\python.exe .\scripts\reconcile_memory_duplicates.py --meeting-id <MEETING_UUID>
.\.venv\Scripts\python.exe .\scripts\reconcile_memory_duplicates.py --meeting-id <MEETING_UUID> --apply
```

The second command is opt-in and should merge only records with the same item type, same normalized evidence quote and overlapping evidence segment IDs. Run the first command again afterward; it should report zero duplicate groups. See `phase5-8-memory-quality-closeout.md`.

## Live integration acceptance

A fresh meeting should be used to verify:

1. At least one incremental job completes while the meeting is active.
2. Ending the meeting queues a final job even when the cursor is already current.
3. The final job completes its explicit tail reconciliation stage (`final_reconciliation_done=true`).
4. A sample saved memory item's evidence quote resolves to its persisted transcript segment(s), speaker/channel and evidence time.
5. A worker process stopped after claim is recovered after lease expiry, and the replacement worker completes the pending job.
6. Job/cursor request and cost accounting remain within the configured limits.

Provider billing remains at-least-once under the unavoidable provider-acceptance/database-crash window; do not claim exactly-once billing.
