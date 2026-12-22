"""Durable, cursor-based structured meeting-memory queue.

The transcript remains the source of truth. Jobs only advance a per-meeting cursor
after a provider response has been validated and persisted idempotently.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import and_, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from app.config import settings
from app.memory_service import (
    FINAL_RECONCILIATION_PROMPT_SUFFIX,
    MemoryCandidate,
    SYSTEM_PROMPT,
    _segment_to_context,
    extract_candidates,
    save_memory_candidates_in_session,
)
from app.models import Meeting, MeetingMemoryCursor, MemoryExtractionJob, TranscriptSegment

logger = logging.getLogger(__name__)
ACTIVE_STATUSES = ("queued", "processing")


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _after_cursor(created_at: datetime | None, segment_id: str | None):
    if created_at is None:
        return None
    if segment_id is None:
        return TranscriptSegment.created_at > created_at
    return or_(
        TranscriptSegment.created_at > created_at,
        and_(TranscriptSegment.created_at == created_at, TranscriptSegment.id > segment_id),
    )


def _at_or_before_target(created_at: datetime, segment_id: str):
    return or_(
        TranscriptSegment.created_at < created_at,
        and_(TranscriptSegment.created_at == created_at, TranscriptSegment.id <= segment_id),
    )


def serialize_job(job: MemoryExtractionJob) -> dict[str, Any]:
    return {
        "id": job.id,
        "meeting_id": job.meeting_id,
        "job_type": job.job_type,
        "status": job.status,
        "target_created_at": job.target_created_at.isoformat() if job.target_created_at else None,
        "target_segment_id": job.target_segment_id,
        "available_at": job.available_at.isoformat() if job.available_at else None,
        "attempt_count": job.attempt_count,
        "max_attempts": job.max_attempts,
        "processed_segments": job.processed_segments,
        "request_count": job.request_count,
        "estimated_input_tokens": job.estimated_input_tokens,
        "estimated_cost_usd": round(float(job.estimated_cost_usd or 0.0), 8),
        "actual_input_tokens": job.actual_input_tokens,
        "actual_output_tokens": job.actual_output_tokens,
        "actual_cost_usd": round(float(job.actual_cost_usd or 0.0), 8),
        "final_reconciliation_done": bool(job.final_reconciliation_done),
        "last_error": job.last_error,
        "created_at": job.created_at.isoformat() if job.created_at else None,
        "updated_at": job.updated_at.isoformat() if job.updated_at else None,
        "completed_at": job.completed_at.isoformat() if job.completed_at else None,
    }


def enqueue_memory_job(
    session_factory: sessionmaker[Session],
    meeting_id: str,
    job_type: str,
    *,
    min_segments: int | None = None,
    force: bool = False,
) -> dict[str, Any] | None:
    """Create or coalesce one durable job for the latest finalized transcript range."""
    if job_type not in {"incremental", "final", "manual"}:
        raise ValueError(f"Unsupported memory job type: {job_type}")

    with session_factory() as session:
        if session.get(Meeting, meeting_id) is None:
            return None
        latest = session.scalar(
            select(TranscriptSegment)
            .where(TranscriptSegment.meeting_id == meeting_id)
            .order_by(TranscriptSegment.created_at.desc(), TranscriptSegment.id.desc())
            .limit(1)
        )
        if latest is None:
            return None

        cursor = session.get(MeetingMemoryCursor, meeting_id)
        if cursor is None:
            candidate_cursor = MeetingMemoryCursor(meeting_id=meeting_id)
            try:
                with session.begin_nested():
                    session.add(candidate_cursor)
                    session.flush()
                cursor = candidate_cursor
            except IntegrityError:
                # Concurrent transcript/manual/end triggers may initialize the same cursor.
                cursor = session.get(MeetingMemoryCursor, meeting_id)
                if cursor is None:
                    raise

        filters = [TranscriptSegment.meeting_id == meeting_id]
        after = _after_cursor(cursor.last_segment_created_at, cursor.last_segment_id)
        if after is not None:
            filters.append(after)
        pending_count = int(session.scalar(
            select(func.count()).select_from(TranscriptSegment).where(*filters)
        ) or 0)
        # A final job is also a reconciliation pass over the recent meeting tail.
        # It must still be enqueued when incremental processing has already advanced
        # the cursor through the latest segment.
        if pending_count == 0 and job_type != "final":
            return None
        if job_type == "incremental" and not force:
            threshold = max(1, int(min_segments or settings.memory_incremental_min_segments))
            if pending_count < threshold:
                return None

        active = session.scalar(
            select(MemoryExtractionJob)
            .where(
                MemoryExtractionJob.meeting_id == meeting_id,
                MemoryExtractionJob.status.in_(ACTIVE_STATUSES),
            )
            .order_by(MemoryExtractionJob.created_at.desc())
            .limit(1)
            .with_for_update()
        )
        now = utc_now()
        if active is not None:
            # A meeting has one active cursor consumer. Coalesce all triggers into it so
            # incremental, final and manual jobs cannot process the same cursor concurrently.
            if (latest.created_at, latest.id) > (active.target_created_at, active.target_segment_id):
                active.target_created_at = latest.created_at
                active.target_segment_id = latest.id
            priority = {"incremental": 0, "final": 1, "manual": 2}
            if priority[job_type] > priority.get(active.job_type, 0):
                active.job_type = job_type
            active.updated_at = now
            session.commit()
            session.refresh(active)
            return serialize_job(active)

        if job_type == "final":
            # Include the high-water segment so a later delayed transcript flush can
            # trigger a fresh final pass after an earlier final job has succeeded.
            dedupe_key = f"final:{meeting_id}:{latest.id}"
        elif job_type == "manual":
            dedupe_key = f"manual:{meeting_id}:{latest.id}"
        else:
            dedupe_key = f"incremental:{meeting_id}:{cursor.last_segment_id or 'start'}:{latest.id}"

        existing = session.scalar(
            select(MemoryExtractionJob).where(MemoryExtractionJob.dedupe_key == dedupe_key)
        )
        if existing is not None:
            needs_requeue = existing.status in {"failed", "dead"} or (
                job_type == "final"
                and existing.status == "succeeded"
                and not existing.final_reconciliation_done
            )
            if needs_requeue:
                existing.status = "queued"
                existing.attempt_count = 0
                existing.available_at = now
                existing.last_error = None
                existing.locked_at = None
                existing.locked_by = None
                existing.completed_at = None
                if job_type == "final":
                    existing.final_reconciliation_done = False
                existing.target_created_at = latest.created_at
                existing.target_segment_id = latest.id
                existing.updated_at = now
                session.commit()
                session.refresh(existing)
            return serialize_job(existing)

        job = MemoryExtractionJob(
            meeting_id=meeting_id,
            job_type=job_type,
            status="queued",
            dedupe_key=dedupe_key,
            target_created_at=latest.created_at,
            target_segment_id=latest.id,
            max_attempts=max(1, int(settings.memory_job_max_attempts)),
            available_at=now,
            created_at=now,
            updated_at=now,
        )
        session.add(job)
        if job_type == "incremental":
            cursor.last_incremental_enqueued_at = now
            cursor.updated_at = now
        try:
            session.commit()
            session.refresh(job)
            return serialize_job(job)
        except IntegrityError:
            session.rollback()
            # A concurrent callback may have inserted the active job first. Coalesce
            # this trigger's high-water mark and priority into that winner; otherwise
            # a late transcript segment could remain below the new job's target until
            # another transcript callback happens to arrive.
            winner = session.scalar(
                select(MemoryExtractionJob)
                .where(
                    MemoryExtractionJob.meeting_id == meeting_id,
                    MemoryExtractionJob.status.in_(ACTIVE_STATUSES),
                )
                .limit(1)
                .with_for_update()
            )
            if winner is None:
                return None
            latest_after_rollback = session.get(TranscriptSegment, latest.id)
            changed = False
            if latest_after_rollback is not None and (
                latest_after_rollback.created_at, latest_after_rollback.id
            ) > (winner.target_created_at, winner.target_segment_id):
                winner.target_created_at = latest_after_rollback.created_at
                winner.target_segment_id = latest_after_rollback.id
                changed = True
            priority = {"incremental": 0, "final": 1, "manual": 2}
            if priority[job_type] > priority.get(winner.job_type, 0):
                winner.job_type = job_type
                changed = True
            if changed:
                winner.updated_at = utc_now()
                session.commit()
                session.refresh(winner)
            return serialize_job(winner)


def enqueue_incremental_memory_job(session_factory: sessionmaker[Session], meeting_id: str) -> dict[str, Any] | None:
    if not settings.memory_incremental_enabled:
        return None
    return enqueue_memory_job(session_factory, meeting_id, "incremental")


def enqueue_final_memory_job(session_factory: sessionmaker[Session], meeting_id: str) -> dict[str, Any] | None:
    return enqueue_memory_job(session_factory, meeting_id, "final", force=True)


def claim_next_memory_job(
    session_factory: sessionmaker[Session],
    *,
    worker_id: str,
) -> str | None:
    """Claim the oldest ready job. PostgreSQL workers use SKIP LOCKED."""
    now = utc_now()
    with session_factory() as session:
        statement = (
            select(MemoryExtractionJob)
            .where(
                MemoryExtractionJob.status == "queued",
                MemoryExtractionJob.available_at <= now,
            )
            .order_by(MemoryExtractionJob.created_at, MemoryExtractionJob.id)
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        job = session.scalar(statement)
        if job is None:
            return None
        job.status = "processing"
        job.locked_at = now
        job.locked_by = worker_id[:100]
        job.updated_at = now
        session.commit()
        return job.id


def recover_stale_memory_jobs(
    session_factory: sessionmaker[Session],
    *,
    lease_seconds: int | None = None,
) -> int:
    """Return expired processing leases to the queue after an API process restart."""
    cutoff = utc_now() - timedelta(seconds=max(30, int(lease_seconds or settings.memory_job_lease_seconds)))
    recovered = 0
    with session_factory() as session:
        stale = list(session.scalars(
            select(MemoryExtractionJob)
            .where(
                MemoryExtractionJob.status == "processing",
                MemoryExtractionJob.locked_at.is_not(None),
                MemoryExtractionJob.locked_at < cutoff,
            )
            .with_for_update(skip_locked=True)
        ).all())
        for job in stale:
            job.attempt_count += 1
            job.last_error = "Worker lease expired; the job will be retried safely."
            job.locked_at = None
            job.locked_by = None
            job.updated_at = utc_now()
            if job.attempt_count >= job.max_attempts:
                job.status = "dead"
                job.completed_at = utc_now()
            else:
                job.status = "queued"
                job.available_at = utc_now()
                job.completed_at = None
            recovered += 1
        if recovered:
            session.commit()
    return recovered


def _estimate_request_input_tokens(
    context: list[dict[str, object]],
    *,
    additional_system_instructions: str | None = None,
) -> int:
    """Estimate the complete request, including system instructions and JSON framing."""
    payload = json.dumps({"transcript_segments": context}, ensure_ascii=False)
    request_bytes = (
        len((SYSTEM_PROMPT + (additional_system_instructions or "")).encode("utf-8"))
        + len(payload.encode("utf-8"))
        + 512  # role/schema/response-format framing and a small safety margin
    )
    # UTF-8 bytes / 3 intentionally overestimates typical English token density.
    return max(1, math.ceil(request_bytes / 3))


def _estimated_request_cost_usd(input_tokens: int) -> float:
    input_rate = max(0.0, float(settings.memory_input_cost_per_million_tokens_usd))
    output_rate = max(0.0, float(settings.memory_output_cost_per_million_tokens_usd))
    output_reservation = max(512, min(8192, int(settings.memory_max_output_tokens)))
    return (
        max(0, int(input_tokens)) * input_rate
        + output_reservation * output_rate
    ) / 1_000_000


def _actual_usage_cost_usd(input_tokens: int, output_tokens: int) -> float:
    input_rate = max(0.0, float(settings.memory_input_cost_per_million_tokens_usd))
    output_rate = max(0.0, float(settings.memory_output_cost_per_million_tokens_usd))
    return (
        max(0, int(input_tokens)) * input_rate
        + max(0, int(output_tokens)) * output_rate
    ) / 1_000_000


def _is_output_truncation_error(message: str | None) -> bool:
    value = (message or "").casefold()
    return (
        "max completion tokens reached" in value
        or "max_output_tokens" in value and ("incomplete" in value or "truncat" in value)
        or "length limit" in value and "json" in value
    )


def _is_structured_schema_rejection(message: str | None) -> bool:
    value = (message or "").casefold()
    return "json_validate_failed" in value and not _is_output_truncation_error(value)


def _adaptive_batch_limits(
    *, batch_segments: int, overlap_segments: int, attempt_count: int, previous_error: str | None
) -> tuple[int, int]:
    """Shrink persisted retry batches only after deterministic JSON truncation.

    attempt_count and last_error are durable job fields, so a worker restart keeps
    the same reduced retry window. Every smaller-context call still passes through
    the normal durable request/token/cost reservation path.
    """
    if not _is_output_truncation_error(previous_error) or attempt_count <= 0:
        return max(1, batch_segments), max(0, overlap_segments)
    divisor = 2 ** min(attempt_count, 4)
    reduced_batch = max(1, batch_segments // divisor)
    reduced_overlap = min(max(0, overlap_segments), max(1, overlap_segments // divisor))
    return reduced_batch, reduced_overlap


def _load_next_batch(
    session_factory: sessionmaker[Session],
    job_id: str,
    *,
    batch_segments: int,
    overlap_segments: int,
    max_estimated_tokens: int,
) -> tuple[list[dict[str, object]], list[TranscriptSegment], int]:
    with session_factory() as session:
        job = session.get(MemoryExtractionJob, job_id)
        if job is None:
            return [], [], 0
        cursor = session.get(MeetingMemoryCursor, job.meeting_id)
        batch_segments, overlap_segments = _adaptive_batch_limits(
            batch_segments=batch_segments,
            overlap_segments=overlap_segments,
            attempt_count=int(job.attempt_count or 0),
            previous_error=job.last_error,
        )
        cursor_created_at = cursor.last_segment_created_at if cursor else None
        cursor_segment_id = cursor.last_segment_id if cursor else None
        new_filters = [
            TranscriptSegment.meeting_id == job.meeting_id,
            _at_or_before_target(job.target_created_at, job.target_segment_id),
        ]
        after = _after_cursor(cursor_created_at, cursor_segment_id)
        if after is not None:
            new_filters.append(after)
        new_rows = list(session.scalars(
            select(TranscriptSegment)
            .where(*new_filters)
            .order_by(TranscriptSegment.created_at, TranscriptSegment.id)
            .limit(max(1, batch_segments))
        ).all())
        if not new_rows:
            return [], [], 0

        overlap_rows: list[TranscriptSegment] = []
        if cursor_created_at is not None and overlap_segments > 0:
            overlap_filters = [
                TranscriptSegment.meeting_id == job.meeting_id,
                or_(
                    TranscriptSegment.created_at < cursor_created_at,
                    and_(TranscriptSegment.created_at == cursor_created_at, TranscriptSegment.id <= (cursor_segment_id or "")),
                ),
            ]
            overlap_rows = list(session.scalars(
                select(TranscriptSegment)
                .where(*overlap_filters)
                .order_by(TranscriptSegment.created_at.desc(), TranscriptSegment.id.desc())
                .limit(max(0, overlap_segments))
            ).all())
            overlap_rows.reverse()

        selected_new = list(new_rows)
        overlap = list(overlap_rows)
        while selected_new:
            context = [_segment_to_context(row) for row in [*overlap, *selected_new]]
            # Include the system prompt and request framing, not transcript JSON alone.
            estimate = _estimate_request_input_tokens(context)
            if estimate <= max_estimated_tokens:
                return context, selected_new, estimate
            if len(selected_new) > 1:
                selected_new.pop()
                continue
            if overlap:
                overlap.pop(0)
                continue
            # A single new segment alone is larger than the configured request cap.
            return context, selected_new, estimate
        return [], [], 0


def _load_final_reconciliation_context(
    session_factory: sessionmaker[Session],
    job_id: str,
    *,
    limit: int,
) -> tuple[str | None, list[dict[str, object]]]:
    """Load the bounded meeting tail for a final no-new-segments reconciliation."""
    with session_factory() as session:
        job = session.get(MemoryExtractionJob, job_id)
        if job is None:
            return None, []
        rows = list(session.scalars(
            select(TranscriptSegment)
            .where(
                TranscriptSegment.meeting_id == job.meeting_id,
                _at_or_before_target(job.target_created_at, job.target_segment_id),
            )
            .order_by(TranscriptSegment.created_at.desc(), TranscriptSegment.id.desc())
            .limit(max(1, limit))
        ).all())
        rows.reverse()
        return job.meeting_id, [_segment_to_context(row) for row in rows]


def _set_job_terminal(session: Session, job: MemoryExtractionJob, status: str, message: str | None = None) -> None:
    now = utc_now()
    job.status = status
    job.last_error = message
    job.locked_at = None
    job.locked_by = None
    job.updated_at = now
    job.completed_at = now if status in {"succeeded", "dead", "skipped"} else None


def _get_owned_job_for_update(
    session: Session,
    job_id: str,
    worker_id: str | None,
) -> MemoryExtractionJob | None:
    statement = select(MemoryExtractionJob).where(MemoryExtractionJob.id == job_id)
    if worker_id is not None:
        statement = statement.where(
            MemoryExtractionJob.status == "processing",
            MemoryExtractionJob.locked_by == worker_id[:100],
        )
    return session.scalar(statement.with_for_update())


async def process_claimed_memory_job(
    session_factory: sessionmaker[Session],
    job_id: str,
    *,
    api_key: str,
    model: str,
    base_url: str,
    worker_id: str | None = None,
) -> dict[str, Any]:
    """Process one bounded extraction request under a fenced worker lease.

    Final jobs have two durable stages: ingest all new transcript rows, then make
    one separate pass over the latest transcript window even when the cursor is
    already current. This lets the extractor reconcile the end-of-meeting state.
    """
    context, new_rows, estimated_tokens = _load_next_batch(
        session_factory,
        job_id,
        batch_segments=max(1, int(settings.memory_batch_segments)),
        overlap_segments=max(0, int(settings.memory_context_overlap_segments)),
        max_estimated_tokens=max(256, int(settings.memory_max_estimated_tokens_per_request)),
    )
    final_reconciliation = False
    if not new_rows:
        with session_factory() as session:
            job = _get_owned_job_for_update(session, job_id, worker_id)
            if job is None:
                return {"status": "lease_lost" if worker_id is not None else "missing"}
            final_reconciliation = (
                job.job_type == "final" and not job.final_reconciliation_done
            )
            meeting_id = job.meeting_id
            session.commit()

        if final_reconciliation:
            with session_factory() as session:
                retry_job = session.get(MemoryExtractionJob, job_id)
                retry_attempt_count = int(retry_job.attempt_count or 0) if retry_job else 0
                retry_error = retry_job.last_error if retry_job else None
            configured_tail_limit = max(
                12,
                min(
                    50,
                    max(1, int(settings.memory_batch_segments))
                    + max(0, int(settings.memory_context_overlap_segments)),
                ),
            )
            context_limit, _ = _adaptive_batch_limits(
                batch_segments=configured_tail_limit,
                overlap_segments=0,
                attempt_count=retry_attempt_count,
                previous_error=retry_error,
            )
            _, context = _load_final_reconciliation_context(
                session_factory, job_id, limit=context_limit
            )
            # Keep final reconciliation within the same per-request estimate cap.
            request_limit = max(256, int(settings.memory_max_estimated_tokens_per_request))
            while context and len(context) > 1:
                estimated_tokens = _estimate_request_input_tokens(
                    context,
                    additional_system_instructions=FINAL_RECONCILIATION_PROMPT_SUFFIX,
                )
                if estimated_tokens <= request_limit:
                    break
                context = context[1:]
            estimated_tokens = (
                _estimate_request_input_tokens(
                    context,
                    additional_system_instructions=FINAL_RECONCILIATION_PROMPT_SUFFIX,
                )
                if context else 0
            )
            if not context:
                with session_factory() as session:
                    job = _get_owned_job_for_update(session, job_id, worker_id)
                    if job is None:
                        return {"status": "lease_lost" if worker_id is not None else "missing"}
                    job.final_reconciliation_done = True
                    _set_job_terminal(session, job, "succeeded")
                    session.commit()
                    return serialize_job(job)
        else:
            with session_factory() as session:
                job = _get_owned_job_for_update(session, job_id, worker_id)
                if job is None:
                    return {"status": "lease_lost" if worker_id is not None else "missing"}
                _set_job_terminal(session, job, "succeeded")
                session.commit()
                return serialize_job(job)
    else:
        with session_factory() as session:
            job = session.get(MemoryExtractionJob, job_id)
            if job is None:
                return {"status": "missing"}
            meeting_id = job.meeting_id

    if estimated_tokens > max(256, int(settings.memory_max_estimated_tokens_per_request)):
        with session_factory() as session:
            job = _get_owned_job_for_update(session, job_id, worker_id)
            if job is not None:
                _set_job_terminal(
                    session,
                    job,
                    "dead",
                    "A transcript batch exceeds the per-request estimated token budget.",
                )
                session.commit()
                return serialize_job(job)
        return {"status": "lease_lost" if worker_id is not None else "missing"}

    with session_factory() as session:
        job = _get_owned_job_for_update(session, job_id, worker_id)
        if job is None:
            return {"status": "lease_lost" if worker_id is not None else "missing"}
        if final_reconciliation and (job.job_type != "final" or job.final_reconciliation_done):
            return {"status": "lease_lost" if worker_id is not None else "stale_stage"}
        cursor = session.get(MeetingMemoryCursor, job.meeting_id)
        if cursor is None:
            cursor = MeetingMemoryCursor(meeting_id=job.meeting_id)
            session.add(cursor)
            session.flush()
        max_requests = max(1, int(settings.memory_max_requests_per_meeting))
        max_tokens = max(256, int(settings.memory_max_estimated_tokens_per_meeting))
        max_cost = max(0.0, float(settings.memory_max_estimated_cost_usd_per_meeting))
        request_cost_reservation = _estimated_request_cost_usd(estimated_tokens)
        if cursor.requests_used >= max_requests:
            _set_job_terminal(session, job, "dead", "Per-meeting memory request budget exhausted.")
            session.commit()
            return serialize_job(job)
        if cursor.estimated_input_tokens_used + estimated_tokens > max_tokens:
            _set_job_terminal(session, job, "dead", "Per-meeting estimated input-token budget exhausted.")
            session.commit()
            return serialize_job(job)
        if max_cost > 0 and cursor.estimated_cost_usd_used + request_cost_reservation > max_cost + 1e-12:
            _set_job_terminal(session, job, "dead", "Per-meeting estimated provider-cost budget exhausted.")
            session.commit()
            return serialize_job(job)
        # Reserve before the network call so a process crash or retry cannot reset
        # request/token/cost accounting. Failed calls conservatively retain the reserve.
        cursor.requests_used += 1
        cursor.estimated_input_tokens_used += estimated_tokens
        cursor.estimated_cost_usd_used += request_cost_reservation
        cursor.updated_at = utc_now()
        job.request_count += 1
        job.estimated_input_tokens += estimated_tokens
        job.estimated_cost_usd += request_cost_reservation
        job.updated_at = utc_now()
        session.commit()
        meeting_id = job.meeting_id

    candidates: list[MemoryCandidate] = await extract_candidates(
        context,
        api_key=api_key,
        model=model,
        base_url=base_url,
        max_output_tokens=settings.memory_max_output_tokens,
        additional_system_instructions=(
            FINAL_RECONCILIATION_PROMPT_SUFFIX if final_reconciliation else None
        ),
    )

    actual_input_tokens = getattr(candidates, "input_tokens", None)
    actual_output_tokens = getattr(candidates, "output_tokens", None)
    usage_available = actual_input_tokens is not None and actual_output_tokens is not None
    actual_cost = (
        _actual_usage_cost_usd(actual_input_tokens, actual_output_tokens)
        if usage_available else 0.0
    )

    with session_factory() as session:
        job = _get_owned_job_for_update(session, job_id, worker_id)
        if job is None:
            # The lease may have expired while the provider was running. Do not let
            # a stale worker persist candidates or move the cursor.
            return {"status": "lease_lost"}
        cursor = session.get(MeetingMemoryCursor, meeting_id)
        if cursor is None:
            cursor = MeetingMemoryCursor(meeting_id=meeting_id)
            session.add(cursor)
            session.flush()

        # Persist evidence-backed items, cursor advancement, usage and final-stage
        # completion in one transaction. A crash cannot leave the queue state ahead
        # of the records it describes.
        saved = save_memory_candidates_in_session(
            session,
            meeting_id,
            context,
            candidates,
            model_name=model,
        )
        if new_rows:
            last_new = new_rows[-1]
            cursor.last_segment_created_at = last_new.created_at
            cursor.last_segment_id = last_new.id
            cursor.updated_at = utc_now()
            job.processed_segments += len(new_rows)
        if usage_available:
            cursor.actual_input_tokens_used += int(actual_input_tokens)
            cursor.actual_output_tokens_used += int(actual_output_tokens)
            cursor.actual_cost_usd_used += actual_cost
            job.actual_input_tokens += int(actual_input_tokens)
            job.actual_output_tokens += int(actual_output_tokens)
            job.actual_cost_usd += actual_cost

        job.attempt_count = 0
        job.last_error = None
        job.locked_at = None
        job.locked_by = None
        job.updated_at = utc_now()

        current_target_created_at = job.target_created_at
        current_target_id = job.target_segment_id
        remaining_filters = [
            TranscriptSegment.meeting_id == meeting_id,
            _at_or_before_target(current_target_created_at, current_target_id),
        ]
        after = _after_cursor(cursor.last_segment_created_at, cursor.last_segment_id)
        if after is not None:
            remaining_filters.append(after)
        remaining = int(session.scalar(
            select(func.count()).select_from(TranscriptSegment).where(*remaining_filters)
        ) or 0)

        if remaining:
            # A delayed final transcript flush may have extended the active job's
            # high-water mark while the provider request was in flight.
            job.status = "queued"
            job.available_at = utc_now()
            job.completed_at = None
        elif final_reconciliation:
            job.final_reconciliation_done = True
            _set_job_terminal(session, job, "succeeded")
        elif job.job_type == "final" and not job.final_reconciliation_done:
            # Ingestion caught up. Queue one distinct reconciliation pass over the
            # meeting tail, even when the cursor now equals the final high-water row.
            job.status = "queued"
            job.available_at = utc_now()
            job.completed_at = None
        else:
            _set_job_terminal(session, job, "succeeded")
        session.commit()
        return {**serialize_job(job), "saved_item_count": len(saved)}


def retry_memory_job(
    session_factory: sessionmaker[Session],
    job_id: str,
    error: Exception,
    *,
    worker_id: str | None = None,
) -> None:
    with session_factory() as session:
        job = _get_owned_job_for_update(session, job_id, worker_id)
        if job is None:
            return
        job.attempt_count += 1
        job.last_error = (str(error) or error.__class__.__name__)[:4000]
        job.locked_at = None
        job.locked_by = None
        job.updated_at = utc_now()
        if _is_structured_schema_rejection(job.last_error):
            # Retrying an unsupported/invalid schema unchanged cannot help and
            # needlessly consumes the meeting's request and spend budgets.
            _set_job_terminal(
                session, job, "dead",
                "Provider rejected the structured-output schema; verify model/schema compatibility. "
                + job.last_error,
            )
        elif job.attempt_count >= job.max_attempts:
            message = job.last_error
            if _is_output_truncation_error(message):
                message = (
                    "Structured output still exceeded the completion-token budget after adaptive batch reduction. "
                    "Increase MEMORY_MAX_OUTPUT_TOKENS or reduce MEMORY_BATCH_SEGMENTS. Original provider error: "
                    + message
                )
            _set_job_terminal(session, job, "dead", message)
        else:
            job.status = "queued"
            # Token truncation is deterministic for the same context. Requeue
            # promptly; the next durable attempt halves the transcript batch.
            delay = (
                2
                if _is_output_truncation_error(job.last_error)
                else min(30 * (2 ** max(0, job.attempt_count - 1)), 900)
            )
            job.available_at = utc_now() + timedelta(seconds=delay)
        session.commit()


def renew_memory_job_lease(
    session_factory: sessionmaker[Session],
    job_id: str,
    *,
    worker_id: str,
) -> bool:
    """Extend a claimed job lease while its provider request is still running."""
    now = utc_now()
    with session_factory() as session:
        job = session.scalar(
            select(MemoryExtractionJob).where(
                MemoryExtractionJob.id == job_id,
                MemoryExtractionJob.status == "processing",
                MemoryExtractionJob.locked_by == worker_id[:100],
            )
        )
        if job is None:
            return False
        job.locked_at = now
        job.updated_at = now
        session.commit()
        return True


def release_memory_job(
    session_factory: sessionmaker[Session],
    job_id: str,
    *,
    worker_id: str,
) -> bool:
    """Release a job immediately during graceful shutdown; crashes use lease expiry."""
    now = utc_now()
    with session_factory() as session:
        job = session.scalar(
            select(MemoryExtractionJob).where(
                MemoryExtractionJob.id == job_id,
                MemoryExtractionJob.status == "processing",
                MemoryExtractionJob.locked_by == worker_id[:100],
            )
        )
        if job is None:
            return False
        job.status = "queued"
        job.available_at = now
        job.locked_at = None
        job.locked_by = None
        job.updated_at = now
        session.commit()
        return True


async def _memory_job_lease_heartbeat(
    session_factory: sessionmaker[Session],
    job_id: str,
    *,
    worker_id: str,
    lease_seconds: int,
) -> None:
    interval = max(5.0, min(60.0, max(30, lease_seconds) / 3))
    while True:
        await asyncio.sleep(interval)
        try:
            still_owned = renew_memory_job_lease(session_factory, job_id, worker_id=worker_id)
        except Exception:
            logger.exception("Could not renew memory-job lease: job_id=%s", job_id)
            continue
        if not still_owned:
            return


async def memory_worker_loop(
    session_factory: sessionmaker[Session],
    *,
    worker_id: str = "memory-worker",
) -> None:
    """Poll durable jobs, periodically recover expired leases and renew active work."""
    try:
        recover_stale_memory_jobs(session_factory)
    except Exception:
        # Startup must not permanently kill the worker just because migrations or the
        # database are temporarily unavailable; periodic recovery below retries.
        logger.exception("Could not recover stale meeting-memory jobs at worker startup")
    poll_seconds = max(0.5, float(settings.memory_worker_poll_seconds))
    recovery_interval = max(10.0, min(30.0, poll_seconds * 10))
    loop = asyncio.get_running_loop()
    last_recovery = loop.time()
    while True:
        if loop.time() - last_recovery >= recovery_interval:
            try:
                recover_stale_memory_jobs(session_factory)
            except Exception:
                logger.exception("Could not recover expired meeting-memory jobs")
            last_recovery = loop.time()

        if not settings.memory_api_key:
            await asyncio.sleep(poll_seconds)
            continue
        try:
            job_id = claim_next_memory_job(session_factory, worker_id=worker_id)
        except Exception:
            logger.exception("Persistent memory queue is unavailable; worker will retry")
            await asyncio.sleep(max(poll_seconds, 5.0))
            continue
        if job_id is None:
            await asyncio.sleep(poll_seconds)
            continue

        heartbeat = asyncio.create_task(
            _memory_job_lease_heartbeat(
                session_factory,
                job_id,
                worker_id=worker_id,
                lease_seconds=settings.memory_job_lease_seconds,
            ),
            name=f"memory-job-lease-{job_id}",
        )
        try:
            await process_claimed_memory_job(
                session_factory,
                job_id,
                api_key=settings.memory_api_key,
                model=settings.memory_model,
                base_url=settings.memory_base_url,
                worker_id=worker_id,
            )
        except asyncio.CancelledError:
            try:
                release_memory_job(session_factory, job_id, worker_id=worker_id)
            except Exception:
                logger.exception("Could not release memory job during worker shutdown: job_id=%s", job_id)
            raise
        except Exception as exc:
            logger.exception("Memory extraction job failed: job_id=%s", job_id)
            try:
                retry_memory_job(session_factory, job_id, exc, worker_id=worker_id)
            except Exception:
                logger.exception("Could not persist memory-job retry state: job_id=%s", job_id)
                await asyncio.sleep(max(poll_seconds, 5.0))
        finally:
            heartbeat.cancel()
            try:
                await heartbeat
            except asyncio.CancelledError:
                pass
