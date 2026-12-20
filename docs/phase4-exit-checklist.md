# Phase 4 exit checklist — transcription and speaker intelligence

**Status: Implementation complete for the MVP baseline.** The user has validated the
current capture/transcription flow in a real Google Meet session. Broader multi-provider
accuracy evaluation remains part of Phase 7 production validation.

## Completed capabilities

- Final Deepgram results are split into single-speaker runs when word-level diarization
  labels change. One-word turns are preserved by default.
- Word timestamps are mapped to the meeting-relative clock, including VAD-suppressed
  intervals, missing transport frames and resumed capture offsets.
- Split-source stereo capture preserves channel 0 as meeting-side audio and channel 1 as
  the local microphone. Unknown/mono sources are not guessed.
- Provider speaker labels are normalized into meeting-scoped Contexa IDs. A new stream
  after reconnect receives new IDs rather than implying an unverified human identity match.
- Word timestamps are validated against segment bounds and ordering. Invalid values are
  flagged rather than silently rewritten.
- Cross-channel, time-overlapping duplicate phrases can be marked as possible echo/bleed.
  These are review warnings only; Contexa does not delete transcript evidence automatically.
- Sequence gaps, provider send failures, result latency, channel-specific queue overflow,
  and privacy-gated microphone buffers are measured separately.
- Detailed technical metrics are available in collapsed diagnostics panels, keeping the
  default capture view focused on source connection and capture state.
- Backend and desktop regression tests cover speaker runs, speaker-ID epochs, timestamp
  mapping, sequence-gap compensation, queue overflow, and privacy suppression.

## Explicit boundaries

- A Deepgram speaker label is a diarization hypothesis, not a verified real-world identity.
  Contexa does not claim to recognize a person by name or guarantee that one person keeps
  the same ID across a restarted provider stream.
- Cross-channel text similarity is not proof of acoustic echo. Genuine repetition and
  overlapping speech can also match, so neither channel is automatically suppressed.
- A detected missing audio interval is estimated and represented in the timeline. Audio
  that was never captured or accepted cannot be reconstructed.
- Zoom Workplace Desktop mute state remains `not_tracked` under the Phase 3 decision.
  The local microphone remains captured for the authorized Contexa session in that case.
- User validation currently covers Google Meet. Zoom, Teams and Webex diarization quality,
  different microphones/headsets, and longer sessions still need the Phase 7 provider matrix.

## Phase 5 handoff requirements

Phase 5 may consume the transcript and its source metadata, but must preserve these rules:

1. Treat `audio_channel` as the reliable source distinction where supplied.
2. Treat `speaker_id` as a meeting-scoped diarization label, not a person identity.
3. Retain word timestamps and transcript segment IDs as evidence coordinates.
4. Treat `possible_cross_channel_echo` as a quality warning and avoid double-counting it
   as independent corroboration. Do not discard the source transcript automatically.
5. Preserve gaps and timestamp-quality flags; never invent words for missing audio.
