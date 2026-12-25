"""Download/cache and warm Contexa's local multilingual embedding model.

Run either from backend/ with its venv, or by path from the repository root.
No API key is used. The first run downloads the public model artifacts; later
inference is local. LOCAL_EMBEDDING_LOCAL_FILES_ONLY=true prohibits downloads.
"""
from __future__ import annotations

import sys
from pathlib import Path

# When Python runs a script by path, sys.path[0] is backend/scripts rather than
# backend/. Add the backend root so imports such as `from app.config` work.
BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.config import settings  # noqa: E402
from app.retrieval_service import _load_local_embedding_model  # noqa: E402


def main() -> int:
    cache_dir = Path(settings.local_embedding_cache_dir).expanduser()
    cache_dir.mkdir(parents=True, exist_ok=True)
    print(f"Model: {settings.local_embedding_model}")
    print(f"Cache: {cache_dir}")
    print(f"Local files only: {settings.local_embedding_local_files_only}")
    try:
        model = _load_local_embedding_model(
            settings.local_embedding_model,
            str(cache_dir),
            settings.local_embedding_local_files_only,
            settings.local_embedding_threads,
        )
        vectors = list(model.embed(["Contexa local embedding warm-up"], batch_size=1))
        if not vectors or len(vectors[0]) != 384:
            raise RuntimeError("The local model returned an unexpected embedding dimension.")
    except Exception as exc:
        print(f"Could not prepare the local embedding model: {exc}")
        if settings.local_embedding_local_files_only:
            print("The cache is incomplete. Set LOCAL_EMBEDDING_LOCAL_FILES_ONLY=false once to download the public model, then retry.")
        return 1
    print("Ready: 384-dimensional local embeddings are available.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
