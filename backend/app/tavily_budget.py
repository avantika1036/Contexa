"""Persistent per-calendar-month budget for Tavily's free Researcher tier.

Contexa reserves one credit before each Basic Search request. Reservations are
atomic across API workers and intentionally are not refunded on network errors,
which keeps the local counter conservative. The configured limit is capped at
900 credits so the app leaves a 100-credit buffer under the advertised 1,000.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import inspect, text
from sqlalchemy.orm import Session

MAX_SAFE_MONTHLY_CREDITS = 900


def _month_key(now: datetime | None = None) -> str:
    value = now or datetime.now(timezone.utc)
    return value.astimezone(timezone.utc).strftime("%Y-%m")


def _safe_limit(limit: int) -> int:
    return max(0, min(int(limit), MAX_SAFE_MONTHLY_CREDITS))


def read_tavily_usage(
    db: Session, limit: int = MAX_SAFE_MONTHLY_CREDITS, *, now: datetime | None = None
) -> dict[str, Any]:
    """Return this month's app-recorded usage. Does not query Tavily or spend credits."""
    month = _month_key(now)
    safe_limit = _safe_limit(limit)
    if not inspect(db.get_bind()).has_table("tavily_monthly_usage"):
        return {
            "month": month,
            "credits_used": 0,
            "credit_limit": safe_limit,
            "credits_remaining": safe_limit,
            "budget_schema_ready": False,
        }
    used = db.execute(
        text("SELECT credits_used FROM tavily_monthly_usage WHERE month_key = :month_key"),
        {"month_key": month},
    ).scalar_one_or_none()
    used = int(used or 0)
    return {
        "month": month,
        "credits_used": used,
        "credit_limit": safe_limit,
        "credits_remaining": max(0, safe_limit - used),
        "budget_schema_ready": True,
    }


def reserve_tavily_credit(
    db: Session,
    limit: int = MAX_SAFE_MONTHLY_CREDITS,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Atomically reserve one credit; return `reserved=False` at the hard cap.

    PostgreSQL and SQLite both support this `INSERT .. ON CONFLICT .. RETURNING`
    shape. It serializes concurrent reservations for the same month.
    """
    safe_limit = _safe_limit(limit)
    month = _month_key(now)
    if safe_limit < 1:
        return {"reserved": False, **read_tavily_usage(db, safe_limit)}
    if not inspect(db.get_bind()).has_table("tavily_monthly_usage"):
        raise RuntimeError("Tavily usage budget table is missing; run Alembic upgrade head.")

    timestamp = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    statement = text("""
        INSERT INTO tavily_monthly_usage (month_key, credits_used, updated_at)
        VALUES (:month_key, 1, :updated_at)
        ON CONFLICT (month_key) DO UPDATE
        SET credits_used = tavily_monthly_usage.credits_used + 1,
            updated_at = :updated_at
        WHERE tavily_monthly_usage.credits_used < :credit_limit
        RETURNING credits_used
    """)
    reserved_count = db.execute(
        statement,
        {"month_key": month, "updated_at": timestamp, "credit_limit": safe_limit},
    ).scalar_one_or_none()
    db.commit()

    # Read separately after commit so callers receive the persisted monthly count.
    usage = read_tavily_usage(db, safe_limit, now=now)
    usage["reserved"] = reserved_count is not None
    return usage
