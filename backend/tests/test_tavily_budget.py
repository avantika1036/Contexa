from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.tavily_budget import reserve_tavily_credit


@pytest.fixture()
def budget_db(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'tavily-budget.db'}", future=True)
    with engine.begin() as conn:
        conn.execute(text("""
            CREATE TABLE tavily_monthly_usage (
                month_key VARCHAR(7) PRIMARY KEY,
                credits_used INTEGER NOT NULL DEFAULT 0 CHECK (credits_used >= 0),
                updated_at TIMESTAMP NOT NULL
            )
        """))
    with Session(engine) as session:
        yield session
    engine.dispose()


def test_tavily_monthly_budget_reserves_up_to_limit_then_stops(budget_db):
    fixed_now = datetime(2026, 12, 24, 12, tzinfo=timezone.utc)
    for expected in range(1, 4):
        usage = reserve_tavily_credit(budget_db, limit=3, now=fixed_now)
        assert usage["reserved"] is True
        assert usage["credits_used"] == expected
        assert usage["credits_remaining"] == 3 - expected

    rejected = reserve_tavily_credit(budget_db, limit=3, now=fixed_now)
    assert rejected["reserved"] is False
    assert rejected["credits_used"] == 3
    assert rejected["credits_remaining"] == 0


def test_tavily_monthly_budget_cannot_be_configured_above_900(budget_db):
    fixed_now = datetime(2026, 12, 24, 12, tzinfo=timezone.utc)
    usage = reserve_tavily_credit(budget_db, limit=5000, now=fixed_now)
    assert usage["credit_limit"] == 900
    assert usage["credits_used"] == 1


def test_tavily_usage_resets_by_calendar_month(budget_db):
    december = datetime(2026, 12, 31, 23, tzinfo=timezone.utc)
    january = datetime(2027, 1, 1, 1, tzinfo=timezone.utc)
    reserve_tavily_credit(budget_db, limit=2, now=december)
    usage = reserve_tavily_credit(budget_db, limit=2, now=january)
    assert usage["month"] == "2027-01"
    assert usage["credits_used"] == 1
