import asyncio

from app import research_service


def test_tavily_service_uses_basic_search_only_and_parses_sources(monkeypatch):
    captured = {}

    class FakeResponse:
        def raise_for_status(self):
            return None

        def json(self):
            return {
                "results": [
                    {"title": "Source A", "url": "https://example.com/a", "content": "Relevant snippet."},
                    {"title": "Duplicate", "url": "https://example.com/a", "content": "Duplicate URL."},
                    {"title": "Source B", "url": "https://example.com/b", "content": "Another snippet."},
                ]
            }

    class FakeAsyncClient:
        def __init__(self, **kwargs):
            captured["client_options"] = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, *, headers, json):
            captured.update(url=url, headers=headers, json=json)
            return FakeResponse()

    monkeypatch.setattr(research_service.httpx, "AsyncClient", FakeAsyncClient)
    results = asyncio.run(research_service.search_tavily_free("Contexa research", "tvly-test-key"))

    assert captured["url"] == "https://api.tavily.com/search"
    assert captured["headers"]["Authorization"] == "Bearer tvly-test-key"
    assert captured["json"]["search_depth"] == "basic"
    assert captured["json"]["include_raw_content"] is False
    assert results == [
        {"title": "Source A", "url": "https://example.com/a", "snippet": "Relevant snippet.", "provider": "tavily_free"},
        {"title": "Source B", "url": "https://example.com/b", "snippet": "Another snippet.", "provider": "tavily_free"},
    ]


def test_external_search_prefers_tavily_and_does_not_use_searxng(monkeypatch):
    calls = []

    async def fake_tavily(query, api_key, *, max_results=5):
        calls.append(("tavily", api_key))
        return [{"title": "Tavily", "url": "https://example.com", "snippet": "ok", "provider": "tavily_free"}]

    async def fake_searxng(query, base_url, *, max_results=5):
        calls.append(("searxng", base_url))
        return []

    monkeypatch.setattr(research_service, "search_tavily_free", fake_tavily)
    monkeypatch.setattr(research_service, "search_searxng", fake_searxng)
    results = asyncio.run(research_service.search_external_context(
        "query", tavily_api_key="tvly-test", searxng_base_url="http://localhost:8080"
    ))
    assert results[0]["provider"] == "tavily_free"
    assert calls == [("tavily", "tvly-test")]
