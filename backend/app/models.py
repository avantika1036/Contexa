from datetime import datetime, timezone
from uuid import uuid4

from typing import Any

from sqlalchemy import Boolean, CheckConstraint, DateTime, Float, ForeignKey, Integer, JSON, String, Text, UniqueConstraint, Index, text
from app.db_types import Vector
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class Meeting(Base):
    __tablename__ = "meetings"
    __table_args__ = (
        # A stable provider meeting ID may have at most one active Contexa session.
        # Ended meetings may reuse the same external ID for a later occurrence.
        Index(
            "uq_meetings_open_capture_key",
            "capture_key",
            unique=True,
            postgresql_where=text("status IN ('active', 'suspended') AND capture_key IS NOT NULL"),
            sqlite_where=text("status IN ('active', 'suspended') AND capture_key IS NOT NULL"),
        ),
    )

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid4())
    )
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="active", index=True
    )
    audio_source: Mapped[str | None] = mapped_column(String(30), nullable=True)
    # Only populated when the detector can extract a stable external meeting ID
    # (for example, a Google Meet code). Process IDs and generic titles are not keys.
    capture_key: Mapped[str | None] = mapped_column(String(255), nullable=True)
    capture_process_name: Mapped[str | None] = mapped_column(String(100), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    ended_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    # Set when desktop capture is intentionally interrupted but the real meeting
    # may still be running. Unlike ended_at, this state can be resumed.
    suspended_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class TranscriptSegment(Base):
    """A finalized, timestamped transcript segment associated with a meeting."""

    __tablename__ = "transcript_segments"
    __table_args__ = (
        Index(
            "ix_transcript_segments_embedding_hnsw", "embedding",
            postgresql_using="hnsw", postgresql_ops={"embedding": "vector_cosine_ops"},
            postgresql_with={"m": 16, "ef_construction": 64},
            postgresql_where=text("embedding IS NOT NULL"),
            sqlite_where=text("embedding IS NOT NULL"),
        ),
    )

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid4())
    )
    meeting_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("meetings.id", ondelete="CASCADE"), nullable=False, index=True
    )
    text: Mapped[str] = mapped_column(Text, nullable=False)
    start_seconds: Mapped[float] = mapped_column(Float, nullable=False)
    end_seconds: Mapped[float] = mapped_column(Float, nullable=False)
    speaker_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    audio_channel: Mapped[int | None] = mapped_column(Integer, nullable=True)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    words: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON, nullable=True)
    embedding: Mapped[list[float] | None] = mapped_column(Vector(384), nullable=True)
    embedding_model: Mapped[str | None] = mapped_column(String(100), nullable=True)
    embedded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )


class MemoryItem(Base):
    """A structured meeting-memory record with transcript provenance."""

    __tablename__ = "memory_items"
    __table_args__ = (
        UniqueConstraint(
            "meeting_id", "item_type", "dedupe_key", name="uq_memory_items_meeting_type_key"
        ),
        Index("ix_memory_items_meeting_start", "meeting_id", "start_seconds"),
        Index(
            "ix_memory_items_embedding_hnsw", "embedding",
            postgresql_using="hnsw", postgresql_ops={"embedding": "vector_cosine_ops"},
            postgresql_with={"m": 16, "ef_construction": 64},
            postgresql_where=text("embedding IS NOT NULL"),
            sqlite_where=text("embedding IS NOT NULL"),
        ),
    )

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid4())
    )
    meeting_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("meetings.id", ondelete="CASCADE"), nullable=False, index=True
    )
    item_type: Mapped[str] = mapped_column(String(30), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(String(30), nullable=False, default="active")
    decision_state: Mapped[str | None] = mapped_column(String(20), nullable=True, index=True)
    owner: Mapped[str | None] = mapped_column(String(200), nullable=True)
    # Preserve explicitly stated deadlines as spoken text. We intentionally do
    # not normalize relative dates ("next Friday") without a reliable meeting
    # timezone/calendar interpretation.
    due_date_text: Mapped[str | None] = mapped_column(String(160), nullable=True)
    # Optional stance is meaningful for arguments; other item types leave it null.
    stance: Mapped[str | None] = mapped_column(String(20), nullable=True)
    speaker_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # The exact transcript segment(s) containing evidence_quote. This is narrower
    # than source_segment_ids, which may also include surrounding context.
    evidence_segment_ids: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    # Preserve whether the quoted evidence came from remote meeting audio (0),
    # the local microphone (1), or a legacy/unknown source (NULL).
    audio_channel: Mapped[int | None] = mapped_column(Integer, nullable=True)
    evidence_quote: Mapped[str] = mapped_column(Text, nullable=False)
    source_segment_ids: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    related_entities: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    # Titles of directly related proposals, decisions, topics, etc. Kept as
    # meeting-local references because candidates may be extracted in different
    # batches before all target items exist.
    related_item_titles: Mapped[list[str]] = mapped_column(
        JSON, nullable=False, default=list, server_default=text("'[]'")
    )
    # Append-only, evidence-backed changes to status and decision state. Bounded
    # by the service to avoid unbounded JSON growth in long meetings.
    lifecycle_history: Mapped[list[dict[str, Any]]] = mapped_column(
        JSON, nullable=False, default=list, server_default=text("'[]'")
    )
    start_seconds: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    end_seconds: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    # Precise bounds of the quoted evidence, aligned to word timestamps when
    # available. Null means only segment-level evidence timing was available.
    evidence_start_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    evidence_end_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    confidence: Mapped[float] = mapped_column(Float, nullable=False, default=0.5)
    source: Mapped[str] = mapped_column(String(30), nullable=False, default="transcript")
    model_name: Mapped[str | None] = mapped_column(String(100), nullable=True)
    dedupe_key: Mapped[str] = mapped_column(String(64), nullable=False)
    embedding: Mapped[list[float] | None] = mapped_column(Vector(384), nullable=True)
    embedding_model: Mapped[str | None] = mapped_column(String(100), nullable=True)
    embedded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )


class MeetingMemoryCursor(Base):
    """Durable per-meeting transcript cursor and extraction budget."""

    __tablename__ = "meeting_memory_cursors"

    meeting_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("meetings.id", ondelete="CASCADE"), primary_key=True
    )
    last_segment_created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_segment_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    requests_used: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    estimated_input_tokens_used: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Cost reservation uses configured public/model rates and the full output cap.
    # It is intentionally conservative and remains charged after an interrupted call.
    estimated_cost_usd_used: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    actual_input_tokens_used: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    actual_output_tokens_used: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    actual_cost_usd_used: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    last_incremental_enqueued_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)


class MemoryExtractionJob(Base):
    """Persistent, idempotent extraction work item claimed by the memory worker."""

    __tablename__ = "memory_extraction_jobs"
    __table_args__ = (
        Index("ix_memory_extraction_jobs_ready", "status", "available_at", "created_at"),
        Index(
            "uq_memory_extraction_jobs_active_meeting",
            "meeting_id", unique=True,
            postgresql_where=text("status IN ('queued', 'processing')"),
            sqlite_where=text("status IN ('queued', 'processing')"),
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    meeting_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("meetings.id", ondelete="CASCADE"), nullable=False, index=True
    )
    job_type: Mapped[str] = mapped_column(String(20), nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="queued", index=True)
    dedupe_key: Mapped[str] = mapped_column(String(300), nullable=False, unique=True)
    target_created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    target_segment_id: Mapped[str] = mapped_column(String(36), nullable=False)
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    max_attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=4)
    available_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    locked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    locked_by: Mapped[str | None] = mapped_column(String(100), nullable=True)
    processed_segments: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    request_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    estimated_input_tokens: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    estimated_cost_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    actual_input_tokens: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    actual_output_tokens: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    actual_cost_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    # A final job always performs one separate tail-window reconciliation after
    # cursor ingestion catches up. The flag makes that stage restart-safe.
    final_reconciliation_done: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class MeetingChatMessage(Base):
    """Persistent, meeting-scoped Ask Contexa conversation history."""

    __tablename__ = "meeting_chat_messages"
    __table_args__ = (
        Index("ix_meeting_chat_messages_meeting_created", "meeting_id", "created_at", "id"),
        CheckConstraint("role IN ('user', 'assistant')", name="ck_meeting_chat_messages_role"),
        CheckConstraint("scope IN ('meeting', 'broader', 'research')", name="ck_meeting_chat_messages_scope"),
        CheckConstraint("intent IN ('question', 'catch_up', 'lost')", name="ck_meeting_chat_messages_intent"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    meeting_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("meetings.id", ondelete="CASCADE"), nullable=False, index=True
    )
    role: Mapped[str] = mapped_column(String(20), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    scope: Mapped[str] = mapped_column(String(20), nullable=False, default="meeting")
    intent: Mapped[str] = mapped_column(String(20), nullable=False, default="question")
    broader_context: Mapped[str | None] = mapped_column(Text, nullable=True)
    research_summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    evidence: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    external_sources: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    model_name: Mapped[str | None] = mapped_column(String(100), nullable=True)
    retrieval_mode: Mapped[str | None] = mapped_column(String(30), nullable=True)
    context_segments_used: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
