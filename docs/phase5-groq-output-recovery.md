# Phase 5 Groq structured-output recovery

## Why this patch is needed

Groq returned `json_validate_failed` with `max completion tokens reached before generating a valid document`.
Contexa was configured with `MEMORY_MAX_OUTPUT_TOKENS=1600`. For GPT-OSS on Groq's Responses API,
`max_output_tokens` includes reasoning tokens as well as the visible structured JSON. The old allowance
was too small for the extraction prompt and the evidence-rich schema.

## Changes

- Default output allowance raised to 4096 tokens (configurable, bounded to 8192).
- Groq GPT-OSS requests explicitly use `reasoning.effort=low`; non-Groq providers are unchanged.
- Extraction instructions cap each response at eight distinct high-value memory items.
- A structured-output truncation is detected and the next persisted retry halves the new-segment batch
  and overlap window. The same durable request/token/cost reservation path is used for every retry.
- A non-truncation structured-schema rejection is terminal instead of spending remaining retries on the same
  deterministic 400 response.
- Memory status exposes `max_output_tokens` and `reasoning_effort` for runtime verification.
- Estimated cost reservation uses the same output-token cap sent to the provider.

## Apply

1. Stop the Contexa backend.
2. Extract this overlay into the repository root.
3. Update only the existing `MEMORY_MAX_OUTPUT_TOKENS` line in the repository-root `.env` to `4096`.
   Do not replace the `.env` file or share its secrets.
4. Restart the backend and verify `/api/memory/status` reports `max_output_tokens: 4096` and
   `reasoning_effort: low`.
5. Requeue the existing meeting using `POST /api/meetings/{meeting_id}/memory/extract`, or create a
   fresh test meeting. The failed previous attempt did not advance the transcript cursor or save memory
   records; its reserved request/cost budget remains charged conservatively.

No database migration is required. Provider requests remain at-least-once; persisted memory writes and
cursor advancement remain transactionally idempotent.
