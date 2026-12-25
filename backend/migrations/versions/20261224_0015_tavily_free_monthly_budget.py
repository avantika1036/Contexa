"""Track Tavily free-tier credits consumed through Contexa.

Revision ID: 20261224_0015
Revises: 20261224_0014
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa

revision: str = "20261224_0015"
down_revision: str | None = "20261224_0014"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "tavily_monthly_usage",
        sa.Column("month_key", sa.String(length=7), primary_key=True),
        sa.Column("credits_used", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("credits_used >= 0", name="ck_tavily_monthly_usage_nonnegative"),
    )


def downgrade() -> None:
    op.drop_table("tavily_monthly_usage")
