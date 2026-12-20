"""Conservative transcript quality checks that never rewrite recognized speech."""
from __future__ import annotations

import math
import re
from difflib import SequenceMatcher
from typing import Any

_TOKEN_RE = re.compile(r"[^\w']+", re.UNICODE)


def validate_word_timestamps(
    words: list[dict[str, Any]],
    *,
    segment_start: float,
    segment_end: float,
    tolerance_seconds: float = 0.25,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Annotate timing validity while preserving provider timestamps unchanged.

    Out-of-range or non-monotonic word times are flagged, not clamped: silently
    changing provider timing would make transcript evidence look more precise than
    it is. A small boundary tolerance accommodates codec/provider rounding.
    """
    result: list[dict[str, Any]] = []
    valid_count = 0
    invalid_count = 0
    non_monotonic_count = 0
    previous_start: float | None = None

    for word in words:
        item = dict(word)
        start = item.get("start")
        end = item.get("end")
        valid = (
            isinstance(start, (int, float)) and not isinstance(start, bool)
            and isinstance(end, (int, float)) and not isinstance(end, bool)
            and math.isfinite(float(start)) and math.isfinite(float(end))
        )
        if valid:
            start_value = float(start)
            end_value = float(end)
            if end_value < start_value:
                valid = False
            if start_value < segment_start - tolerance_seconds or end_value > segment_end + tolerance_seconds:
                valid = False
            if previous_start is not None and start_value < previous_start - 0.05:
                valid = False
                non_monotonic_count += 1
            previous_start = start_value
        item["timing_valid"] = bool(valid)
        if valid:
            valid_count += 1
        else:
            invalid_count += 1
        result.append(item)

    return result, {
        "timestamp_valid_words": valid_count,
        "timestamp_invalid_words": invalid_count,
        "timestamp_non_monotonic_words": non_monotonic_count,
    }


def _normalized_tokens(text: str) -> list[str]:
    return [token for token in _TOKEN_RE.sub(" ", text.casefold()).split() if token]


def cross_channel_echo_similarity(left: str, right: str) -> float | None:
    """Return similarity for substantial matching phrases, otherwise None.

    This is deliberately conservative. A match is a review flag, not proof of echo:
    people can legitimately repeat or speak the same words at the same time.
    """
    left_tokens = _normalized_tokens(left)
    right_tokens = _normalized_tokens(right)
    if min(len(left_tokens), len(right_tokens)) < 3:
        return None
    left_text = " ".join(left_tokens)
    right_text = " ".join(right_tokens)
    score = SequenceMatcher(None, left_text, right_text, autojunk=False).ratio()
    if score < 0.88:
        return None
    return score


def find_cross_channel_echo_pairs(
    segments: list[dict[str, Any]],
    *,
    timing_tolerance_seconds: float = 0.75,
) -> dict[str, list[dict[str, Any]]]:
    """Derive possible echo annotations for a transcript already loaded from storage."""
    ordered = sorted(
        (item for item in segments if isinstance(item.get("id"), str)),
        key=lambda item: float(item.get("start_seconds") or 0.0),
    )
    matches: dict[str, list[dict[str, Any]]] = {}
    for index, left in enumerate(ordered):
        left_channel = left.get("audio_channel")
        if left_channel not in {0, 1}:
            continue
        left_start = float(left.get("start_seconds") or 0.0)
        left_end = float(left.get("end_seconds") or left_start)
        for right in ordered[index + 1:]:
            right_start = float(right.get("start_seconds") or 0.0)
            if right_start > left_end + timing_tolerance_seconds:
                break
            right_channel = right.get("audio_channel")
            if right_channel not in {0, 1} or right_channel == left_channel:
                continue
            right_end = float(right.get("end_seconds") or right_start)
            overlap = min(left_end, right_end) - max(left_start, right_start)
            if overlap < -0.35:
                continue
            similarity = cross_channel_echo_similarity(
                str(left.get("text") or ""), str(right.get("text") or "")
            )
            if similarity is None:
                continue
            left_id = str(left["id"])
            right_id = str(right["id"])
            matches.setdefault(left_id, []).append({
                "matched_segment_id": right_id,
                "similarity": round(similarity, 3),
                "other_audio_channel": right_channel,
            })
            matches.setdefault(right_id, []).append({
                "matched_segment_id": left_id,
                "similarity": round(similarity, 3),
                "other_audio_channel": left_channel,
            })
    return matches
