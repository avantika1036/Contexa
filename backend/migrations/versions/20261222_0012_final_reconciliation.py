"""Persist completion of the final memory reconciliation stage.

Revision ID: 20261222_0012
Revises: 20261222_0011
Create Date: 2026-12-22
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "20261222_0012"
down_revision: Union[str, None] = "20261222_0011"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "memory_extraction_jobs",
        sa.Column("final_reconciliation_done", sa.Boolean(), nullable=False, server_default=sa.text("false")),
    )
    op.add_column("memory_items", sa.Column("evidence_start_seconds", sa.Float(), nullable=True))
    op.add_column("memory_items", sa.Column("evidence_end_seconds", sa.Float(), nullable=True))


def downgrade() -> None:
    op.drop_column("memory_items", "evidence_end_seconds")
    op.drop_column("memory_items", "evidence_start_seconds")
    op.drop_column("memory_extraction_jobs", "final_reconciliation_done")
