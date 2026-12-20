from datetime import datetime, timedelta, timezone

import asyncio
from sqlalchemy import select

from app import memory_queue
from app.config import settings
from app.database import get_session_factory
from app.models import MeetingMemoryCursor, MemoryExtractionJob, TranscriptSegment
from test_health import client, create_session


def _factory():
    return __import__("app.main", fromlist=["app"]).app.dependency_overrides[get_session_factory]()


def _add_segments(meeting_id: str, count: int) -> list[str]:
    ids = []
    with _factory()() as session:
        base = datetime.now(timezone.utc)
        for index in range(count):
            segment = TranscriptSegment(
                meeting_id=meeting_id,
                text=f"Discussion point number {index}.",
                start_seconds=float(index * 2),
                end_seconds=float(index * 2 + 1),
            )
            segment.created_at = base + timedelta(milliseconds=index)
            session.add(segment)
            session.flush()
            ids.append(segment.id)
        session.commit()
    return ids


def test_incremental_jobs_are_batched_and_coalesced(client, monkeypatch):
    meeting = create_session(client, "Incremental queue")
    segment_ids = _add_segments(meeting["id"], 3)
    first = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "incremental", min_segments=3)
    second = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "incremental", min_segments=3)
    assert first is not None and second is not None
    assert first["id"] == second["id"]
    with _factory()() as session:
        jobs = list(session.scalars(select(MemoryExtractionJob).where(MemoryExtractionJob.meeting_id == meeting["id"])).all())
        assert len(jobs) == 1
        assert jobs[0].status == "queued"
        assert jobs[0].target_segment_id == segment_ids[-1]


def test_incremental_threshold_does_not_create_per_segment_jobs(client):
    meeting = create_session(client, "Threshold")
    _add_segments(meeting["id"], 2)
    assert memory_queue.enqueue_memory_job(_factory(), meeting["id"], "incremental", min_segments=3) is None
    with _factory()() as session:
        assert session.scalar(select(MemoryExtractionJob).where(MemoryExtractionJob.meeting_id == meeting["id"])) is None


def test_claimed_job_advances_cursor_only_after_extraction_succeeds(client, monkeypatch):
    meeting = create_session(client, "Cursor batch")
    segment_ids = _add_segments(meeting["id"], 5)
    job = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    assert job is not None
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-test")
    assert claimed == job["id"]
    seen_context_lengths = []

    async def fake_extract(context, **kwargs):
        seen_context_lengths.append(len(context))
        return []

    monkeypatch.setattr(memory_queue, "extract_candidates", fake_extract)
    monkeypatch.setattr(settings, "memory_batch_segments", 2)
    monkeypatch.setattr(settings, "memory_context_overlap_segments", 1)
    monkeypatch.setattr(settings, "memory_max_requests_per_meeting", 10)
    monkeypatch.setattr(settings, "memory_max_estimated_tokens_per_meeting", 10000)

    for index in range(3):
        result = asyncio.run(memory_queue.process_claimed_memory_job(
            _factory(), claimed, api_key="test", model="test-model", base_url="https://example.test/v1"
        ))
        if index < 2:
            assert result["status"] == "queued"
            claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-test")
            assert claimed == job["id"]
        else:
            assert result["status"] == "succeeded"

    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        stored_job = session.get(MemoryExtractionJob, job["id"])
        assert cursor.last_segment_id == segment_ids[-1]
        assert cursor.requests_used == 3
        assert stored_job.processed_segments == 5
        assert stored_job.request_count == 3
        assert stored_job.status == "succeeded"
    assert seen_context_lengths[0] == 2
    assert seen_context_lengths[1] >= 2  # prior-segment overlap + new segments


def test_job_retry_uses_bounded_exponential_backoff(client):
    meeting = create_session(client, "Retry")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-test")
    assert claimed == queued["id"]
    memory_queue.retry_memory_job(_factory(), claimed, RuntimeError("provider timeout"))
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        assert job.status == "queued"
        assert job.attempt_count == 1
        assert job.last_error == "provider timeout"
        available_at = job.available_at.replace(tzinfo=timezone.utc) if job.available_at.tzinfo is None else job.available_at
        assert available_at > datetime.now(timezone.utc)


def test_stale_processing_job_is_recovered_after_worker_restart(client):
    meeting = create_session(client, "Crash recovery")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-before-crash")
    assert claimed == queued["id"]
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        job.locked_at = datetime.now(timezone.utc) - timedelta(minutes=10)
        session.commit()
    assert memory_queue.recover_stale_memory_jobs(_factory(), lease_seconds=30) == 1
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        assert job.status == "queued"
        assert job.attempt_count == 1
        assert job.locked_at is None


def test_per_meeting_budget_stops_before_provider_call(client, monkeypatch):
    meeting = create_session(client, "Budget")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-test")
    monkeypatch.setattr(settings, "memory_max_requests_per_meeting", 1)
    monkeypatch.setattr(settings, "memory_max_estimated_tokens_per_meeting", 256)
    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        cursor.requests_used = 1
        session.commit()
    import asyncio
    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), claimed, api_key="test", model="test", base_url="https://example.test/v1"
    ))
    assert result["status"] == "dead"
    assert "budget" in result["last_error"].lower()


def test_one_active_job_per_meeting_promotes_incremental_to_final(client):
    meeting = create_session(client, "Coalesced final")
    _add_segments(meeting["id"], 3)
    incremental = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "incremental", min_segments=3)
    final = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    assert incremental is not None and final is not None
    assert incremental["id"] == final["id"]
    with _factory()() as session:
        active = list(session.scalars(
            select(MemoryExtractionJob).where(
                MemoryExtractionJob.meeting_id == meeting["id"],
                MemoryExtractionJob.status.in_(("queued", "processing")),
            )
        ).all())
        assert len(active) == 1
        assert active[0].job_type == "final"


def test_a_later_final_high_water_mark_gets_a_new_job_after_prior_final_succeeds(client, monkeypatch):
    meeting = create_session(client, "Late final transcript")
    first_ids = _add_segments(meeting["id"], 1)
    first = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-test")

    async def fake_extract(context, **kwargs):
        return []

    monkeypatch.setattr(memory_queue, "extract_candidates", fake_extract)
    monkeypatch.setattr(settings, "memory_batch_segments", 10)
    monkeypatch.setattr(settings, "memory_context_overlap_segments", 0)
    monkeypatch.setattr(settings, "memory_max_requests_per_meeting", 10)
    monkeypatch.setattr(settings, "memory_max_estimated_tokens_per_meeting", 10000)
    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), claimed, api_key="test", model="test", base_url="https://example.test/v1"
    ))
    assert result["status"] == "succeeded"

    later_ids = _add_segments(meeting["id"], 1)
    later = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    assert later is not None
    assert later["id"] != first["id"]
    assert later["target_segment_id"] == later_ids[-1]


def test_job_lease_can_be_renewed_and_released_on_shutdown(client):
    meeting = create_session(client, "Lease renewal")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-test")
    assert claimed == queued["id"]
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        job.locked_at = datetime.now(timezone.utc) - timedelta(minutes=10)
        session.commit()

    assert memory_queue.renew_memory_job_lease(_factory(), claimed, worker_id="worker-test") is True
    assert memory_queue.recover_stale_memory_jobs(_factory(), lease_seconds=30) == 0
    assert memory_queue.release_memory_job(_factory(), claimed, worker_id="worker-test") is True
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        assert job.status == "queued"
        assert job.locked_at is None
        assert job.locked_by is None


def test_oversized_overlap_is_trimmed_before_single_new_segment_is_rejected(client, monkeypatch):
    meeting = create_session(client, "Overlap trimming")
    ids = _add_segments(meeting["id"], 2)
    with _factory()() as session:
        older = session.get(TranscriptSegment, ids[0])
        older.text = "Earlier context " * 300
        session.commit()
    with _factory()() as session:
        cursor = MeetingMemoryCursor(
            meeting_id=meeting["id"],
            last_segment_created_at=session.get(TranscriptSegment, ids[0]).created_at,
            last_segment_id=ids[0],
        )
        session.add(cursor)
        session.commit()
    job = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    context, new_rows, estimate = memory_queue._load_next_batch(
        _factory(), job["id"], batch_segments=1, overlap_segments=1, max_estimated_tokens=300
    )
    assert [row.id for row in new_rows] == [ids[1]]
    assert [item["id"] for item in context] == [ids[1]]
    assert estimate <= 300


def test_worker_without_current_lease_cannot_reserve_budget_or_advance_cursor(client, monkeypatch):
    meeting = create_session(client, "Lease ownership")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-owner")
    assert claimed == queued["id"]
    called = False

    async def forbidden_extract(context, **kwargs):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(memory_queue, "extract_candidates", forbidden_extract)
    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), claimed, api_key="test", model="test", base_url="https://example.test/v1",
        worker_id="worker-impostor",
    ))
    assert result["status"] == "lease_lost"
    assert called is False
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        assert job.status == "processing"
        assert job.locked_by == "worker-owner"
        assert cursor is None or cursor.requests_used == 0
