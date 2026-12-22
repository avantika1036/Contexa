from datetime import datetime, timedelta, timezone

import asyncio
from sqlalchemy import select
import pytest

from app import memory_queue
from app.config import settings
from app.database import get_session_factory
from app.models import MeetingMemoryCursor, MemoryExtractionJob, MemoryItem, TranscriptSegment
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

    for index in range(4):
        result = asyncio.run(memory_queue.process_claimed_memory_job(
            _factory(), claimed, api_key="test", model="test-model", base_url="https://example.test/v1"
        ))
        if index < 3:
            assert result["status"] == "queued"
            claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-test")
            assert claimed == job["id"]
        else:
            assert result["status"] == "succeeded"

    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        stored_job = session.get(MemoryExtractionJob, job["id"])
        assert cursor.last_segment_id == segment_ids[-1]
        assert cursor.requests_used == 4
        assert stored_job.processed_segments == 5
        assert stored_job.request_count == 4
        assert stored_job.status == "succeeded"
        assert stored_job.final_reconciliation_done is True
    assert seen_context_lengths[0] == 2
    assert seen_context_lengths[1] >= 2  # prior-segment overlap + new segments
    assert seen_context_lengths[-1] == 5  # distinct end-of-meeting tail reconciliation


def test_final_job_is_enqueued_even_when_incremental_cursor_is_already_current(client):
    meeting = create_session(client, "Final pass after incremental catch-up")
    segment_ids = _add_segments(meeting["id"], 3)
    with _factory()() as session:
        latest = session.get(TranscriptSegment, segment_ids[-1])
        session.add(MeetingMemoryCursor(
            meeting_id=meeting["id"],
            last_segment_created_at=latest.created_at,
            last_segment_id=latest.id,
            requests_used=2,
        ))
        session.commit()

    final = memory_queue.enqueue_final_memory_job(_factory(), meeting["id"])
    assert final is not None
    assert final["job_type"] == "final"
    assert final["target_segment_id"] == segment_ids[-1]
    assert final["status"] == "queued"


def test_legacy_succeeded_final_job_is_requeued_for_new_reconciliation_stage(client):
    meeting = create_session(client, "Legacy final migration")
    segment_ids = _add_segments(meeting["id"], 1)
    with _factory()() as session:
        latest = session.get(TranscriptSegment, segment_ids[-1])
        session.add(MeetingMemoryCursor(
            meeting_id=meeting["id"],
            last_segment_created_at=latest.created_at,
            last_segment_id=latest.id,
        ))
        session.commit()

    old_final = memory_queue.enqueue_final_memory_job(_factory(), meeting["id"])
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, old_final["id"])
        job.status = "succeeded"  # Represents a completed pre-0012 final job.
        job.completed_at = datetime.now(timezone.utc)
        job.final_reconciliation_done = False
        session.commit()

    requeued = memory_queue.enqueue_final_memory_job(_factory(), meeting["id"])
    assert requeued is not None
    assert requeued["id"] == old_final["id"]
    assert requeued["status"] == "queued"
    assert requeued["final_reconciliation_done"] is False


def test_final_job_reconciles_recent_tail_without_advancing_current_cursor(client, monkeypatch):
    meeting = create_session(client, "Final tail reconciliation")
    segment_ids = _add_segments(meeting["id"], 4)
    with _factory()() as session:
        latest = session.get(TranscriptSegment, segment_ids[-1])
        session.add(MeetingMemoryCursor(
            meeting_id=meeting["id"],
            last_segment_created_at=latest.created_at,
            last_segment_id=latest.id,
            requests_used=3,
        ))
        session.commit()

    final = memory_queue.enqueue_final_memory_job(_factory(), meeting["id"])
    assert final is not None
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="final-tail-worker")
    assert claimed == final["id"]
    seen_context = []

    async def fake_extract(context, **kwargs):
        seen_context.extend(context)
        assert "Final tail-reconciliation pass" in (kwargs.get("additional_system_instructions") or "")
        return []

    monkeypatch.setattr(memory_queue, "extract_candidates", fake_extract)
    monkeypatch.setattr(settings, "memory_max_requests_per_meeting", 10)
    monkeypatch.setattr(settings, "memory_max_estimated_tokens_per_meeting", 10000)
    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), claimed, api_key="test", model="test-model",
        base_url="https://example.test/v1", worker_id="final-tail-worker",
    ))
    assert result["status"] == "succeeded"
    assert result["final_reconciliation_done"] is True
    assert len(seen_context) == 4
    assert [row["id"] for row in seen_context] == segment_ids

    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        job = session.get(MemoryExtractionJob, claimed)
        assert cursor.last_segment_id == segment_ids[-1]
        assert cursor.requests_used == 4
        assert job.processed_segments == 0
        assert job.final_reconciliation_done is True
        assert job.status == "succeeded"


def test_late_transcript_during_final_reconciliation_reopens_ingestion_before_completion(client, monkeypatch):
    meeting = create_session(client, "Late transcript during final tail pass")
    first_ids = _add_segments(meeting["id"], 2)
    with _factory()() as session:
        latest = session.get(TranscriptSegment, first_ids[-1])
        session.add(MeetingMemoryCursor(
            meeting_id=meeting["id"],
            last_segment_created_at=latest.created_at,
            last_segment_id=latest.id,
        ))
        session.commit()

    queued = memory_queue.enqueue_final_memory_job(_factory(), meeting["id"])
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="late-tail-worker")
    assert queued is not None and claimed == queued["id"]
    injected = {"done": False, "ids": []}

    async def extract_and_flush_late_segment(context, **kwargs):
        if not injected["done"]:
            injected["done"] = True
            injected["ids"] = _add_segments(meeting["id"], 1)
            promoted = memory_queue.enqueue_final_memory_job(_factory(), meeting["id"])
            assert promoted is not None and promoted["id"] == claimed
        return []

    monkeypatch.setattr(memory_queue, "extract_candidates", extract_and_flush_late_segment)
    monkeypatch.setattr(settings, "memory_max_requests_per_meeting", 10)
    monkeypatch.setattr(settings, "memory_max_estimated_tokens_per_meeting", 10000)

    first_pass = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), claimed, api_key="test", model="test-model",
        base_url="https://example.test/v1", worker_id="late-tail-worker",
    ))
    assert first_pass["status"] == "queued"
    assert first_pass["final_reconciliation_done"] is False

    # Process the late row, then perform a fresh final tail pass.
    next_claim = memory_queue.claim_next_memory_job(_factory(), worker_id="late-tail-worker")
    assert next_claim == claimed
    second_pass = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), next_claim, api_key="test", model="test-model",
        base_url="https://example.test/v1", worker_id="late-tail-worker",
    ))
    assert second_pass["status"] == "queued"
    next_claim = memory_queue.claim_next_memory_job(_factory(), worker_id="late-tail-worker")
    assert next_claim == claimed
    final_pass = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), next_claim, api_key="test", model="test-model",
        base_url="https://example.test/v1", worker_id="late-tail-worker",
    ))
    assert final_pass["status"] == "succeeded"
    assert final_pass["final_reconciliation_done"] is True

    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        job = session.get(MemoryExtractionJob, claimed)
        assert cursor.last_segment_id == injected["ids"][-1]
        assert job.processed_segments == 1
        assert job.final_reconciliation_done is True


def test_final_reconciliation_recovers_after_worker_restart(client, monkeypatch):
    meeting = create_session(client, "Restart during final reconciliation")
    segment_ids = _add_segments(meeting["id"], 2)
    with _factory()() as session:
        latest = session.get(TranscriptSegment, segment_ids[-1])
        session.add(MeetingMemoryCursor(
            meeting_id=meeting["id"],
            last_segment_created_at=latest.created_at,
            last_segment_id=latest.id,
            requests_used=1,
        ))
        session.commit()

    queued = memory_queue.enqueue_final_memory_job(_factory(), meeting["id"])
    old_claim = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-before-restart")
    assert queued is not None and old_claim == queued["id"]
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, old_claim)
        job.locked_at = datetime.now(timezone.utc) - timedelta(minutes=10)
        session.commit()

    assert memory_queue.recover_stale_memory_jobs(_factory(), lease_seconds=30) == 1
    new_claim = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-after-restart")
    assert new_claim == old_claim
    calls = []

    async def fake_extract(context, **kwargs):
        calls.append([row["id"] for row in context])
        return []

    monkeypatch.setattr(memory_queue, "extract_candidates", fake_extract)
    monkeypatch.setattr(settings, "memory_max_requests_per_meeting", 10)
    monkeypatch.setattr(settings, "memory_max_estimated_tokens_per_meeting", 10000)
    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), new_claim, api_key="test", model="test-model",
        base_url="https://example.test/v1", worker_id="worker-after-restart",
    ))
    assert result["status"] == "succeeded"
    assert result["final_reconciliation_done"] is True
    assert calls == [segment_ids]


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


def test_output_truncation_retry_shrinks_batch_durably(client, monkeypatch):
    meeting = create_session(client, "Adaptive output truncation retry")
    segment_ids = _add_segments(meeting["id"], 12)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "manual", force=True)
    assert queued is not None
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, queued["id"])
        job.attempt_count = 1
        job.last_error = (
            "Error code: 400 json_validate_failed: "
            "max completion tokens reached before generating a valid document"
        )
        session.commit()

    monkeypatch.setattr(settings, "memory_batch_segments", 8)
    monkeypatch.setattr(settings, "memory_context_overlap_segments", 4)
    context, new_rows, estimated = memory_queue._load_next_batch(
        _factory(), queued["id"], batch_segments=8, overlap_segments=4,
        max_estimated_tokens=100000,
    )
    assert len(new_rows) == 4  # first failed attempt used 8; retry halves the new rows
    assert [row.id for row in new_rows] == segment_ids[:4]
    assert len(context) == 4  # no prior cursor exists, so there is no overlap on the first batch
    assert estimated > 0


def test_structured_schema_rejection_is_not_retried_unchanged(client):
    meeting = create_session(client, "Schema rejection terminal")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "manual", force=True)
    assert queued is not None
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-schema-reject")
    assert claimed == queued["id"]

    memory_queue.retry_memory_job(
        _factory(), claimed, RuntimeError("400 json_validate_failed: schema is not supported"),
        worker_id="worker-schema-reject",
    )
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        assert job.status == "dead"
        assert job.attempt_count == 1
        assert "verify model/schema compatibility" in job.last_error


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
    assert result["status"] == "queued"  # ingestion is complete; final pass remains
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-test")
    assert claimed == first["id"]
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
        _factory(), job["id"], batch_segments=1, overlap_segments=1, max_estimated_tokens=1300
    )
    assert [row.id for row in new_rows] == [ids[1]]
    assert [item["id"] for item in context] == [ids[1]]
    assert estimate <= 1300
    # The estimate includes the system prompt, not just the transcript payload.
    assert estimate > 800


def test_worker_without_current_lease_cannot_reserve_budget_or_advance_cursor(client, monkeypatch):
    meeting = create_session(client, "Lease ownership")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "manual", force=True)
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


def test_memory_items_and_cursor_advance_are_one_atomic_commit(client, monkeypatch):
    from app.memory_service import MemoryCandidate

    meeting = create_session(client, "Atomic memory and cursor commit")
    segment_ids = _add_segments(meeting["id"], 1)
    segment_id = segment_ids[0]
    with _factory()() as session:
        segment = session.get(TranscriptSegment, segment_id)
        segment.text = "We agreed to review the launch checklist on Thursday."
        segment.speaker_id = 1
        segment.audio_channel = 0
        session.commit()

    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "manual", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-atomic")
    assert queued is not None and claimed == queued["id"]

    async def fake_extract(context, **kwargs):
        return [MemoryCandidate(
            item_type="action_item",
            title="Review launch checklist",
            content="Review the launch checklist on Thursday.",
            status="open",
            owner=None,
            evidence_quote="We agreed to review the launch checklist on Thursday.",
            source_segment_ids=[segment_id],
            related_entities=["launch checklist"],
            confidence=0.95,
        )]

    original_save = memory_queue.save_memory_candidates_in_session

    def save_then_fail(session, *args, **kwargs):
        # Simulate a database-side failure after the candidate has been flushed,
        # but before the queue transaction commits the cursor advancement.
        rows = original_save(session, *args, **kwargs)
        assert rows
        raise RuntimeError("simulated failure before atomic commit")

    monkeypatch.setattr(memory_queue, "extract_candidates", fake_extract)
    monkeypatch.setattr(memory_queue, "save_memory_candidates_in_session", save_then_fail)
    monkeypatch.setattr(settings, "memory_batch_segments", 10)
    monkeypatch.setattr(settings, "memory_context_overlap_segments", 0)
    monkeypatch.setattr(settings, "memory_max_requests_per_meeting", 10)
    monkeypatch.setattr(settings, "memory_max_estimated_tokens_per_meeting", 10000)

    with pytest.raises(RuntimeError, match="simulated failure"):
        asyncio.run(memory_queue.process_claimed_memory_job(
            _factory(), claimed, api_key="test", model="test-model", base_url="https://example.test/v1",
            worker_id="worker-atomic",
        ))

    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        job = session.get(MemoryExtractionJob, claimed)
        items = list(session.scalars(select(MemoryItem).where(MemoryItem.meeting_id == meeting["id"])).all())
        assert cursor is not None
        assert cursor.requests_used == 1  # The provider request reservation is conservative.
        assert cursor.last_segment_id is None
        assert job.status == "processing"
        assert items == []  # The flushed memory row rolled back with the cursor update.

    # A retry can now safely process the same transcript range and commit both.
    monkeypatch.setattr(memory_queue, "save_memory_candidates_in_session", original_save)
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        job.locked_at = datetime.now(timezone.utc) - timedelta(minutes=10)
        session.commit()
    assert memory_queue.recover_stale_memory_jobs(_factory(), lease_seconds=30) == 1
    with _factory()() as session:
        job = session.get(MemoryExtractionJob, claimed)
        job.available_at = datetime.now(timezone.utc)
        session.commit()
    claimed_again = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-retry")
    assert claimed_again == claimed
    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), claimed_again, api_key="test", model="test-model", base_url="https://example.test/v1",
        worker_id="worker-retry",
    ))
    assert result["status"] == "succeeded"
    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        items = list(session.scalars(select(MemoryItem).where(MemoryItem.meeting_id == meeting["id"])).all())
        assert cursor.last_segment_id == segment_id
        assert len(items) == 1


def test_request_token_estimate_includes_system_prompt():
    from app.memory_queue import _estimate_request_input_tokens
    from app.memory_service import SYSTEM_PROMPT

    context = [{"id": "segment-1", "text": "A short transcript."}]
    estimate = _estimate_request_input_tokens(context)
    payload_only = len(__import__("json").dumps(
        {"transcript_segments": context}, ensure_ascii=False
    ).encode("utf-8")) / 3
    assert estimate > len(SYSTEM_PROMPT.encode("utf-8")) / 3
    assert estimate > payload_only + 500
    final_estimate = _estimate_request_input_tokens(
        context,
        additional_system_instructions=memory_queue.FINAL_RECONCILIATION_PROMPT_SUFFIX,
    )
    assert final_estimate > estimate


def test_estimated_cost_budget_stops_before_provider_call(client, monkeypatch):
    meeting = create_session(client, "Cost budget")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "manual", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-cost-budget")
    assert queued is not None and claimed == queued["id"]
    monkeypatch.setattr(settings, "memory_max_estimated_cost_usd_per_meeting", 0.0000001)
    called = False

    async def forbidden_extract(context, **kwargs):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(memory_queue, "extract_candidates", forbidden_extract)
    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), claimed, api_key="test", model="test", base_url="https://example.test/v1"
    ))
    assert result["status"] == "dead"
    assert "cost budget" in result["last_error"].lower()
    assert called is False
    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        job = session.get(MemoryExtractionJob, claimed)
        assert cursor.estimated_cost_usd_used == 0
        assert job.estimated_cost_usd == 0


def test_provider_usage_and_list_price_cost_are_persisted(client, monkeypatch):
    from app.memory_service import ExtractedMemoryCandidates

    meeting = create_session(client, "Provider usage accounting")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "manual", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-provider-usage")
    assert queued is not None and claimed == queued["id"]

    async def fake_extract(context, **kwargs):
        return ExtractedMemoryCandidates([], input_tokens=111, output_tokens=12)

    monkeypatch.setattr(memory_queue, "extract_candidates", fake_extract)
    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), claimed, api_key="test", model="test", base_url="https://example.test/v1"
    ))
    assert result["status"] == "succeeded"
    expected_cost = (111 * 0.33 + 12 * 0.71) / 1_000_000
    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        job = session.get(MemoryExtractionJob, claimed)
        assert cursor.actual_input_tokens_used == 111
        assert cursor.actual_output_tokens_used == 12
        assert cursor.actual_cost_usd_used == pytest.approx(expected_cost)
        assert job.actual_input_tokens == 111
        assert job.actual_output_tokens == 12
        assert job.actual_cost_usd == pytest.approx(expected_cost)
        assert cursor.estimated_cost_usd_used > cursor.actual_cost_usd_used


def test_failed_provider_request_retains_cost_reservation_for_retry(client, monkeypatch):
    meeting = create_session(client, "Failed request reservation")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "manual", force=True)
    claimed = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-reservation")
    assert queued is not None and claimed == queued["id"]

    async def fail_extract(context, **kwargs):
        raise RuntimeError("simulated provider timeout")

    monkeypatch.setattr(memory_queue, "extract_candidates", fail_extract)
    with pytest.raises(RuntimeError, match="simulated provider timeout"):
        asyncio.run(memory_queue.process_claimed_memory_job(
            _factory(), claimed, api_key="test", model="test", base_url="https://example.test/v1"
        ))
    memory_queue.retry_memory_job(_factory(), claimed, RuntimeError("simulated provider timeout"))
    with _factory()() as session:
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        job = session.get(MemoryExtractionJob, claimed)
        assert cursor.requests_used == 1
        assert cursor.estimated_cost_usd_used > 0
        assert job.estimated_cost_usd == cursor.estimated_cost_usd_used
        assert job.status == "queued"
        assert job.attempt_count == 1


def test_retry_limit_moves_job_to_dead_and_clears_lease(client):
    meeting = create_session(client, "Retry limit")
    _add_segments(meeting["id"], 1)
    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    assert queued is not None

    with _factory()() as session:
        job = session.get(MemoryExtractionJob, queued["id"])
        job.max_attempts = 2
        session.commit()

    first_claim = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-retry-limit")
    assert first_claim == queued["id"]
    memory_queue.retry_memory_job(
        _factory(), first_claim, RuntimeError("first provider failure"), worker_id="worker-retry-limit"
    )

    with _factory()() as session:
        job = session.get(MemoryExtractionJob, queued["id"])
        assert job.status == "queued"
        job.available_at = datetime.now(timezone.utc) - timedelta(seconds=1)
        session.commit()

    second_claim = memory_queue.claim_next_memory_job(_factory(), worker_id="worker-retry-limit")
    assert second_claim == queued["id"]
    memory_queue.retry_memory_job(
        _factory(), second_claim, RuntimeError("second provider failure"), worker_id="worker-retry-limit"
    )

    with _factory()() as session:
        job = session.get(MemoryExtractionJob, queued["id"])
        assert job.status == "dead"
        assert job.attempt_count == 2
        assert job.last_error == "second provider failure"
        assert job.locked_at is None
        assert job.locked_by is None
        assert job.completed_at is not None


def test_old_worker_cannot_commit_after_lease_is_recovered_and_reclaimed(client, monkeypatch):
    from app.memory_service import MemoryCandidate

    meeting = create_session(client, "Fenced stale worker")
    segment_ids = _add_segments(meeting["id"], 1)
    segment_id = segment_ids[0]
    with _factory()() as session:
        segment = session.get(TranscriptSegment, segment_id)
        segment.text = "We agreed to publish the release notes on Friday."
        segment.speaker_id = 2
        segment.audio_channel = 0
        session.commit()

    queued = memory_queue.enqueue_memory_job(_factory(), meeting["id"], "final", force=True)
    old_claim = memory_queue.claim_next_memory_job(_factory(), worker_id="old-worker")
    assert queued is not None and old_claim == queued["id"]

    async def extract_while_lease_changes(context, **kwargs):
        # Model a long-running provider call whose lease expires while it is in flight.
        with _factory()() as session:
            job = session.get(MemoryExtractionJob, old_claim)
            job.locked_at = datetime.now(timezone.utc) - timedelta(minutes=5)
            session.commit()
        assert memory_queue.recover_stale_memory_jobs(_factory(), lease_seconds=30) == 1
        new_claim = memory_queue.claim_next_memory_job(_factory(), worker_id="new-worker")
        assert new_claim == old_claim
        return [MemoryCandidate(
            item_type="decision",
            title="Publish release notes",
            content="The team agreed to publish the release notes on Friday.",
            status="accepted",
            decision_state="decided",
            owner=None,
            evidence_quote="We agreed to publish the release notes on Friday.",
            source_segment_ids=[segment_id],
            related_entities=["release notes"],
            confidence=0.98,
        )]

    monkeypatch.setattr(memory_queue, "extract_candidates", extract_while_lease_changes)
    monkeypatch.setattr(settings, "memory_batch_segments", 10)
    monkeypatch.setattr(settings, "memory_context_overlap_segments", 0)
    monkeypatch.setattr(settings, "memory_max_requests_per_meeting", 10)
    monkeypatch.setattr(settings, "memory_max_estimated_tokens_per_meeting", 10000)

    result = asyncio.run(memory_queue.process_claimed_memory_job(
        _factory(), old_claim, api_key="test", model="test-model",
        base_url="https://example.test/v1", worker_id="old-worker",
    ))
    assert result["status"] == "lease_lost"

    with _factory()() as session:
        job = session.get(MemoryExtractionJob, old_claim)
        cursor = session.get(MeetingMemoryCursor, meeting["id"])
        items = list(session.scalars(select(MemoryItem).where(
            MemoryItem.meeting_id == meeting["id"]
        )).all())
        assert job.status == "processing"
        assert job.locked_by == "new-worker"
        assert cursor is not None
        assert cursor.last_segment_id is None
        assert items == []


def test_memory_extractor_preserves_provider_usage_metadata(monkeypatch):
    import sys
    from types import SimpleNamespace
    from app.memory_service import extract_candidates, MemoryExtractionResult

    calls = {}

    class FakeResponses:
        async def parse(self, **kwargs):
            calls.update(kwargs)
            return SimpleNamespace(
                output_parsed=MemoryExtractionResult(items=[]),
                usage=SimpleNamespace(input_tokens=321, output_tokens=17),
            )

    client_kwargs = {}

    class FakeClient:
        def __init__(self, **kwargs):
            client_kwargs.update(kwargs)
            self.responses = FakeResponses()

        async def close(self):
            return None

    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(AsyncOpenAI=FakeClient))
    result = asyncio.run(extract_candidates(
        [{"id": "segment-1", "text": "We will review the issue."}],
        api_key="test-key",
        model="test-model",
        base_url="https://example.test/v1",
    ))
    assert result == []
    assert result.input_tokens == 321
    assert result.output_tokens == 17
    assert calls["max_output_tokens"] == settings.memory_max_output_tokens
    assert "reasoning" not in calls  # non-Groq providers keep their own defaults

    groq_calls = {}
    class GroqResponses:
        async def parse(self, **kwargs):
            groq_calls.update(kwargs)
            return SimpleNamespace(
                output_parsed=MemoryExtractionResult(items=[]),
                usage=SimpleNamespace(input_tokens=123, output_tokens=8),
            )
    class GroqClient:
        def __init__(self, **kwargs):
            self.responses = GroqResponses()
        async def close(self):
            return None
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(AsyncOpenAI=GroqClient))
    asyncio.run(extract_candidates(
        [{"id": "segment-2", "text": "The team selected PostgreSQL."}],
        api_key="test-key", model="openai/gpt-oss-120b",
        base_url="https://api.groq.com/openai/v1", max_output_tokens=4096,
    ))
    assert groq_calls["max_output_tokens"] == 4096
    assert groq_calls["reasoning"] == {"effort": "low"}
    # Queue-level retries are durable and budgeted; SDK retries would issue
    # untracked provider requests behind one reservation.
    assert client_kwargs["max_retries"] == 0
