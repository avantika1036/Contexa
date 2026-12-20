"""Add durable cursor-based meeting-memory extraction jobs.

Revision ID: 20261220_0008
Revises: 20261101_0007
Create Date: 2026-12-20
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "20261220_0008"
down_revision: Union[str, None] = "20261101_0007"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "meeting_memory_cursors",
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("last_segment_created_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_segment_id", sa.String(length=36), nullable=True),
        sa.Column("requests_used", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("estimated_input_tokens_used", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("last_incremental_enqueued_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("meeting_id"),
    )

    op.create_table(
        "memory_extraction_jobs",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("job_type", sa.String(length=20), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("dedupe_key", sa.String(length=300), nullable=False),
        sa.Column("target_created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("target_segment_id", sa.String(length=36), nullable=False),
        sa.Column("attempt_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("max_attempts", sa.Integer(), nullable=False, server_default="4"),
        sa.Column("available_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("locked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("locked_by", sa.String(length=100), nullable=True),
        sa.Column("processed_segments", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("request_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("estimated_input_tokens", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("dedupe_key", name="uq_memory_extraction_jobs_dedupe_key"),
    )
    op.create_index("ix_memory_extraction_jobs_meeting_id", "memory_extraction_jobs", ["meeting_id"])
    op.create_index("ix_memory_extraction_jobs_status", "memory_extraction_jobs", ["status"])
    op.create_index(
        "ix_memory_extraction_jobs_ready",
        "memory_extraction_jobs",
        ["status", "available_at", "created_at"],
    )
    op.create_index(
        "uq_memory_extraction_jobs_active_meeting",
        "memory_extraction_jobs",
        ["meeting_id"],
        unique=True,
        postgresql_where=sa.text("status IN ('queued', 'processing')"),
        sqlite_where=sa.text("status IN ('queued', 'processing')"),
    )


def downgrade() -> None:
    op.drop_index("uq_memory_extraction_jobs_active_meeting", table_name="memory_extraction_jobs")
    op.drop_index("ix_memory_extraction_jobs_ready", table_name="memory_extraction_jobs")
    op.drop_index("ix_memory_extraction_jobs_status", table_name="memory_extraction_jobs")
    op.drop_index("ix_memory_extraction_jobs_meeting_id", table_name="memory_extraction_jobs")
    op.drop_table("memory_extraction_jobs")
    op.drop_table("meeting_memory_cursors")
