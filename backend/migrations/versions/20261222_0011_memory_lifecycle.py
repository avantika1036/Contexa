"""Track memory lifecycle transitions, explicit deadlines and item relations.

Revision ID: 20261222_0011
Revises: 20261221_0010
Create Date: 2026-12-22
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "20261222_0011"
down_revision: Union[str, None] = "20261221_0010"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("memory_items", sa.Column("due_date_text", sa.String(length=160), nullable=True))
    op.add_column("memory_items", sa.Column("stance", sa.String(length=20), nullable=True))
    op.add_column(
        "memory_items",
        sa.Column("related_item_titles", sa.JSON(), nullable=False, server_default=sa.text("'[]'")),
    )
    op.add_column(
        "memory_items",
        sa.Column("lifecycle_history", sa.JSON(), nullable=False, server_default=sa.text("'[]'")),
    )


def downgrade() -> None:
    op.drop_column("memory_items", "lifecycle_history")
    op.drop_column("memory_items", "related_item_titles")
    op.drop_column("memory_items", "stance")
    op.drop_column("memory_items", "due_date_text")
