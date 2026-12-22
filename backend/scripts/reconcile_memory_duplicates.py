"""Safely preview/apply evidence-based duplicate-memory reconciliation.

Run from the backend directory or invoke this file by its path:
    python scripts/reconcile_memory_duplicates.py --meeting-id <UUID>
    python scripts/reconcile_memory_duplicates.py --meeting-id <UUID> --apply

The default mode is a dry run. No rows are changed without --apply.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

# When Python executes a file under backend/scripts, sys.path[0] is that
# scripts directory. Add the backend root so `app` resolves reliably.
BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.database import get_session_factory  # noqa: E402
from app.memory_service import reconcile_memory_duplicates  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--meeting-id",
        help="Limit reconciliation to one meeting. Omit to inspect all meetings.",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Commit changes. Without this flag the operation is a read-only dry run.",
    )
    args = parser.parse_args()

    summary = reconcile_memory_duplicates(
        get_session_factory(), args.meeting_id, apply=args.apply
    )
    print("APPLIED" if args.apply else "DRY RUN — no database rows were changed")
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
