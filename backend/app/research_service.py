"""Optional external research providers for Ask Contexa.

Preferred provider: Tavily Basic Search on the free Researcher plan. Contexa
reserves a local free-tier credit before invoking it and never upgrades or
switches to a paid endpoint. Optional alternative: a user-operated SearXNG.
"""
from __future__ import annotations

from urllib.parse import urlparse

import httpx

TAVILY_SEARCH_URL = "https://api.tavily.com/search"


def _validate_searxng_url(base_url: str) -> str:
    endpoint = (base_url or "").strip().rstrip("/")
    parsed = urlparse(endpoint)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("SEARXNG_BASE_URL must be an HTTP(S) URL for a SearXNG instance.")
    return endpoint


async def search_tavily_free(
    query: str,
    api_key: str,
    *,
    max_results: int = 5,
) -> list[dict[str, str]]:
    """Perform one Basic Search request (1 Tavily credit per request)."""
    cleaned = query.strip()
    if not cleaned:
        return []
    if not api_key.strip():
        raise ValueError("TAVILY_API_KEY is empty.")
    async with httpx.AsyncClient(timeout=20.0, follow_redirects=False) as client:
        response = await client.post(
            TAVILY_SEARCH_URL,
            headers={"Authorization": f"Bearer {api_key.strip()}", "Accept": "application/json"},
            json={
                "query": cleaned[:1000],
                "topic": "general",
                "search_depth": "basic",
                "max_results": max(1, min(int(max_results), 5)),
                "include_answer": False,
                "include_raw_content": False,
            },
        )
        response.raise_for_status()
        payload = response.json()

    results: list[dict[str, str]] = []
    seen_urls: set[str] = set()
    for item in payload.get("results", []):
        url = str(item.get("url") or "").strip()
        if not url.startswith(("https://", "http://")) or url in seen_urls:
            continue
        title = str(item.get("title") or "External source").strip()[:240]
        snippet = str(item.get("content") or "").strip()[:1400]
        if not snippet:
            continue
        seen_urls.add(url)
        results.append({"title": title, "url": url, "snippet": snippet, "provider": "tavily_free"})
        if len(results) >= max(1, min(int(max_results), 5)):
            break
    return results


async def search_searxng(
    query: str,
    base_url: str,
    *,
    max_results: int = 5,
) -> list[dict[str, str]]:
    """Search an explicitly configured, user-operated SearXNG endpoint."""
    cleaned = query.strip()
    if not cleaned:
        return []
    endpoint = _validate_searxng_url(base_url)
    async with httpx.AsyncClient(timeout=15.0, follow_redirects=False) as client:
        response = await client.get(
            f"{endpoint}/search",
            params={"q": cleaned[:1000], "format": "json", "safesearch": 1, "pageno": 1},
            headers={"Accept": "application/json"},
        )
        response.raise_for_status()
        payload = response.json()

    results: list[dict[str, str]] = []
    seen_urls: set[str] = set()
    for item in payload.get("results", []):
        url = str(item.get("url") or "").strip()
        if not url.startswith(("https://", "http://")) or url in seen_urls:
            continue
        title = str(item.get("title") or "External source").strip()[:240]
        snippet = str(item.get("content") or item.get("snippet") or "").strip()[:1400]
        if not snippet:
            continue
        seen_urls.add(url)
        results.append({"title": title, "url": url, "snippet": snippet, "provider": "searxng"})
        if len(results) >= max(1, min(int(max_results), 5)):
            break
    return results


async def search_external_context(
    query: str,
    searxng_base_url: str | None = None,
    *,
    tavily_api_key: str | None = None,
) -> list[dict[str, str]]:
    """Use Tavily when configured, otherwise only the explicitly configured SearXNG."""
    if tavily_api_key and tavily_api_key.strip():
        return await search_tavily_free(query, tavily_api_key)
    if searxng_base_url and searxng_base_url.strip():
        return await search_searxng(query, searxng_base_url)
    raise RuntimeError("External research is disabled. Configure Tavily free-tier or self-hosted SearXNG.")
