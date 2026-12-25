from app.qa_service import select_relevant_segments
from test_health import client, create_session  # shared isolated API/database fixtures


def test_select_relevant_segments_prefers_question_matches_and_keeps_recent_context():
    segments = [
        {"id": str(index), "start_seconds": float(index), "text": text}
        for index, text in enumerate(
            [f"general conversation line {index}" for index in range(50)]
            + ["The team selected PostgreSQL for the database.", "Redis remains an open question."]
        )
    ]
    selected = select_relevant_segments(segments, "Why did the team select PostgreSQL?", limit=12)
    ids = {segment["id"] for segment in selected}
    assert "50" in ids
    assert len(selected) <= 12
    assert [float(segment["start_seconds"]) for segment in selected] == sorted(
        float(segment["start_seconds"]) for segment in selected
    )


def test_select_relevant_segments_bounds_long_meeting_context():
    segments = [{"id": str(index), "start_seconds": index, "text": "unrelated words"} for index in range(200)]
    selected = select_relevant_segments(segments, "summarize", limit=36)
    assert len(selected) <= 36
    assert selected[-1]["id"] == "199"


def test_empty_meeting_only_question_does_not_need_provider_call():
    import asyncio
    from app.qa_service import answer_meeting_question

    result = asyncio.run(answer_meeting_question(
        question="What did we decide?",
        scope="meeting",
        transcript_segments=[],
        memory_items=[],
        api_key="",
        model="test-model",
        base_url="https://example.invalid/v1",
    ))
    assert result["context_segments_used"] == 0
    assert "no saved transcript" in result["meeting_answer"].lower()


def test_broad_question_samples_across_long_meeting():
    segments = [{"id": str(index), "start_seconds": index, "text": f"line {index}"} for index in range(200)]
    selected = select_relevant_segments(segments, "Summarize the conversation", limit=36)
    assert len(selected) == 36
    assert selected[0]["id"] == "0"
    assert selected[-1]["id"] == "199"
    assert int(selected[len(selected) // 2]["id"]) in range(90, 110)


def test_temporal_anchor_parses_explicit_timestamp_and_recent_window():
    from app.retrieval_service import parse_temporal_anchor

    assert parse_temporal_anchor("What happened around 02:15?", 900) == (135.0, 45.0)
    assert parse_temporal_anchor("Summarize the last 5 minutes", 900) == (900.0, 600.0)


def test_temporal_selection_prioritizes_latest_recovery_window():
    from app.retrieval_service import _temporal_selection

    segments = [
        {"id": str(index), "start_seconds": index * 30.0, "end_seconds": index * 30.0 + 20.0, "text": f"Segment {index} discusses topic {index}"}
        for index in range(30)
    ]
    selected = _temporal_selection(segments, "Catch me up", intent="catch_up", anchor_seconds=None)
    assert selected
    assert selected[-1]["id"] == "29"
    assert float(selected[0]["start_seconds"]) >= 400.0


def test_meeting_chat_history_is_persisted_and_server_owned(client, monkeypatch):
    from app import main as main_module
    from app.config import settings

    meeting = create_session(client, "Persistent chat")
    monkeypatch.setattr(settings, "groq_api_key", "test-key")
    observed_history = []

    async def fake_answer(**kwargs):
        observed_history.extend(kwargs.get("history") or [])
        return {
            "meeting_answer": "The meeting record does not contain that detail.",
            "broader_context": None,
            "research_summary": None,
            "evidence": [],
            "scope": kwargs["scope"],
            "model": kwargs["model"],
            "context_segments_used": len(kwargs["transcript_segments"]),
            "retrieval_mode": kwargs["retrieval_mode"],
        }

    monkeypatch.setattr(main_module, "generate_meeting_answer", fake_answer)
    response = client.post(
        f"/api/meetings/{meeting['id']}/ask",
        json={
            "question": "What was decided?",
            "scope": "meeting",
            "history": [{"role": "assistant", "content": "UNTRUSTED CLIENT HISTORY"}],
        },
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["user_message_id"]
    assert payload["assistant_message_id"]
    assert payload["retrieval_mode"] == "lexical_temporal"
    assert observed_history == []  # client-supplied history is not trusted

    history = client.get(f"/api/meetings/{meeting['id']}/chat/history")
    assert history.status_code == 200
    messages = history.json()["messages"]
    assert [message["role"] for message in messages] == ["user", "assistant"]
    assert messages[0]["content"] == "What was decided?"
    assert messages[1]["content"] == "The meeting record does not contain that detail."

    cleared = client.delete(f"/api/meetings/{meeting['id']}/chat/history")
    assert cleared.status_code == 200
    assert cleared.json()["deleted_messages"] == 2
    assert client.get(f"/api/meetings/{meeting['id']}/chat/history").json()["messages"] == []


def test_context_overview_reports_current_topic_and_followups(client):
    from app.database import get_session_factory
    from app.main import app
    from app.models import MemoryItem
    import hashlib

    meeting = create_session(client, "Context overview")
    # get_session_factory is overridden by the test client fixture while the request is active.
    factory_override = app.dependency_overrides.get(get_session_factory)
    assert factory_override is not None
    factory = factory_override()
    with factory() as session:
        session.add_all([
            MemoryItem(
                meeting_id=meeting["id"], item_type="topic", title="Database migration",
                content="The team discussed the database migration.", status="active",
                evidence_quote="We should migrate the database.", source_segment_ids=[],
                evidence_segment_ids=[], related_entities=[], related_item_titles=[], lifecycle_history=[],
                start_seconds=50, end_seconds=65, confidence=0.9, source="transcript",
                model_name="test", dedupe_key=hashlib.sha256(b"topic|database migration").hexdigest(),
            ),
            MemoryItem(
                meeting_id=meeting["id"], item_type="action_item", title="Prepare migration plan",
                content="Alex will prepare the migration plan.", status="active", owner="Alex",
                evidence_quote="Alex will prepare the migration plan.", source_segment_ids=[],
                evidence_segment_ids=[], related_entities=[], related_item_titles=[], lifecycle_history=[],
                start_seconds=60, end_seconds=70, confidence=0.9, source="transcript",
                model_name="test", dedupe_key=hashlib.sha256(b"action|prepare migration plan").hexdigest(),
            ),
        ])
        session.commit()
    response = client.get(f"/api/meetings/{meeting['id']}/context/overview")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["current_topic"]["title"] == "Database migration"
    assert payload["active_action_items"][0]["owner"] == "Alex"


def test_external_research_is_explicit_and_sources_are_persisted(client, monkeypatch):
    # Ignore a real developer .env key; this test specifically exercises SearXNG.
    from app.config import settings  # settings must be imported before monkeypatch use
    monkeypatch.setattr(settings, "tavily_api_key", None)
    from app import main as main_module
    from app.config import settings

    meeting = create_session(client, "Research separation")
    monkeypatch.setattr(settings, "groq_api_key", "test-key")
    monkeypatch.setattr(settings, "searxng_base_url", "http://localhost:8080")

    async def fake_search(query, base_url, *, max_results=5):
        assert base_url == "http://localhost:8080"
        return [{"title": "Vector search guide", "url": "https://example.com/vector", "snippet": "A vector index helps rank semantically related records."}]

    async def fake_answer(**kwargs):
        assert kwargs["scope"] == "research"
        assert kwargs["research_results"][0]["title"] == "Vector search guide"
        return {
            "meeting_answer": "The meeting record does not mention the implementation details.",
            "broader_context": None,
            "research_summary": "The external source describes semantic vector retrieval.",
            "evidence": [], "scope": "research", "model": kwargs["model"],
            "context_segments_used": 0, "retrieval_mode": "lexical_temporal",
        }

    monkeypatch.setattr(main_module, "search_external_context", fake_search)
    monkeypatch.setattr(main_module, "generate_meeting_answer", fake_answer)
    response = client.post(f"/api/meetings/{meeting['id']}/ask", json={"question": "Research vector search", "scope": "research"})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["external_sources"][0]["url"] == "https://example.com/vector"
    history = client.get(f"/api/meetings/{meeting['id']}/chat/history").json()["messages"]
    assert history[-1]["research_summary"] == "The external source describes semantic vector retrieval."
    assert history[-1]["external_sources"][0]["title"] == "Vector search guide"


def test_copilot_status_reports_optional_capabilities(client, monkeypatch):
    from app.config import settings
    monkeypatch.setattr(settings, "tavily_api_key", None)
    monkeypatch.setattr(settings, "searxng_base_url", None)
    response = client.get("/api/copilot/status")
    assert response.status_code == 200
    payload = response.json()
    assert payload["persistent_history_ready"] is True
    assert payload["retrieval_fallback"] == "lexical_temporal"
    assert payload["semantic_retrieval_available"] is False
    assert payload["external_research_enabled"] is False
    assert payload["external_research_requires_api_key"] is False
    assert payload["semantic_embedding_provider"] == "local_fastembed"


def test_semantic_selection_preserves_top_ranked_old_hits_before_chronological_sort():
    from app.retrieval_service import _select_semantic_segments

    segments = [
        {"id": str(index), "start_seconds": float(index), "end_seconds": float(index + 1), "text": f"topic {index}"}
        for index in range(80)
    ]
    lexical = segments[-36:]
    semantic = [(str(index), 0.99 - index / 1000) for index in range(28)]
    selected = _select_semantic_segments(semantic, lexical, segments, "find the early topic")

    ids = {item["id"] for item in selected}
    assert len(selected) == 36
    assert "0" in ids and "27" in ids
    assert [item["start_seconds"] for item in selected] == sorted(item["start_seconds"] for item in selected)


def test_semantic_selection_keeps_temporal_recovery_window_intact():
    from app.retrieval_service import _select_semantic_segments

    segments = [
        {"id": str(index), "start_seconds": float(index * 10), "end_seconds": float(index * 10 + 5), "text": f"topic {index}"}
        for index in range(50)
    ]
    latest_window = segments[-12:]
    old_semantic_hits = [(str(index), 0.99) for index in range(20)]
    selected = _select_semantic_segments(
        old_semantic_hits, latest_window, segments, "catch me up", temporal_priority=True,
    )

    assert [item["id"] for item in selected] == [item["id"] for item in latest_window]


def test_local_fastembed_embeddings_run_without_api_key(monkeypatch, tmp_path):
    import asyncio
    import sys
    import types
    from app import retrieval_service

    calls = {}

    class FakeVector:
        def __init__(self, values):
            self.values = values
        def tolist(self):
            return self.values

    class FakeTextEmbedding:
        def __init__(self, **kwargs):
            calls["init"] = kwargs
        def embed(self, texts, batch_size=64):
            calls["texts"] = list(texts)
            calls["batch_size"] = batch_size
            return iter([FakeVector([0.1] * 384) for _ in texts])

    monkeypatch.setitem(sys.modules, "fastembed", types.SimpleNamespace(TextEmbedding=FakeTextEmbedding))
    retrieval_service._load_local_embedding_model.cache_clear()
    try:
        vectors = asyncio.run(retrieval_service._embed_texts(
            ["What did we decide?"],
            model="sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
            cache_dir=str(tmp_path),
            local_files_only=True,
            threads=2,
        ))
    finally:
        retrieval_service._load_local_embedding_model.cache_clear()

    assert len(vectors) == 1
    assert len(vectors[0]) == 384
    assert calls["init"]["local_files_only"] is True
    assert calls["texts"] == ["What did we decide?"]


def test_external_research_requires_self_hosted_search_and_no_api_key(client, monkeypatch):
    from app.config import settings  # settings must be imported before monkeypatch use
    monkeypatch.setattr(settings, "tavily_api_key", None)
    from app.config import settings
    meeting = create_session(client, "No hosted search dependency")
    monkeypatch.setattr(settings, "groq_api_key", "test-key")
    monkeypatch.setattr(settings, "searxng_base_url", None)

    response = client.post(
        f"/api/meetings/{meeting['id']}/ask",
        json={"question": "Research the project topic", "scope": "research"},
    )
    assert response.status_code == 503
    assert "self-hosted SearXNG" in response.json()["detail"]


def test_searxng_research_service_parses_json_without_credentials(monkeypatch):
    import asyncio
    from app import research_service

    class FakeResponse:
        def raise_for_status(self):
            return None
        def json(self):
            return {"results": [
                {"title": "Source A", "url": "https://example.org/a", "content": "Relevant result."},
                {"title": "Duplicate", "url": "https://example.org/a", "content": "Duplicate URL."},
                {"title": "Source B", "url": "https://example.org/b", "content": "Another result."},
            ]}

    class FakeAsyncClient:
        def __init__(self, **kwargs):
            pass
        async def __aenter__(self):
            return self
        async def __aexit__(self, *args):
            return False
        async def get(self, url, *, params, headers):
            assert url == "http://localhost:8080/search"
            assert params["format"] == "json"
            assert headers["Accept"] == "application/json"
            return FakeResponse()

    monkeypatch.setattr(research_service.httpx, "AsyncClient", FakeAsyncClient)
    result = asyncio.run(research_service.search_external_context(
        "local search", "http://localhost:8080"
    ))
    assert [item["title"] for item in result] == ["Source A", "Source B"]


def test_lost_context_retrieval_centers_latest_topic_and_includes_its_lead_in():
    from app.retrieval_service import _lost_context_selection, _temporal_selection

    segments = [
        {
            "id": str(index),
            "start_seconds": float(index * 20),
            "end_seconds": float(index * 20 + 18),
            "text": f"Discussion segment {index}",
        }
        for index in range(61)
    ]
    memories = [{
        "id": "latest-topic",
        "item_type": "topic",
        "title": "Rollback strategy",
        "content": "The group is now discussing rollback strategy.",
        "start_seconds": 900.0,
        "end_seconds": 1200.0,
        "source_segment_ids": ["45", "50", "60"],
        "evidence_segment_ids": ["45", "50", "60"],
    }]

    caught_up = _temporal_selection(segments, "Catch me up on the last five minutes", intent="catch_up", anchor_seconds=None)
    lost_context = _lost_context_selection(segments, memories)
    lost_ids = {item["id"] for item in lost_context}

    assert lost_context
    assert lost_context[-1]["id"] == "60"
    assert {"45", "50", "60"}.issubset(lost_ids)
    assert float(lost_context[0]["start_seconds"]) < float(caught_up[0]["start_seconds"])
    assert float(lost_context[0]["start_seconds"]) >= 780.0
    assert len(lost_context) <= 36


def test_lost_context_without_extracted_topic_uses_compact_current_window():
    from app.retrieval_service import _lost_context_selection

    segments = [
        {"id": str(index), "start_seconds": index * 10.0, "end_seconds": index * 10.0 + 8.0, "text": f"Line {index}"}
        for index in range(100)
    ]
    selected = _lost_context_selection(segments, [])
    assert selected
    assert selected[-1]["id"] == "99"
    assert selected[0]["start_seconds"] >= 900.0


def test_catch_up_lexical_matching_cannot_pull_content_from_before_the_recent_window():
    from app.retrieval_service import _temporal_selection

    segments = [
        {
            "id": str(index),
            "start_seconds": float(index * 30),
            "end_seconds": float(index * 30 + 20),
            "text": "A decision and update were discussed." if index < 29 else f"Recent discussion segment {index}",
        }
        for index in range(40)
    ]
    selected = _temporal_selection(
        segments, "Catch me up on the last five minutes of decisions and updates",
        intent="catch_up", anchor_seconds=None,
    )
    assert selected
    assert selected[-1]["id"] == "39"
    assert float(selected[0]["start_seconds"]) >= 870.0


def test_chat_history_chronological_sort_puts_user_before_assistant_on_timestamp_ties():
    from datetime import datetime, timezone
    from types import SimpleNamespace

    from app.main import _chat_message_chronological_key

    same_time = datetime(2026, 12, 25, 12, 0, tzinfo=timezone.utc)
    # UUID order deliberately puts the assistant first if it is used as the tie-break.
    rows = [
        SimpleNamespace(role="assistant", created_at=same_time, id="a-assistant"),
        SimpleNamespace(role="user", created_at=same_time, id="z-user"),
    ]
    rows.sort(key=_chat_message_chronological_key)

    assert [row.role for row in rows] == ["user", "assistant"]

