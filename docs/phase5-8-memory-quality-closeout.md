# Phase 5.8 — Memory identity, duplicate reconciliation and canonical relations

## Why this closeout exists

Phase 5 initially keyed memory records by `(meeting_id, item_type, normalized title)`. Different titles for the same transcript-backed claim could therefore create multiple rows even when the verbatim quote and quote-bearing transcript segment IDs were identical.

## Implemented behavior

- The title hash remains as a compatibility key and a fallback for lifecycle updates across different transcript evidence.
- Before inserting, the upsert searches same-meeting, same-type records for an exact normalized evidence quote whose quote-bearing segment IDs overlap.
- A title variant with the same quote and overlapping evidence updates the existing canonical row instead of creating a second memory.
- Identical words spoken in different transcript segments remain distinct occurrences because their evidence IDs do not overlap.
- When historical duplicate rows are merged, evidence IDs, source IDs, entities, ownership/deadline metadata, lifecycle history, timestamps and confidence are preserved/combined. Duplicate lifecycle events with the same field transition and same transcript evidence are collapsed.
- Related-title references are rewritten from removed duplicate titles to the canonical title. A title variant can be resolved through a related entity only when exactly one target record declares that entity; ambiguous references are not guessed.
- A database reconciliation helper and CLI default to dry-run. Database changes require an explicit `--apply` flag.
- No table/column change is needed; the schema remains at migration `20261222_0012`.

## Reconcile existing records

From the backend directory:

```powershell
.\.venv\Scripts\python.exe .\scripts\reconcile_memory_duplicates.py --meeting-id <MEETING_UUID>
```

Inspect the dry-run summary first. Apply only after reviewing the duplicate-group and row-merge counts:

```powershell
.\.venv\Scripts\python.exe .\scripts\reconcile_memory_duplicates.py --meeting-id <MEETING_UUID> --apply
```

The operation is idempotent. Running it again after a successful apply should report zero duplicate groups and zero merged rows.

## Automated coverage

Regression tests cover:

1. Different titles with the same exact quote and overlapping evidence segment IDs collapse into one record.
2. The same words spoken in a different segment remain a separate occurrence.
3. Historical duplicate reconciliation is non-destructive in dry-run mode.
4. Merge preserves provenance, confidence, owner and lifecycle history while removing duplicate lifecycle events.
5. Related titles are rewritten to canonical persisted titles, including a unique-entity resolution case.
6. Reconciliation can be applied repeatedly without further changes.

The complete backend suite is expected to pass before applying the cleanup to a developer database.
