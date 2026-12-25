"""Switch Phase 6 embeddings to local multilingual FastEmbed vectors (384d).

Revision ID: 20261224_0014
Revises: 20261224_0013
"""
from __future__ import annotations

from alembic import op

revision: str = "20261224_0014"
down_revision: str | None = "20261224_0013"
branch_labels: str | None = None
depends_on: str | None = None


def _create_indexes() -> None:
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


def upgrade() -> None:
    # Any vectors produced by the previous 1536d provider configuration are
    # incompatible with the local 384d model. Clear them before changing types;
    # transcript and memory evidence rows themselves are not modified.
    op.execute("DROP INDEX IF EXISTS ix_transcript_segments_embedding_hnsw")
    op.execute("DROP INDEX IF EXISTS ix_memory_items_embedding_hnsw")
    op.execute("UPDATE transcript_segments SET embedding = NULL, embedding_model = NULL, embedded_at = NULL")
    op.execute("UPDATE memory_items SET embedding = NULL, embedding_model = NULL, embedded_at = NULL")
    op.execute(
        "ALTER TABLE transcript_segments ALTER COLUMN embedding TYPE vector(384) "
        "USING NULL::vector(384)"
    )
    op.execute(
        "ALTER TABLE memory_items ALTER COLUMN embedding TYPE vector(384) "
        "USING NULL::vector(384)"
    )
    _create_indexes()


def downgrade() -> None:
    # Downgrading invalidates local vectors and restores the previous column
    # width. Transcript, memory, and chat content remains untouched.
    op.execute("DROP INDEX IF EXISTS ix_transcript_segments_embedding_hnsw")
    op.execute("DROP INDEX IF EXISTS ix_memory_items_embedding_hnsw")
    op.execute("UPDATE transcript_segments SET embedding = NULL, embedding_model = NULL, embedded_at = NULL")
    op.execute("UPDATE memory_items SET embedding = NULL, embedding_model = NULL, embedded_at = NULL")
    op.execute(
        "ALTER TABLE transcript_segments ALTER COLUMN embedding TYPE vector(1536) "
        "USING NULL::vector(1536)"
    )
    op.execute(
        "ALTER TABLE memory_items ALTER COLUMN embedding TYPE vector(1536) "
        "USING NULL::vector(1536)"
    )
    _create_indexes()
