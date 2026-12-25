"""Small SQLAlchemy type declarations for Postgres extensions used by Contexa."""
from __future__ import annotations

import json
from typing import Any

from sqlalchemy.types import UserDefinedType


class Vector(UserDefinedType[list[float]]):
    """pgvector column type without requiring a Python pgvector runtime dependency.

    The application writes and queries vectors through bound PostgreSQL SQL casts.
    SQLite uses this type only to build isolated API-test schemas; semantic search is
    disabled outside PostgreSQL.
    """

    cache_ok = True

    def __init__(self, dimensions: int = 384) -> None:
        if dimensions < 1:
            raise ValueError("Vector dimensions must be positive.")
        self.dimensions = dimensions

    def get_col_spec(self, **kw: Any) -> str:
        return f"vector({self.dimensions})"

    def bind_processor(self, dialect):
        def process(value):
            if value is None:
                return None
            return "[" + ",".join(f"{float(item):.9g}" for item in value) + "]"
        return process

    def result_processor(self, dialect, coltype):
        def process(value):
            if value is None or isinstance(value, list):
                return value
            try:
                return [float(item) for item in json.loads(value)]
            except (TypeError, ValueError, json.JSONDecodeError):
                return value
        return process
