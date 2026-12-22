# Phase 5.5 — structured memory lifecycle

This slice extends transcript-grounded memory items with a durable lifecycle and
explicit relations between memory records.

## Added fields

- `due_date_text`: an explicitly spoken action-item deadline, retained verbatim.
  Relative phrases are not converted into calendar dates.
- `stance`: `supporting`, `opposing`, or `neutral` for argument items.
- `related_item_titles`: meeting-local titles of explicitly related memory items.
- `lifecycle_history`: up to 50 evidence-backed changes to `status` and
  `decision_state`. Each event stores its quote, exact transcript segment IDs,
  speaker, audio channel, timestamps and confidence.

## Lifecycle behavior

- Proposal and decision statuses may advance from proposed/in-progress to
  accepted or rejected. Later terminal outcomes can supersede earlier terminal
  outcomes, with both transitions retained in history.
- Questions may advance from open to resolved.
- Action items may advance from active/open to completed.
- Stale overlapping candidates cannot regress terminal states. When a candidate
  is recognized as such a regression, it does not replace the current content or
  the quote supporting the later state.
- Explicit owners and deadlines are retained when later batches omit them.
- The history is capped at the latest 50 state transitions per memory item.

## Migration

`20261222_0011` adds four nullable/defaulted columns to `memory_items`. Existing
memory rows are preserved; the new JSON collections default to empty arrays.

## Verification

The backend regression suite covers action completion, stale-batch protection,
decision-state advancement, evidence-backed history, explicit deadlines,
argument stance and related item references.
