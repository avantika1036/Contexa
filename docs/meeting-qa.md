# Phase 6 — Meeting Copilot Intelligence

Ask Contexa is the meeting-grounded Q&A surface for active and saved sessions.

## Local-first retrieval

- Hybrid retrieval combines lexical matching, temporal windows and optional cached pgvector cosine similarity.
- Semantic embeddings are generated locally through FastEmbed/ONNX Runtime using `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` (384 dimensions, Apache-2.0). No embedding API key or per-request embedding fee is used.
- The model downloads from its public model repository the first time it is needed and is then cached locally. Set `LOCAL_EMBEDDING_LOCAL_FILES_ONLY=true` to require an already-populated cache and prohibit downloads.
- Missing transcript and memory vectors share one bounded per-question indexing budget (`EMBEDDING_MAX_INDEX_DOCUMENTS_PER_QUESTION`, default 512) and are cached in batches of 64. Repeated questions progressively index long meetings without regenerating vectors already cached for the selected model.
- Migration `20261224_0014` changes the Phase 6 vector columns from the previous 1536-dimensional API model to 384-dimensional local vectors. Existing cached vectors are cleared; transcript and memory evidence rows are not changed.
- If FastEmbed/model files or pgvector are unavailable, the API explicitly reports `lexical_temporal` retrieval rather than pretending semantic retrieval ran.
- Transcript evidence is accepted only when its exact quote is found in the cited transcript segment. The UI opens the cited segment at its timestamp.
- Explicit time references and recovery intents bias retrieval toward the requested portion of the meeting.

## Conversation history

Chat turns are persisted in PostgreSQL per meeting. `GET /api/meetings/{meeting_id}/chat/history` reloads them after a restart or meeting switch; `DELETE` clears only chat messages and never transcript or memory data. Server history is the source of truth. Client-supplied history is retained only for backward compatibility and is not trusted by the API.

## Recovery intents and current context

- `question`: ordinary meeting Q&A.
- `catch_up`: chronological summary of the latest five-minute window, including current topic, changes, decisions, tasks and open questions.
- `lost`: explain the current discussion and recover prerequisite context from the latest four-minute window.
- `GET /api/meetings/{meeting_id}/context/overview` returns the latest extracted topic, decisions, active action items, unresolved questions and meeting duration.

## Separate knowledge scopes

- `meeting`: only saved transcript and structured memory.
- `broader`: meeting answer plus a separately labelled general-knowledge explanation. It is not a live web search.
- `research`: explicit opt-in search through a self-hosted SearXNG instance configured by `SEARXNG_BASE_URL`. Contexa does not call Tavily or another hosted paid search API. The SearXNG instance must have JSON output enabled. Search snippets are passed in a separate context field; result URLs come from the search server, not the model.

External research is disabled by default. No search API key is needed. If no SearXNG endpoint is configured, meeting Q&A and general context continue to work. No provider call occurs while the user types; Q&A and external search run only after an explicit submit or recovery action.

## Free/local dependency setup

From `C:\Work\Contexa\backend`:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe .\scripts\prepare_local_embedding_model.py
.\.venv\Scripts\python.exe -m alembic upgrade head
```

FastEmbed uses CPU ONNX inference. The model cache defaults to `~/.cache/contexa/fastembed`; set `LOCAL_EMBEDDING_CACHE_DIR` to choose another location. First-time model download requires internet access, but no model API key or usage billing.

To enable optional self-hosted research, set `SEARXNG_BASE_URL=http://localhost:8080` (or your own SearXNG endpoint) in the repository-root `.env`. Leave it unset to disable live research. SearXNG's `/search?format=json` endpoint must be enabled in its settings.

## API

- `POST /api/meetings/{meeting_id}/ask` — question, scope and recovery intent.
- `GET /api/meetings/{meeting_id}/chat/history` — persisted history.
- `DELETE /api/meetings/{meeting_id}/chat/history` — clear chat only.
- `GET /api/meetings/{meeting_id}/context/overview` — topic/decision/action snapshot.
- `GET /api/copilot/status` — local embedding/package, pgvector and optional SearXNG capability status.

Run `alembic upgrade head` to install Phase 6 migrations `20261224_0013` and `20261224_0014`.

## Free-tier external research (Tavily)

External research may use Tavily's Researcher free plan. Contexa sends Basic Search only (one credit per request), reserves credits in PostgreSQL before sending a request, and hard-stops at 900 app-recorded credits per UTC calendar month. This leaves a 100-credit buffer under Tavily's currently advertised 1,000 monthly free credits. The cap cannot be raised above 900 in Contexa. Reservations are not refunded on failures, to avoid undercounting usage. No upgrade, pay-as-you-go switch, or paid fallback is performed.

Use a dedicated Tavily API key for Contexa, leave Tavily Pay As You Go disabled, and set the key/account monthly limit to no more than 900 if the dashboard offers that control. Contexa's counter covers only requests made through this installation; it cannot see usage from other apps using the same Tavily account/key. A dedicated key avoids that blind spot. The free plan currently advertises 1,000 credits/month with no card and says charges apply only if Pay As You Go is enabled; check current terms before setup. SearXNG remains an optional self-hosted alternative when no Tavily key is configured.

