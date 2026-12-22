from datetime import datetime, timezone

from app.database import get_session_factory
from app.memory_service import MemoryCandidate, save_memory_candidates
from app.models import MemoryItem, TranscriptSegment
from test_health import client, create_session


def _factory():
    return __import__("app.main", fromlist=["app"]).app.dependency_overrides[get_session_factory]()


def _segment(
    meeting_id: str,
    text: str,
    *,
    speaker_id: int = 1,
    audio_channel: int = 0,
    start_seconds: float = 10.0,
    end_seconds: float = 13.0,
    words: list[dict] | None = None,
) -> dict:
    with _factory()() as session:
        row = TranscriptSegment(
            meeting_id=meeting_id,
            text=text,
            start_seconds=start_seconds,
            end_seconds=end_seconds,
            speaker_id=speaker_id,
            audio_channel=audio_channel,
            words=words,
            created_at=datetime.now(timezone.utc),
        )
        session.add(row)
        session.commit()
        session.refresh(row)
        return {
            "id": row.id,
            "text": row.text,
            "start_seconds": row.start_seconds,
            "end_seconds": row.end_seconds,
            "speaker_id": row.speaker_id,
            "audio_channel": row.audio_channel,
        }


def _candidate(
    *,
    item_type: str,
    title: str,
    content: str,
    status: str,
    quote: str,
    segment_id: str,
    owner: str | None = None,
    decision_state: str | None = None,
    due_date_text: str | None = None,
    stance: str | None = None,
    related_item_titles: list[str] | None = None,
) -> MemoryCandidate:
    return MemoryCandidate(
        item_type=item_type,
        title=title,
        content=content,
        status=status,
        decision_state=decision_state,
        owner=owner,
        due_date_text=due_date_text,
        stance=stance,
        evidence_quote=quote,
        source_segment_ids=[segment_id],
        related_entities=["release"],
        related_item_titles=related_item_titles or [],
        confidence=0.95,
    )


def test_quote_level_word_timestamps_and_attribution_come_from_persisted_transcript(client):
    meeting = create_session(client, "Quote-level timing")
    words = [
        {"word": "We", "punctuated_word": "We", "start": 10.1, "end": 10.2, "speaker": 6},
        {"word": "should", "punctuated_word": "should", "start": 10.21, "end": 10.5, "speaker": 6},
        {"word": "definitely", "punctuated_word": "definitely", "start": 10.6, "end": 11.2, "speaker": 6},
        {"word": "ship", "punctuated_word": "ship", "start": 11.3, "end": 11.7, "speaker": 6},
        {"word": "the", "punctuated_word": "the", "start": 11.8, "end": 12.0, "speaker": 6},
        {"word": "beta", "punctuated_word": "beta", "start": 12.1, "end": 12.5, "speaker": 6},
        {"word": "on", "punctuated_word": "on", "start": 12.6, "end": 12.7, "speaker": 6},
        {"word": "Friday.", "punctuated_word": "Friday.", "start": 12.8, "end": 13.5, "speaker": 6},
    ]
    segment = _segment(
        meeting["id"],
        "We should definitely ship the beta on Friday.",
        speaker_id=6,
        audio_channel=0,
        start_seconds=10.0,
        end_seconds=14.0,
        words=words,
    )
    candidate = _candidate(
        item_type="decision",
        title="Ship beta",
        content="The team agreed to ship the beta.",
        status="accepted",
        quote="ship the beta",
        segment_id=segment["id"],
        decision_state="decided",
    )
    # Context metadata is intentionally forged; saved attribution must come from
    # the persisted transcript row, not model/caller supplied metadata.
    forged_context = [{
        **segment,
        "speaker_id": 99,
        "audio_channel": 1,
        "start_seconds": 0.0,
        "end_seconds": 100.0,
    }]
    saved = save_memory_candidates(
        _factory(), meeting["id"], forged_context, [candidate], model_name="test-model"
    )[0]
    assert saved["speaker_id"] == 6
    assert saved["audio_channel"] == 0
    assert saved["start_seconds"] == 10.0  # complete cited source range
    assert saved["end_seconds"] == 14.0
    assert saved["evidence_start_seconds"] == 11.3  # exact quote window from word timings
    assert saved["evidence_end_seconds"] == 12.5
    assert saved["evidence_segment_ids"] == [segment["id"]]


def test_multilingual_nfc_quote_spanning_adjacent_segments_is_validated(client):
    meeting = create_session(client, "Unicode evidence")
    first = _segment(
        meeting["id"],
        "Cafe\u0301 is",
        speaker_id=2,
        audio_channel=0,
        start_seconds=3.0,
        end_seconds=3.8,
    )
    second = _segment(
        meeting["id"],
        "a good choice.",
        speaker_id=2,
        audio_channel=0,
        start_seconds=3.9,
        end_seconds=4.8,
    )
    candidate = MemoryCandidate(
        item_type="fact",
        title="Café selected",
        content="Café is a good choice.",
        status="active",
        decision_state=None,
        owner=None,
        due_date_text=None,
        stance=None,
        evidence_quote="Café is a good choice.",
        source_segment_ids=[first["id"], second["id"]],
        related_entities=["Café"],
        related_item_titles=[],
        confidence=0.92,
    )
    saved = save_memory_candidates(
        _factory(), meeting["id"], [first, second], [candidate], model_name="test-model"
    )[0]
    assert saved["evidence_segment_ids"] == [first["id"], second["id"]]
    assert saved["speaker_id"] == 2
    assert saved["audio_channel"] == 0
    assert saved["start_seconds"] == 3.0
    assert saved["end_seconds"] == 4.8
    assert saved["evidence_start_seconds"] == 3.0
    assert saved["evidence_end_seconds"] == 4.8


def test_memory_evidence_requires_persisted_transcript_source_rows(client):
    meeting = create_session(client, "Persisted provenance")
    candidate = MemoryCandidate(
        item_type="fact",
        title="Unpersisted source",
        content="This must not be stored.",
        status="active",
        decision_state=None,
        owner=None,
        due_date_text=None,
        stance=None,
        evidence_quote="This sentence only exists in fabricated context.",
        source_segment_ids=["not-a-real-segment"],
        related_entities=[],
        related_item_titles=[],
        confidence=0.99,
    )
    saved = save_memory_candidates(
        _factory(), meeting["id"],
        [{"id": "not-a-real-segment", "text": "This sentence only exists in fabricated context.",
          "start_seconds": 1.0, "end_seconds": 2.0, "speaker_id": 1, "audio_channel": 0}],
        [candidate], model_name="test-model",
    )
    assert saved == []


def test_action_item_tracks_explicit_deadline_and_evidence_backed_completion(client):
    meeting = create_session(client, "Action lifecycle")
    first_segment = _segment(
        meeting["id"],
        "I will prepare the launch checklist by next Friday.",
        speaker_id=3,
        audio_channel=1,
    )
    first = _candidate(
        item_type="action_item",
        title="Prepare launch checklist",
        content="Prepare the launch checklist.",
        status="active",
        quote="I will prepare the launch checklist by next Friday.",
        segment_id=first_segment["id"],
        owner="Avantika",
        due_date_text="by next Friday",
        related_item_titles=["Launch decision"],
    )
    saved = save_memory_candidates(
        _factory(), meeting["id"], [first_segment], [first], model_name="test-model"
    )[0]
    assert saved["status"] == "active"
    assert saved["due_date_text"] == "by next Friday"
    assert saved["lifecycle_history"][0]["field"] == "status"
    assert saved["lifecycle_history"][0]["evidence_segment_ids"] == [first_segment["id"]]
    assert saved["speaker_id"] == 3
    assert saved["audio_channel"] == 1

    completion_segment = _segment(
        meeting["id"],
        "I have completed the launch checklist.",
        speaker_id=4,
        audio_channel=0,
    )
    completion = _candidate(
        item_type="action_item",
        title="Prepare launch checklist",
        content="The launch checklist is complete.",
        status="completed",
        quote="I have completed the launch checklist.",
        segment_id=completion_segment["id"],
        owner=None,
        related_item_titles=["Release readiness"],
    )
    updated = save_memory_candidates(
        _factory(), meeting["id"], [completion_segment], [completion], model_name="test-model"
    )[0]
    assert updated["status"] == "completed"
    assert updated["owner"] == "Avantika"  # absent owners never erase an explicit owner
    assert updated["due_date_text"] == "by next Friday"  # later batches do not erase deadlines
    assert updated["evidence_quote"] == "I have completed the launch checklist."
    assert updated["speaker_id"] == 4
    assert updated["audio_channel"] == 0
    assert updated["related_item_titles"] == ["Launch decision", "Release readiness"]
    assert [event["to"] for event in updated["lifecycle_history"] if event["field"] == "status"] == [
        "active",
        "completed",
    ]

    stale_segment = _segment(meeting["id"], "I will prepare the launch checklist.")
    stale = _candidate(
        item_type="action_item",
        title="Prepare launch checklist",
        content="The task is still in progress.",
        status="active",
        quote="I will prepare the launch checklist.",
        segment_id=stale_segment["id"],
    )
    after_stale = save_memory_candidates(
        _factory(), meeting["id"], [stale_segment], [stale], model_name="test-model"
    )[0]
    assert after_stale["status"] == "completed"
    assert after_stale["content"] == "The launch checklist is complete."
    assert after_stale["evidence_quote"] == "I have completed the launch checklist."
    assert len(after_stale["lifecycle_history"]) == 2


def test_decision_state_history_does_not_regress_on_stale_overlap(client):
    meeting = create_session(client, "Decision lifecycle")
    proposed_segment = _segment(meeting["id"], "We should use PostgreSQL for the meeting store.")
    proposed = _candidate(
        item_type="decision",
        title="Use PostgreSQL for meeting storage",
        content="PostgreSQL is proposed for meeting storage.",
        status="proposed",
        decision_state="proposed",
        quote="We should use PostgreSQL for the meeting store.",
        segment_id=proposed_segment["id"],
    )
    save_memory_candidates(
        _factory(), meeting["id"], [proposed_segment], [proposed], model_name="test-model"
    )

    decided_segment = _segment(meeting["id"], "Agreed, we will use PostgreSQL for meeting storage.")
    decided = _candidate(
        item_type="decision",
        title="Use PostgreSQL for meeting storage",
        content="The team agreed to use PostgreSQL for meeting storage.",
        status="accepted",
        decision_state="decided",
        quote="Agreed, we will use PostgreSQL for meeting storage.",
        segment_id=decided_segment["id"],
    )
    final = save_memory_candidates(
        _factory(), meeting["id"], [decided_segment], [decided], model_name="test-model"
    )[0]
    assert final["decision_state"] == "decided"
    assert [event["to"] for event in final["lifecycle_history"] if event["field"] == "decision_state"] == [
        "proposed",
        "decided",
    ]

    stale_segment = _segment(meeting["id"], "We are still discussing PostgreSQL for meeting storage.")
    stale = _candidate(
        item_type="decision",
        title="Use PostgreSQL for meeting storage",
        content="The team is discussing PostgreSQL.",
        status="proposed",
        decision_state="discussing",
        quote="We are still discussing PostgreSQL for meeting storage.",
        segment_id=stale_segment["id"],
    )
    after_stale = save_memory_candidates(
        _factory(), meeting["id"], [stale_segment], [stale], model_name="test-model"
    )[0]
    assert after_stale["decision_state"] == "decided"
    assert after_stale["content"] == "The team agreed to use PostgreSQL for meeting storage."
    assert after_stale["evidence_quote"] == "Agreed, we will use PostgreSQL for meeting storage."
    assert len([event for event in after_stale["lifecycle_history"] if event["field"] == "decision_state"]) == 2


def test_arguments_keep_stance_and_related_memory_titles(client):
    meeting = create_session(client, "Argument relations")
    segment = _segment(meeting["id"], "The main advantage of PostgreSQL is reliable transactions.")
    candidate = _candidate(
        item_type="argument",
        title="Reliable transactions support PostgreSQL",
        content="Reliable transactions are an argument in favor of PostgreSQL.",
        status="active",
        quote="The main advantage of PostgreSQL is reliable transactions.",
        segment_id=segment["id"],
        stance="supporting",
        related_item_titles=["Use PostgreSQL for meeting storage", "Database selection"],
    )
    saved = save_memory_candidates(
        _factory(), meeting["id"], [segment], [candidate], model_name="test-model"
    )[0]
    assert saved["stance"] == "supporting"
    assert saved["related_item_titles"] == [
        "Use PostgreSQL for meeting storage",
        "Database selection",
    ]


def test_lifecycle_history_is_bounded_to_fifty_entries():
    from app.memory_service import _append_lifecycle_event

    history = []
    for index in range(75):
        history = _append_lifecycle_event(history, {"to": str(index)})
    assert len(history) == 50
    assert history[0]["to"] == "25"
    assert history[-1]["to"] == "74"


def test_decision_status_decided_is_valid_and_terminal(client):
    from app.memory_service import save_memory_candidates

    meeting = create_session(client, "Decision status schema regression")
    decided_segment = _segment(
        meeting["id"],
        "We have decided to use PostgreSQL for version one.",
        speaker_id=2,
        audio_channel=0,
    )
    decided_candidate = _candidate(
        item_type="decision",
        title="Use PostgreSQL for version one",
        content="The team decided to use PostgreSQL for version one.",
        status="decided",
        decision_state="decided",
        quote="We have decided to use PostgreSQL for version one.",
        segment_id=decided_segment["id"],
    )
    saved = save_memory_candidates(
        _factory(), meeting["id"], [decided_segment], [decided_candidate], model_name="test-model"
    )[0]
    assert saved["status"] == "decided"
    assert saved["decision_state"] == "decided"

    stale_segment = _segment(
        meeting["id"], "We are still discussing PostgreSQL for version one."
    )
    stale_candidate = _candidate(
        item_type="decision",
        title="Use PostgreSQL for version one",
        content="The team is still discussing PostgreSQL.",
        status="proposed",
        decision_state="discussing",
        quote="We are still discussing PostgreSQL for version one.",
        segment_id=stale_segment["id"],
    )
    after_stale = save_memory_candidates(
        _factory(), meeting["id"], [stale_segment], [stale_candidate], model_name="test-model"
    )[0]
    assert after_stale["status"] == "decided"
    assert after_stale["decision_state"] == "decided"
    assert after_stale["evidence_quote"] == "We have decided to use PostgreSQL for version one."


def test_provider_status_labels_are_normalized_before_persistence():
    base = {
        "title": "Database choice",
        "content": "The team is evaluating the database choice.",
        "owner": None,
        "due_date_text": None,
        "stance": None,
        "evidence_quote": "We are discussing the database choice.",
        "source_segment_ids": ["segment-1"],
        "related_entities": [],
        "related_item_titles": [],
        "confidence": 0.9,
    }

    discussing = MemoryCandidate(
        **base, item_type="decision", status="discussing", decision_state="discussing"
    )
    tentative = MemoryCandidate(
        **base, item_type="decision", status="tentative", decision_state="tentative"
    )
    decided = MemoryCandidate(
        **base, item_type="decision", status="decided", decision_state="decided"
    )
    unknown = MemoryCandidate(
        **base, item_type="action_item", status="in_review", decision_state=None
    )
    non_decision_decided = MemoryCandidate(
        **base, item_type="topic", status="decided", decision_state=None
    )

    assert discussing.status == "proposed"
    assert tentative.status == "proposed"
    assert decided.status == "decided"
    assert unknown.status == "unknown"
    assert non_decision_decided.status == "unknown"


def test_provider_status_schema_is_not_a_brittle_enum():
    status_schema = MemoryCandidate.model_json_schema()["properties"]["status"]
    assert status_schema["type"] == "string"
    assert "enum" not in status_schema



def test_decided_status_prompt_is_consistent_and_compact():
    from app.memory_service import SYSTEM_PROMPT

    assert "decided (decision only)" in SYSTEM_PROMPT
    assert 'status may be "decided"' not in SYSTEM_PROMPT


def test_evidence_identity_collapses_title_variants_but_keeps_same_words_in_distinct_segments(client):
    from sqlalchemy import select

    meeting = create_session(client, "Evidence-first deduplication")
    shared = _segment(
        meeting["id"],
        "We have decided to use PostgreSQL for the initial database.",
        speaker_id=5,
        audio_channel=0,
        start_seconds=20.0,
        end_seconds=24.0,
    )
    quote = "We have decided to use PostgreSQL for the initial database."
    candidates = [
        _candidate(
            item_type="decision",
            title="Select PostgreSQL as current option",
            content="The team selected PostgreSQL.",
            status="decided",
            decision_state="decided",
            quote=quote,
            segment_id=shared["id"],
        ),
        _candidate(
            item_type="decision",
            title="Use PostgreSQL as primary database",
            content="PostgreSQL is the selected primary database.",
            status="decided",
            decision_state="decided",
            quote=quote,
            segment_id=shared["id"],
        ),
    ]
    saved = save_memory_candidates(
        _factory(), meeting["id"], [shared], candidates, model_name="test-model"
    )
    assert len({item["id"] for item in saved}) == 1

    repeated = _segment(
        meeting["id"],
        quote,
        speaker_id=5,
        audio_channel=0,
        start_seconds=40.0,
        end_seconds=44.0,
    )
    repeated_candidate = _candidate(
        item_type="decision",
        title="Choose PostgreSQL for database",
        content="The team again stated that PostgreSQL is selected.",
        status="decided",
        decision_state="decided",
        quote=quote,
        segment_id=repeated["id"],
    )
    save_memory_candidates(
        _factory(), meeting["id"], [repeated], [repeated_candidate], model_name="test-model"
    )

    with _factory()() as session:
        rows = list(session.scalars(select(MemoryItem).where(
            MemoryItem.meeting_id == meeting["id"],
            MemoryItem.item_type == "decision",
        )).all())
    assert len(rows) == 2
    assert {tuple(row.evidence_segment_ids) for row in rows} == {
        (shared["id"],),
        (repeated["id"],),
    }


def test_reconcile_persisted_evidence_duplicates_is_safe_and_preserves_history(client):
    from sqlalchemy import select
    from app.memory_service import reconcile_memory_duplicates
    from app.memory_service import _dedupe_key

    meeting = create_session(client, "Legacy duplicate reconciliation")
    evidence = _segment(
        meeting["id"],
        "We have decided to postpone single sign on to portion two.",
        speaker_id=7,
        audio_channel=0,
        start_seconds=50.0,
        end_seconds=55.0,
    )
    quote = evidence["text"]
    history_one = [{
        "field": "decision_state", "from": None, "to": "decided",
        "recorded_at": "2026-12-22T10:00:00+00:00", "evidence_quote": quote,
        "evidence_segment_ids": [evidence["id"]], "speaker_id": 7,
        "audio_channel": 0, "start_seconds": 50.0, "end_seconds": 55.0,
        "confidence": 0.9,
    }]
    history_duplicate = [
        {**history_one[0], "recorded_at": "2026-12-22T10:00:01+00:00"},
        {
            "field": "status", "from": "proposed", "to": "decided",
            "recorded_at": "2026-12-22T10:00:02+00:00", "evidence_quote": quote,
            "evidence_segment_ids": [evidence["id"]], "speaker_id": 7,
            "audio_channel": 0, "start_seconds": 50.0, "end_seconds": 55.0,
            "confidence": 0.98,
        },
    ]
    with _factory()() as session:
        first = MemoryItem(
            meeting_id=meeting["id"], item_type="decision",
            title="Postpone single sign-on", content="Postpone single sign-on to part two.",
            status="decided", decision_state="decided", owner=None,
            due_date_text=None, stance=None, speaker_id=7,
            evidence_segment_ids=[evidence["id"]], audio_channel=0,
            evidence_quote=quote, source_segment_ids=[evidence["id"]],
            related_entities=["single sign-on"], related_item_titles=[],
            lifecycle_history=history_one, start_seconds=50.0, end_seconds=55.0,
            evidence_start_seconds=50.0, evidence_end_seconds=55.0,
            confidence=0.90, source="transcript", model_name="test-model",
            dedupe_key=_dedupe_key("decision", "Postpone single sign-on"),
        )
        duplicate = MemoryItem(
            meeting_id=meeting["id"], item_type="decision",
            title="Postpone single sign on to portion two", content="The SSO work moves to part two.",
            status="decided", decision_state="decided", owner="Alex",
            due_date_text=None, stance=None, speaker_id=7,
            evidence_segment_ids=[evidence["id"]], audio_channel=0,
            evidence_quote=quote, source_segment_ids=[evidence["id"]],
            related_entities=["SSO"], related_item_titles=[],
            lifecycle_history=history_duplicate, start_seconds=50.0, end_seconds=55.0,
            evidence_start_seconds=50.0, evidence_end_seconds=55.0,
            confidence=0.98, source="transcript", model_name="test-model",
            dedupe_key=_dedupe_key("decision", "Postpone single sign on to portion two"),
        )
        referencing = MemoryItem(
            meeting_id=meeting["id"], item_type="action_item",
            title="Prepare rollout plan", content="Prepare the rollout plan.",
            status="active", decision_state=None, owner="Alex", due_date_text=None,
            stance=None, speaker_id=7, evidence_segment_ids=[evidence["id"]],
            audio_channel=0, evidence_quote=quote,
            source_segment_ids=[evidence["id"]], related_entities=[],
            related_item_titles=[duplicate.title], lifecycle_history=[],
            start_seconds=50.0, end_seconds=55.0, evidence_start_seconds=50.0,
            evidence_end_seconds=55.0, confidence=0.8, source="transcript",
            model_name="test-model", dedupe_key=_dedupe_key("action_item", "Prepare rollout plan"),
        )
        session.add_all([first, duplicate, referencing])
        session.commit()

    preview = reconcile_memory_duplicates(_factory(), meeting["id"], apply=False)
    assert preview["duplicate_groups"] == 1
    assert preview["rows_merged"] == 1
    with _factory()() as session:
        assert len(list(session.scalars(select(MemoryItem).where(
            MemoryItem.meeting_id == meeting["id"]
        )).all())) == 3  # dry-run is non-destructive

    applied = reconcile_memory_duplicates(_factory(), meeting["id"], apply=True)
    assert applied["rows_merged"] == 1
    with _factory()() as session:
        rows = list(session.scalars(select(MemoryItem).where(
            MemoryItem.meeting_id == meeting["id"]
        )).all())
        decisions = [row for row in rows if row.item_type == "decision"]
        action = next(row for row in rows if row.item_type == "action_item")
    assert len(decisions) == 1
    canonical = decisions[0]
    assert canonical.owner == "Alex"
    assert canonical.confidence == 0.98
    assert canonical.evidence_quote == quote
    assert canonical.evidence_segment_ids == [evidence["id"]]
    assert len(canonical.lifecycle_history) == 2  # duplicate transition removed; distinct state event preserved
    assert {event["field"] for event in canonical.lifecycle_history} == {"decision_state", "status"}
    assert action.related_item_titles == [canonical.title]

    second_apply = reconcile_memory_duplicates(_factory(), meeting["id"], apply=True)
    assert second_apply["duplicate_groups"] == 0
    assert second_apply["rows_merged"] == 0


def test_related_item_titles_resolve_to_unique_persisted_entity_target(client):
    meeting = create_session(client, "Canonical related item titles")
    mongo_segment = _segment(
        meeting["id"],
        "MongoDB could be more flexible for the changing data structure.",
        start_seconds=10.0,
        end_seconds=14.0,
    )
    postgres_segment = _segment(
        meeting["id"],
        "Postgres remains our primary database proposal.",
        start_seconds=15.0,
        end_seconds=19.0,
    )
    mongo = MemoryCandidate(
        item_type="proposal", title="Consider MongoDB for flexibility",
        content="MongoDB could provide a flexible schema.", status="proposed",
        decision_state=None, owner=None, due_date_text=None, stance=None,
        evidence_quote=mongo_segment["text"],
        source_segment_ids=[mongo_segment["id"]], related_entities=["MongoDB"],
        related_item_titles=[], confidence=0.95,
    )
    postgres = MemoryCandidate(
        item_type="proposal", title="Use Postgres as primary database",
        content="Postgres is proposed as the primary database.", status="proposed",
        decision_state=None, owner=None, due_date_text=None, stance=None,
        evidence_quote=postgres_segment["text"],
        source_segment_ids=[postgres_segment["id"]], related_entities=["Postgres"],
        related_item_titles=["Use MongoDB as alternative"], confidence=0.95,
    )
    saved = save_memory_candidates(
        _factory(), meeting["id"], [mongo_segment, postgres_segment], [mongo, postgres],
        model_name="test-model",
    )
    postgres_saved = next(item for item in saved if item["title"] == postgres.title)
    assert postgres_saved["related_item_titles"] == [mongo.title]
