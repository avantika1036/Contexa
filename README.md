# Contexa Phase 5 — Status Prompt Assertion Fix

This follow-up fixes the existing regression assertion `test_decided_status_prompt_is_consistent_and_compact` after applying the status-normalization patch.

The normalization patch intentionally changed the provider-facing `status` schema to a string and added canonicalization before persistence. Its prompt rewrite retained the meaning of the status rules but removed the exact phrase `decided (decision only)` expected by the prompt regression test.

This patch replaces the complete existing prompt guidance sentence—not just its first clause—so the prompt contains the expected phrase and exactly one decision-stage mapping instruction. The provider schema, Pydantic normalization, token estimator, queue budgets, and database schema remain unchanged.

No database migration is required.

## Apply on Windows

Extract this ZIP into `C:\Work\Contexa`, preserving the `scripts` folder. Then run from the repository root:

```powershell
cd C:\Work\Contexa
.\backend\.venv\Scripts\python.exe .\scripts\apply_phase5_status_prompt_assertion_fix.py
```

Run the full backend suite:

```powershell
cd C:\Work\Contexa\backend
.\.venv\Scripts\python.exe -m pytest -q
```

Only after tests pass, restart the API and requeue the existing meeting. Do not delete or recreate the meeting or transcript.
