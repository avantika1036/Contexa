"""Persist meeting chat history and cache pgvector embeddings for retrieval.

Revision ID: 20261224_0013
Revises: 20261222_0012
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa

revision: str = "20261224_0013"
down_revision: str | None = "20261222_0012"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    # The project Postgres image already ships pgvector; CREATE EXTENSION is safe
    # when it was enabled by the container init script.
    op.execute("CREATE EXTENSION IF NOT EXISTS vector")
    op.execute("ALTER TABLE transcript_segments ADD COLUMN IF NOT EXISTS embedding vector(1536)")
    op.execute("ALTER TABLE transcript_segments ADD COLUMN IF NOT EXISTS embedding_model varchar(100)")
    op.execute("ALTER TABLE transcript_segments ADD COLUMN IF NOT EXISTS embedded_at timestamptz")
    op.execute("ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS embedding vector(1536)")
    op.execute("ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS embedding_model varchar(100)")
    op.execute("ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS embedded_at timestamptz")
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_transcript_segments_embedding_hnsw "
        "ON transcript_segments USING hnsw (embedding vector_cosine_ops) "
        "WITH (m = 16, ef_construction = 64) WHERE embedding IS NOT NULL"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_memory_items_embedding_hnsw "
        "ON memory_items USING hnsw (embedding vector_cosine_ops) "
        "WITH (m = 16, ef_construction = 64) WHERE embedding IS NOT NULL"
    )

    op.create_table(
        "meeting_chat_messages",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("meeting_id", sa.String(length=36), sa.ForeignKey("meetings.id", ondelete="CASCADE"), nullable=False),
        sa.Column("role", sa.String(length=20), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("scope", sa.String(length=20), nullable=False, server_default="meeting"),
        sa.Column("intent", sa.String(length=20), nullable=False, server_default="question"),
        sa.Column("broader_context", sa.Text(), nullable=True),
        sa.Column("research_summary", sa.Text(), nullable=True),
        sa.Column("evidence", sa.JSON(), nullable=False, server_default=sa.text("'[]'::json")),
        sa.Column("external_sources", sa.JSON(), nullable=False, server_default=sa.text("'[]'::json")),
        sa.Column("model_name", sa.String(length=100), nullable=True),
        sa.Column("retrieval_mode", sa.String(length=30), nullable=True),
        sa.Column("context_segments_used", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("role IN ('user', 'assistant')", name="ck_meeting_chat_messages_role"),
        sa.CheckConstraint("scope IN ('meeting', 'broader', 'research')", name="ck_meeting_chat_messages_scope"),
        sa.CheckConstraint("intent IN ('question', 'catch_up', 'lost')", name="ck_meeting_chat_messages_intent"),
    )
    op.create_index("ix_meeting_chat_messages_meeting_id", "meeting_chat_messages", ["meeting_id"])
    op.create_index("ix_meeting_chat_messages_meeting_created", "meeting_chat_messages", ["meeting_id", "created_at", "id"])


def downgrade() -> None:
    op.drop_index("ix_meeting_chat_messages_meeting_created", table_name="meeting_chat_messages")
    op.drop_index("ix_meeting_chat_messages_meeting_id", table_name="meeting_chat_messages")
    op.drop_table("meeting_chat_messages")
    op.execute("DROP INDEX IF EXISTS ix_memory_items_embedding_hnsw")
    op.execute("DROP INDEX IF EXISTS ix_transcript_segments_embedding_hnsw")
    op.execute("ALTER TABLE memory_items DROP COLUMN IF EXISTS embedded_at")
    op.execute("ALTER TABLE memory_items DROP COLUMN IF EXISTS embedding_model")
    op.execute("ALTER TABLE memory_items DROP COLUMN IF EXISTS embedding")
    op.execute("ALTER TABLE transcript_segments DROP COLUMN IF EXISTS embedded_at")
    op.execute("ALTER TABLE transcript_segments DROP COLUMN IF EXISTS embedding_model")
    op.execute("ALTER TABLE transcript_segments DROP COLUMN IF EXISTS embedding")
    # Do not drop the vector extension; another application feature may use it.
