"""Hybrid temporal/semantic retrieval using local FastEmbed models and pgvector.

Embeddings are generated on the user's machine. No embedding API key or hosted
embedding service is used. If FastEmbed/model artifacts or pgvector are unavailable,
retrieval degrades explicitly to lexical + temporal ranking.
"""
from __future__ import annotations

import asyncio
import logging
from functools import lru_cache
from threading import Lock
import re
from datetime import datetime
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.qa_service import _terms, select_relevant_segments

logger = logging.getLogger(__name__)
EMBEDDING_DIMENSIONS = 384
MAX_CONTEXT_SEGMENTS = 36
MAX_CONTEXT_MEMORIES = 50


def _vector_literal(values: list[float]) -> str:
    if len(values) != EMBEDDING_DIMENSIONS:
        raise ValueError(f"Expected {EMBEDDING_DIMENSIONS} embedding dimensions, got {len(values)}")
    return "[" + ",".join(f"{float(value):.9g}" for value in values) + "]"


_MODEL_LOCK = Lock()


@lru_cache(maxsize=2)
def _load_local_embedding_model(
    model_name: str,
    cache_dir: str,
    local_files_only: bool,
    threads: int,
):
    """Load one cached FastEmbed ONNX model per configuration."""
    from fastembed import TextEmbedding

    return TextEmbedding(
        model_name=model_name,
        cache_dir=cache_dir,
        local_files_only=local_files_only,
        threads=max(1, min(int(threads), 8)),
    )


def _embed_texts_sync(
    texts: list[str],
    *,
    model: str,
    cache_dir: str,
    local_files_only: bool,
    threads: int,
) -> list[list[float]]:
    if not texts:
        return []
    local_model = _load_local_embedding_model(model, cache_dir, local_files_only, threads)
    # FastEmbed model sessions are shared by API requests. Serialize access to the
    # cached ONNX session to avoid concurrent use of a mutable runtime object.
    with _MODEL_LOCK:
        raw_vectors = list(local_model.embed(texts, batch_size=64))
    vectors = [
        vector.tolist() if hasattr(vector, "tolist") else list(vector)
        for vector in raw_vectors
    ]
    if len(vectors) != len(texts) or any(len(vector) != EMBEDDING_DIMENSIONS for vector in vectors):
        raise ValueError("Local embedding model returned an unexpected vector count or dimension.")
    return [[float(value) for value in vector] for vector in vectors]


async def _embed_texts(
    texts: list[str],
    *,
    model: str,
    cache_dir: str,
    local_files_only: bool,
    threads: int,
) -> list[list[float]]:
    """Run CPU embedding generation off the event loop using local ONNX inference."""
    return await asyncio.to_thread(
        _embed_texts_sync,
        texts,
        model=model,
        cache_dir=cache_dir,
        local_files_only=local_files_only,
        threads=threads,
    )


def parse_temporal_anchor(question: str, duration_seconds: float) -> tuple[float | None, float | None]:
    """Return (anchor, window_start) for explicit or conversational time references."""
    text_value = question.casefold()
    timestamp = re.search(r"\b(?:at|around|near|timestamp|time)\s*(\d{1,2}):(\d{2})\b|\b(\d{1,2}):(\d{2})\b", text_value)
    if timestamp:
        minutes = int(timestamp.group(1) or timestamp.group(3))
        seconds = int(timestamp.group(2) or timestamp.group(4))
        if seconds < 60:
            anchor = float(minutes * 60 + seconds)
            return anchor, max(0.0, anchor - 90.0)

    last_window = re.search(r"\b(?:last|past|previous)\s+(\d{1,3})\s*(minutes?|mins?|seconds?|secs?)\b", text_value)
    if last_window:
        amount = int(last_window.group(1))
        unit = last_window.group(2)
        duration = amount * (60.0 if unit.startswith(("m", "min")) else 1.0)
        return duration_seconds, max(0.0, duration_seconds - duration)

    if any(token in text_value for token in ("right now", "currently", "current topic", "most recent", "latest discussion", "just discussed")):
        return duration_seconds, max(0.0, duration_seconds - 180.0)
    return None, None


def _temporal_selection(
    segments: list[dict[str, Any]], question: str, *, intent: str, anchor_seconds: float | None
) -> list[dict[str, Any]]:
    ordered = sorted(segments, key=lambda item: (float(item.get("start_seconds") or 0), str(item.get("id") or "")))
    duration = max((float(item.get("end_seconds") or item.get("start_seconds") or 0) for item in ordered), default=0.0)
    parsed_anchor, window_start = parse_temporal_anchor(question, duration)
    anchor = anchor_seconds if anchor_seconds is not None else parsed_anchor
    if anchor is None and intent in {"catch_up", "lost"}:
        anchor = duration
    if anchor is None:
        return select_relevant_segments(ordered, question, limit=MAX_CONTEXT_SEGMENTS)

    if window_start is None:
        window = 300.0 if intent == "catch_up" else 240.0 if intent == "lost" else 180.0
        # Explicit anchor looks both backward and forward so a timestamp can resolve a topic transition.
        if parsed_anchor is not None:
            window_start = max(0.0, anchor - 90.0)
            window_end = anchor + 45.0
        else:
            window_start = max(0.0, anchor - window)
            window_end = anchor + 3.0
    else:
        window_end = anchor + 3.0
    temporal = [segment for segment in ordered if float(segment.get("end_seconds") or 0) >= window_start and float(segment.get("start_seconds") or 0) <= window_end]
    if len(temporal) >= MAX_CONTEXT_SEGMENTS:
        temporal = temporal[-MAX_CONTEXT_SEGMENTS:]
    if not temporal:
        # Fall back to nearest segments around the requested anchor rather than return no context.
        temporal = sorted(ordered, key=lambda item: abs(((float(item.get("start_seconds") or 0) + float(item.get("end_seconds") or 0)) / 2) - anchor))[:12]
    question_terms = _terms(question)
    has_lexical_match = any(
        any(term in str(segment.get("text") or "").casefold() for term in question_terms)
        for segment in ordered
    ) if question_terms else False
    if has_lexical_match:
        # Catch-up is strictly bounded to the missed interval; keyword matches from
        # much earlier in the meeting must not turn it into a whole-meeting recap.
        lexical_pool = temporal if intent == "catch_up" else ordered
        lexical = select_relevant_segments(lexical_pool, question, limit=12)
    elif intent in {"catch_up", "lost"} and parsed_anchor is None and anchor_seconds is None:
        lexical = ordered[-8:]
    else:
        lexical = []
    merged = {str(item.get("id")): item for item in temporal + lexical}
    return sorted(merged.values(), key=lambda item: (float(item.get("start_seconds") or 0), str(item.get("id") or "")))[-MAX_CONTEXT_SEGMENTS:]


def _lost_context_selection(
    segments: list[dict[str, Any]],
    memories: list[dict[str, Any]],
    *,
    anchor_seconds: float | None = None,
) -> list[dict[str, Any]]:
    """Build an orientation-focused context around the latest topic.

    Unlike catch-up, this is not a five-minute chronological recap. It starts shortly
    before the latest topic was introduced, includes that topic's evidence segments,
    and prioritizes the most recent discussion within that topic.
    """
    ordered = sorted(
        segments,
        key=lambda item: (float(item.get("start_seconds") or 0), str(item.get("id") or "")),
    )
    if not ordered:
        return []

    duration = max(
        float(item.get("end_seconds") or item.get("start_seconds") or 0)
        for item in ordered
    )
    topics = [item for item in memories if str(item.get("item_type") or "") == "topic"]
    latest_topic = max(
        topics,
        key=lambda item: (float(item.get("start_seconds") or 0), str(item.get("id") or "")),
        default=None,
    )

    if latest_topic is None:
        # With no extracted topic yet, give a compact current-state window rather than
        # pretending we can reconstruct an older topic boundary.
        anchor = min(max(anchor_seconds, 0.0), duration) if anchor_seconds is not None else duration
        recent = [
            item for item in ordered
            if float(item.get("end_seconds") or item.get("start_seconds") or 0) >= max(0.0, anchor - 90.0)
        ]
        return (recent or ordered[-12:])[-MAX_CONTEXT_SEGMENTS:]

    topic_start = max(0.0, float(latest_topic.get("start_seconds") or 0))
    if anchor_seconds is not None:
        topic_start = min(topic_start, max(0.0, min(anchor_seconds, duration)))
    lower_bound = max(0.0, topic_start - 120.0)
    candidates = [
        item for item in ordered
        if float(item.get("end_seconds") or item.get("start_seconds") or 0) >= lower_bound
    ]
    before_topic = [item for item in candidates if float(item.get("start_seconds") or 0) < topic_start]
    current_topic = [item for item in candidates if float(item.get("start_seconds") or 0) >= topic_start]

    evidence_ids = {
        str(item_id)
        for item_id in (latest_topic.get("evidence_segment_ids") or latest_topic.get("source_segment_ids") or [])
    }
    topic_evidence = [item for item in candidates if str(item.get("id") or "") in evidence_ids]

    # Reserve space for the lead-in and the active discussion, then include explicit
    # topic evidence. This keeps a long-running discussion bounded and readable.
    selected: dict[str, dict[str, Any]] = {}
    for item in before_topic[-8:] + current_topic[-24:] + topic_evidence:
        selected[str(item.get("id") or "")] = item
    if len(selected) > MAX_CONTEXT_SEGMENTS:
        protected = [item for item in topic_evidence[-12:] if str(item.get("id") or "") in selected]
        protected_ids = {str(item.get("id") or "") for item in protected}
        remaining = [item for item in selected.values() if str(item.get("id") or "") not in protected_ids]
        remaining = sorted(remaining, key=lambda item: (float(item.get("start_seconds") or 0), str(item.get("id") or "")))
        selected = {str(item.get("id") or ""): item for item in protected + remaining[-(MAX_CONTEXT_SEGMENTS - len(protected)): ]}

    return sorted(
        selected.values(),
        key=lambda item: (float(item.get("start_seconds") or 0), str(item.get("id") or "")),
    )


def _segment_payload(row: Any) -> dict[str, Any]:
    return {
        "id": str(row.id), "start_seconds": float(row.start_seconds or 0),
        "end_seconds": float(row.end_seconds or 0), "speaker_id": row.speaker_id,
        "audio_channel": row.audio_channel, "text": row.text,
    }


def _memory_payload(row: Any) -> dict[str, Any]:
    return {
        "id": str(row.id), "item_type": row.item_type, "title": row.title,
        "content": row.content, "status": row.status, "decision_state": row.decision_state,
        "owner": row.owner, "due_date_text": row.due_date_text,
        "evidence_quote": row.evidence_quote, "source_segment_ids": row.source_segment_ids or [],
        "evidence_segment_ids": row.evidence_segment_ids or [],
        "related_item_titles": row.related_item_titles or [],
        "start_seconds": float(row.start_seconds or 0), "end_seconds": float(row.end_seconds or 0),
    }


async def _cache_missing_embeddings(
    db: Session,
    meeting_id: str,
    *,
    model: str,
    cache_dir: str,
    local_files_only: bool,
    threads: int,
    max_documents: int,
) -> None:
    """Cache at most ``max_documents`` missing vectors across both source tables.

    The budget is shared fairly between transcript and memory rows. If one side has
    fewer pending rows than its initial share, the unused capacity is offered to
    the other side. OFFSET is applied only to rows that are still missing this model,
    so repeated questions progressively index long meetings without re-embedding
    previously cached documents.
    """
    max_documents = max(0, int(max_documents))
    if max_documents == 0:
        return

    def load_segments(limit: int, offset: int = 0):
        if limit <= 0:
            return []
        return db.execute(text("""
            SELECT id, text FROM transcript_segments
            WHERE meeting_id = :meeting_id AND (embedding IS NULL OR embedding_model IS DISTINCT FROM :model)
            ORDER BY start_seconds, created_at, id LIMIT :limit OFFSET :offset
        """), {"meeting_id": meeting_id, "model": model, "limit": limit, "offset": offset}).mappings().all()

    def load_memories(limit: int, offset: int = 0):
        if limit <= 0:
            return []
        return db.execute(text("""
            SELECT id, title, content, evidence_quote, related_entities
            FROM memory_items
            WHERE meeting_id = :meeting_id AND (embedding IS NULL OR embedding_model IS DISTINCT FROM :model)
            ORDER BY start_seconds, created_at, id LIMIT :limit OFFSET :offset
        """), {"meeting_id": meeting_id, "model": model, "limit": limit, "offset": offset}).mappings().all()

    segment_quota = (max_documents + 1) // 2
    memory_quota = max_documents // 2
    segment_rows = list(load_segments(segment_quota))
    memory_rows = list(load_memories(memory_quota))
    remaining = max_documents - len(segment_rows) - len(memory_rows)

    if remaining > 0:
        extra_segments = load_segments(remaining, offset=len(segment_rows))
        segment_rows.extend(extra_segments)
        remaining -= len(extra_segments)
    if remaining > 0:
        extra_memories = load_memories(remaining, offset=len(memory_rows))
        memory_rows.extend(extra_memories)

    documents: list[tuple[str, str, str]] = []
    for row in segment_rows:
        documents.append(("segment", str(row["id"]), str(row["text"] or "")[:6000]))
    for row in memory_rows:
        entities = row["related_entities"] if isinstance(row["related_entities"], list) else []
        value = "\n".join((str(row["title"] or ""), str(row["content"] or ""), str(row["evidence_quote"] or ""), " ".join(map(str, entities))))
        documents.append(("memory", str(row["id"]), value[:6000]))

    if not documents:
        return

    # Keep provider batches bounded; vectors are cached and are not regenerated on each ask.
    for start in range(0, len(documents), 64):
        batch = documents[start:start + 64]
        vectors = await _embed_texts(
            [entry[2] for entry in batch], model=model, cache_dir=cache_dir,
            local_files_only=local_files_only, threads=threads,
        )
        for (kind, item_id, _), vector in zip(batch, vectors, strict=True):
            table = "transcript_segments" if kind == "segment" else "memory_items"
            db.execute(text(f"""
                UPDATE {table}
                SET embedding = CAST(:embedding AS vector), embedding_model = :model, embedded_at = NOW()
                WHERE id = :item_id AND meeting_id = :meeting_id AND (embedding IS NULL OR embedding_model IS DISTINCT FROM :model)
            """), {"embedding": _vector_literal(vector), "model": model, "item_id": item_id, "meeting_id": meeting_id})
    db.commit()


def _semantic_ids(db: Session, table: str, meeting_id: str, query_vector: str, model: str, limit: int) -> list[tuple[str, float]]:
    if table not in {"transcript_segments", "memory_items"}:
        raise ValueError("Unsupported semantic retrieval table.")
    rows = db.execute(text(f"""
        SELECT id, 1 - (embedding <=> CAST(:query_vector AS vector)) AS similarity
        FROM {table}
        WHERE meeting_id = :meeting_id AND embedding IS NOT NULL AND embedding_model = :model
        ORDER BY embedding <=> CAST(:query_vector AS vector)
        LIMIT :limit
    """), {"query_vector": query_vector, "meeting_id": meeting_id, "model": model, "limit": limit}).all()
    return [(str(row[0]), float(row[1])) for row in rows]


def _select_semantic_segments(
    semantic_ids: list[tuple[str, float]],
    lexical_segments: list[dict[str, Any]],
    all_segments: list[dict[str, Any]],
    question: str,
    *,
    limit: int = MAX_CONTEXT_SEGMENTS,
    temporal_priority: bool = False,
) -> list[dict[str, Any]]:
    """Select top semantic hits without dropping them during chronological ordering.

    Temporal recovery requests keep their explicit/latest window intact. Ordinary
    questions reserve most slots for vector-ranked hits, then fill with lexical and
    recent context; the final presentation is chronological for readable answers.
    """
    if temporal_priority:
        return sorted(lexical_segments, key=lambda item: (item["start_seconds"], item["id"]))[-limit:]

    by_id = {str(item["id"]): item for item in all_segments}
    selected: dict[str, dict[str, Any]] = {}
    for item_id, _score in semantic_ids[: min(28, limit)]:
        if item_id in by_id:
            selected[item_id] = by_id[item_id]

    terms = _terms(question)
    lexical_ranked = sorted(
        lexical_segments,
        key=lambda item: (
            sum(1 for term in terms if term in str(item.get("text") or "").casefold()),
            float(item.get("start_seconds") or 0),
        ),
        reverse=True,
    )
    for item in lexical_ranked:
        if len(selected) >= limit:
            break
        selected[str(item["id"])] = item

    for item in sorted(all_segments, key=lambda value: (value["start_seconds"], value["id"]), reverse=True):
        if len(selected) >= limit:
            break
        selected[str(item["id"])] = item

    return sorted(selected.values(), key=lambda item: (item["start_seconds"], item["id"]))


async def retrieve_meeting_context(
    db: Session,
    meeting_id: str,
    question: str,
    transcript_rows: list[Any],
    memory_rows: list[Any],
    *,
    embedding_model: str,
    embedding_cache_dir: str,
    embedding_local_files_only: bool,
    embedding_threads: int,
    max_index_documents: int,
    intent: str = "question",
    anchor_seconds: float | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
    """Hybrid retrieval with local vectors and a deterministic lexical/time fallback."""
    all_segments = [_segment_payload(row) for row in transcript_rows]
    all_memory = [_memory_payload(row) for row in memory_rows]
    lexical_segments = (
        _lost_context_selection(all_segments, all_memory, anchor_seconds=anchor_seconds)
        if intent == "lost"
        else _temporal_selection(all_segments, question, intent=intent, anchor_seconds=anchor_seconds)
    )

    def lexical_fallback() -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
        segment_ids = {str(item["id"]) for item in lexical_segments}
        related_memory = [item for item in all_memory if set(map(str, item.get("source_segment_ids") or [])) & segment_ids]
        latest_memory = sorted(all_memory, key=lambda item: (item["start_seconds"], item["id"]))[-12:]
        latest_topic = max(
            (item for item in all_memory if item.get("item_type") == "topic"),
            key=lambda item: (item["start_seconds"], item["id"]),
            default=None,
        ) if intent == "lost" else None
        memory_by_id = {item["id"]: item for item in related_memory + latest_memory + ([latest_topic] if latest_topic else [])}
        return (
            lexical_segments,
            sorted(memory_by_id.values(), key=lambda item: (item["start_seconds"], item["id"]))[-MAX_CONTEXT_MEMORIES:],
            "lexical_temporal",
        )

    if db.get_bind().dialect.name != "postgresql":
        return lexical_fallback()

    try:
        # Confirm the Phase 6 migration is installed before attempting vector SQL.
        ready = db.execute(text("""
            SELECT to_regtype('vector') IS NOT NULL
               AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='transcript_segments' AND column_name='embedding')
               AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='memory_items' AND column_name='embedding')
        """)).scalar()
        if not ready:
            return lexical_fallback()

        await _cache_missing_embeddings(
            db,
            meeting_id,
            model=embedding_model,
            cache_dir=embedding_cache_dir,
            local_files_only=embedding_local_files_only,
            threads=embedding_threads,
            max_documents=max_index_documents,
        )
        query_vector = (await _embed_texts(
            [question],
            model=embedding_model,
            cache_dir=embedding_cache_dir,
            local_files_only=embedding_local_files_only,
            threads=embedding_threads,
        ))[0]
        vector = _vector_literal(query_vector)
        semantic_segments = _semantic_ids(db, "transcript_segments", meeting_id, vector, embedding_model, 28)
        semantic_memory = _semantic_ids(db, "memory_items", meeting_id, vector, embedding_model, 24)

        parsed_anchor, _parsed_window_start = parse_temporal_anchor(
            question, max((item["end_seconds"] for item in all_segments), default=0.0)
        )
        temporal_priority = intent in {"catch_up", "lost"} or anchor_seconds is not None or parsed_anchor is not None
        selected_segments = _select_semantic_segments(
            semantic_segments, lexical_segments, all_segments, question,
            temporal_priority=temporal_priority,
        )
        selected_ids = {item["id"] for item in selected_segments}

        memory_map = {item["id"]: item for item in all_memory}
        selected_memory: dict[str, dict[str, Any]] = {}
        if intent == "lost":
            latest_topic = max(
                (item for item in all_memory if item.get("item_type") == "topic"),
                key=lambda item: (item["start_seconds"], item["id"]),
                default=None,
            )
            if latest_topic is not None:
                selected_memory[latest_topic["id"]] = latest_topic
        for item_id, _score in semantic_memory[:24]:
            if item_id in memory_map:
                selected_memory[item_id] = memory_map[item_id]

        related_memory = [
            item for item in all_memory
            if set(map(str, item.get("source_segment_ids") or [])) & selected_ids
        ]
        related_memory.sort(
            key=lambda item: (
                len(set(map(str, item.get("source_segment_ids") or [])) & selected_ids),
                item["start_seconds"], item["id"],
            ),
            reverse=True,
        )
        for item in related_memory:
            if len(selected_memory) >= MAX_CONTEXT_MEMORIES:
                break
            selected_memory[item["id"]] = item
        for item in sorted(all_memory, key=lambda value: (value["start_seconds"], value["id"]), reverse=True):
            if len(selected_memory) >= MAX_CONTEXT_MEMORIES:
                break
            selected_memory[item["id"]] = item
        selected_memory_values = sorted(selected_memory.values(), key=lambda item: (item["start_seconds"], item["id"]))
        return selected_segments, selected_memory_values, "semantic_hybrid_local"
    except Exception as exc:
        db.rollback()
        logger.warning(
            "Local semantic retrieval unavailable for meeting %s (%s); using lexical/temporal retrieval",
            meeting_id, exc,
        )
        return lexical_fallback()
