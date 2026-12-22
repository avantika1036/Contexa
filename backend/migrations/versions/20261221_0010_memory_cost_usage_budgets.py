"""Track memory-provider token usage and conservative cost reservations.

Revision ID: 20261221_0010
Revises: 20261221_0009
Create Date: 2026-12-21
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "20261221_0010"
down_revision: Union[str, None] = "20261221_0009"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("meeting_memory_cursors", sa.Column(
        "estimated_cost_usd_used", sa.Float(), nullable=False, server_default="0"
    ))
    op.add_column("meeting_memory_cursors", sa.Column(
        "actual_input_tokens_used", sa.Integer(), nullable=False, server_default="0"
    ))
    op.add_column("meeting_memory_cursors", sa.Column(
        "actual_output_tokens_used", sa.Integer(), nullable=False, server_default="0"
    ))
    op.add_column("meeting_memory_cursors", sa.Column(
        "actual_cost_usd_used", sa.Float(), nullable=False, server_default="0"
    ))
    op.add_column("memory_extraction_jobs", sa.Column(
        "estimated_cost_usd", sa.Float(), nullable=False, server_default="0"
    ))
    op.add_column("memory_extraction_jobs", sa.Column(
        "actual_input_tokens", sa.Integer(), nullable=False, server_default="0"
    ))
    op.add_column("memory_extraction_jobs", sa.Column(
        "actual_output_tokens", sa.Integer(), nullable=False, server_default="0"
    ))
    op.add_column("memory_extraction_jobs", sa.Column(
        "actual_cost_usd", sa.Float(), nullable=False, server_default="0"
    ))


def downgrade() -> None:
    op.drop_column("memory_extraction_jobs", "actual_cost_usd")
    op.drop_column("memory_extraction_jobs", "actual_output_tokens")
    op.drop_column("memory_extraction_jobs", "actual_input_tokens")
    op.drop_column("memory_extraction_jobs", "estimated_cost_usd")
    op.drop_column("meeting_memory_cursors", "actual_cost_usd_used")
    op.drop_column("meeting_memory_cursors", "actual_output_tokens_used")
    op.drop_column("meeting_memory_cursors", "actual_input_tokens_used")
    op.drop_column("meeting_memory_cursors", "estimated_cost_usd_used")
