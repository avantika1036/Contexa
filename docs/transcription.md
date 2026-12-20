# Transcription: configuration, accuracy and provider choice

## Language settings (Deepgram)

Contexa streams to Deepgram Nova-3. Set these in the repository-root `.env`, then restart Contexa.

| Your meetings | Use |
|---|---|
| English only (any accent) | `DEEPGRAM_LANGUAGE=en` |
| English mixed with Hindi (Hinglish) | `DEEPGRAM_LANGUAGE=multi` and `DEEPGRAM_LANGUAGE_HINTS=en,hi` |
| English plus another language you actually speak | `DEEPGRAM_LANGUAGE=multi` and hint only those languages |

**Why this matters.** `DEEPGRAM_LANGUAGE=multi` transcribes 55 languages, including Telugu, and
when no hints are given it auto-detects the language. Accented English can then be detected as
another language and written in that language's script (English words in Telugu script, for
example). Hints bias detection toward the languages you expect. Contexa logs a warning when
`multi` is used without hints. (A Windows terminal showing text like `α░╣α░╛α░»α▒ì` is Telugu
displayed with the wrong console encoding; the stored text is fine.)

## Names and terms

`DEEPGRAM_KEYTERMS=Avanti Kapadia,Contexa,Kubernetes` boosts recognition of names and jargon
(Nova-3 keyterm prompting). Use correct capitalization for proper nouns, keep to the 20-50 terms
that matter (Contexa caps the list at 50), and do not add very common words. Spellings must match
what you want to see in the transcript.

## Latency and audio loss

Delayed and incomplete transcripts had a cause inside Contexa: audio was pulled one 100 ms frame
per `setInterval` tick, and on Windows that tick really fires about every 109 ms. The microphone
backlog therefore grew about 9% faster than it was consumed, until the 3-second cap was hit,
after which audio was dropped. Capture now paces frames against a monotonic clock
(`desktop/frame-pacer.mjs`) and logs `mic_backlog_ms` and `mic_dropped_ms` in the
"Audio channel activity" line. Healthy values: backlog under about 300 ms and dropped 0 ms.

## Deepgram or Sarvam?

Checked against the providers' documentation in October 2026; these change, so recheck before
committing to a switch.

| Contexa needs | Deepgram Nova-3 | Sarvam Saaras |
|---|---|---|
| Streaming with speaker labels (diarization) | Yes (used today) | No. Diarization is batch-only; the streaming API returns none |
| Two-channel input (meeting audio + you) | Yes, multichannel | Realtime API is mono only (beta access required) |
| Word-level timestamps | Yes | Not supported (chunk-level only) |
| Streaming audio format | linear16 at the capture rate | PCM/WAV at 16 kHz or 8 kHz only |
| Indian languages | Hindi and Telugu among 55 via `multi`; `hi` as a monolingual model | 22 Indian languages plus English, with code-mixed output modes |
| Price | See Deepgram plan | Published at ₹30 per hour of audio (₹45 with diarization, batch) |

**Recommendation:** keep Deepgram as the main provider. Contexa's features (who proposed what,
separate "you" and remote channels, word-level evidence) depend on diarization and two channels,
which Sarvam's streaming API does not offer. Fix the language configuration first; that is the
cause of the wrong-script output. If, after that, transcription of Indian languages or heavy
code-mixing is still not good enough, add Sarvam as an optional provider for the **microphone
channel only** (you are one speaker, so diarization is not needed) and keep Deepgram for the
meeting-audio channel. Measure first: record the same 3-5 minute meeting segments and compare
word accuracy and delay for both before building a provider switch.


## Phase 4 implementation notes

Contexa uses one Deepgram streaming connection per active audio stream. Final provider results
are split into continuous speaker runs using word-level speaker labels. One-word speaker turns
are preserved by default because short acknowledgements can be genuine turns; optional
`min_run_words` smoothing is available to tests/callers but must not be enabled globally without
reviewing real multi-speaker examples. A speaker label is a diarization hypothesis, not a verified
real-world identity.

For split-source stereo streams, `audio_channel=0` identifies meeting-side audio and
`audio_channel=1` identifies the local microphone. The UI labels channel 1 as "You · microphone"
and labels channel 0 using a Contexa meeting-scoped speaker ID. Deepgram's raw speaker numbers
are stream-local, so Contexa normalizes them within each stream and starts a new ID range after
a transcription stream restart. This avoids accidentally reusing a number for a different
speaker after reconnect; it does not claim to recognize the same human across stream epochs.
The dedicated local-microphone channel uses its source label rather than a separate diarization
identity. If the provider does not return a valid channel index, Contexa keeps the source as
unknown instead of guessing.

Segment and word-level timestamps use the same meeting-relative clock. Contexa maps provider
word offsets through the VAD-gap timeline and the resumed-session offset before persisting
them. This keeps word evidence aligned with transcript segment times across silence suppression
and audio-stream restarts.

The capture panel exposes Electron's forwarded/silence-suppressed frame counts, queue backlog,
and dropped milliseconds for the microphone and meeting channels. The Transcript tab also shows
content-free Deepgram result diagnostics (estimated result latency, chunks/bytes received, word
and speaker counts, and restored silence gaps). These measurements help locate buffering and
provider-delay problems; they are not a substitute for measured word error rate or ground-truth
speaker attribution. Both browser and desktop clients send sequence metadata with audio chunks.
A sequence gap is reported as an estimated missing-chunk count/duration and inserted into the
meeting timeline so later timestamps do not silently drift. The estimate is diagnostic; missing
audio cannot be recreated.

Word timestamps are validated against their saved segment and ordering. Invalid times are flagged
in the transcript rather than silently clamped. Similar, time-overlapping transcript text detected
on the microphone and meeting channels receives a **possible mic/meeting echo** review flag. This
is not proof of echo: genuine overlapping speech or repetition can produce the same pattern, so
neither transcript is automatically deleted. The flag is derived again when saved transcripts
are reloaded, rather than stored as a permanent assertion. Raw transcript text is not written to
diagnostic log lines.


## Phase 4 closeout: loss versus privacy suppression

The desktop audio queues now report three different conditions instead of combining them
into one misleading "dropped" value:

- **Queue overflow** means captured samples were discarded to stay within the bounded queue.
  Microphone and meeting-side overflow are tracked independently.
- **Privacy-suppressed microphone samples** are samples intentionally discarded while the
  meeting mute state is muted or cannot be verified. They are not classified as audio loss.
- **Missing transport chunks** are whole frames that were sequenced by the capture client but
  not accepted by the backend/provider path. Their estimated duration is inserted into the
  meeting timeline so later transcript timestamps do not drift. Missing speech is not recreated.

The backend commits a frame to the transcription timeline only after the Deepgram WebSocket
accepts the send. Timeline reads and successful sends share a short async lock, preventing a
transcript result from observing a frame that was subsequently rejected. A failed send is
counted, and the next successful client sequence exposes the missing interval.

Detailed counters remain inside the collapsed **Audio diagnostics** and **Transcription
diagnostics** panels. The default capture view shows source availability and capture state,
not engineering counters.


## Phase 5.1: persistent structured-memory processing

Structured meeting memory is now queued in PostgreSQL. `memory_extraction_jobs` stores durable work state, retry attempts, leases, idempotency keys, target transcript high-water marks and request/token estimates. `meeting_memory_cursors` stores the last successfully processed transcript segment and the per-meeting cost budget. The transcript remains the source of truth; a cursor advances only after candidates have been validated and their evidence-backed memory items have been upserted.

When incremental extraction is enabled, Contexa queues work after a configurable batch of finalized transcript segments (12 by default), rather than making a provider request for every segment. Each request includes a small overlap from the preceding batch so decisions and topics can retain context. A final job is queued after the meeting ends to process the remaining transcript. PostgreSQL workers claim jobs with `FOR UPDATE SKIP LOCKED`; expired processing leases are recovered at startup. Failed jobs use bounded exponential backoff and become terminal after the configured attempt limit.

The default budgets are 24 provider requests and 60,000 estimated input tokens per meeting, with a 6,000-token estimated input limit per request and 1,600 output tokens. Input token values are estimated from serialized context size (roughly four characters per token); they are conservative cost guards, not exact provider billing measurements. A reservation is recorded before the outbound call so a process crash cannot silently reset the budget. Provider retries may consume additional reservations.

Useful settings in the repository-root `.env` are `MEMORY_INCREMENTAL_ENABLED`, `MEMORY_INCREMENTAL_MIN_SEGMENTS`, `MEMORY_BATCH_SEGMENTS`, `MEMORY_CONTEXT_OVERLAP_SEGMENTS`, `MEMORY_MAX_REQUESTS_PER_MEETING`, `MEMORY_MAX_ESTIMATED_TOKENS_PER_MEETING`, `MEMORY_MAX_ESTIMATED_TOKENS_PER_REQUEST`, `MEMORY_JOB_MAX_ATTEMPTS`, `MEMORY_JOB_LEASE_SECONDS` and `MEMORY_WORKER_ENABLED`. After updating, run `python -m alembic upgrade head` from `backend`. No database reset is required.
