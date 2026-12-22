"""Store quote-level transcript evidence provenance on memory items.

Revision ID: 20261221_0009
Revises: 20261220_0008
Create Date: 2026-12-21
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "20261221_0009"
down_revision: Union[str, None] = "20261220_0008"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, None] = None


def upgrade() -> None:
    op.add_column(
        "memory_items",
        sa.Column("evidence_segment_ids", sa.JSON(), nullable=False, server_default="[]"),
    )
    op.add_column("memory_items", sa.Column("audio_channel", sa.Integer(), nullable=True))
    # Existing rows retain their source_segment_ids as broader support references.
    # New writes populate evidence_segment_ids with the exact quote-bearing segment(s).


def downgrade() -> None:
    op.drop_column("memory_items", "audio_channel")
    op.drop_column("memory_items", "evidence_segment_ids")
