"""Split one finalized Deepgram result into continuous single-speaker runs.

Deepgram returns one transcript string per result, with a ``speaker`` label on every
word. If two people alternate inside the same result, labelling the whole result with
the first word's speaker misattributes the second person's words. This module splits
such results at speaker changes.

Short turns can be genuine (for example, "yes" or "right"). They are preserved by
default; callers may opt into run smoothing with an explicit ``min_run_words`` value
when their evaluation shows that this is appropriate for a particular audio source.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

MIN_RUN_WORDS = 1


@dataclass
class SpeakerRun:
    speaker_id: int | None
    words: list[dict[str, Any]] = field(default_factory=list)

    @property
    def text(self) -> str:
        return " ".join(_word_text(word) for word in self.words).strip()

    @property
    def start(self) -> float | None:
        return _number(self.words[0].get("start")) if self.words else None

    @property
    def end(self) -> float | None:
        return _number(self.words[-1].get("end")) if self.words else None


def _word_text(word: dict[str, Any]) -> str:
    return str(word.get("punctuated_word") or word.get("word") or "").strip()


def _number(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _speaker(word: dict[str, Any]) -> int | None:
    value = word.get("speaker")
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = int(value)
        return parsed if parsed >= 0 else None
    except (TypeError, ValueError):
        return None


@dataclass
class SpeakerIdentityMap:
    """Normalize provider speaker labels into unique IDs within one meeting.

    Deepgram speaker numbers are local to a transcription stream. A resumed or
    reconnected stream can start numbering from zero again, so reusing provider
    numbers directly can make a new speaker look like an earlier one. This map
    assigns meeting-scoped IDs for the lifetime of one stream. A later stream
    starts at the next available ID rather than claiming identity continuity it
    cannot prove.

    Channel 1 is Contexa's dedicated local-microphone channel in split-source
    capture. Its source identity is already known, so provider diarization labels
    are retained as metadata but not exposed as additional meeting speakers.
    """

    next_id: int = 0
    mapping: dict[tuple[int | None, int], int] = field(default_factory=dict)

    def normalize_words(
        self,
        words: list[dict[str, Any]],
        *,
        audio_channel: int | None,
    ) -> list[dict[str, Any]]:
        normalized: list[dict[str, Any]] = []
        for word in words:
            item = dict(word)
            provider_id = _speaker(item)
            if provider_id is None:
                normalized.append(item)
                continue

            item["provider_speaker_id"] = provider_id
            if audio_channel == 1:
                item["speaker"] = None
            else:
                key = (audio_channel, provider_id)
                if key not in self.mapping:
                    self.mapping[key] = self.next_id
                    self.next_id += 1
                item["speaker"] = self.mapping[key]
            normalized.append(item)
        return normalized


def split_words_by_speaker(
    words: list[dict[str, Any]], *, min_run_words: int = MIN_RUN_WORDS
) -> list[SpeakerRun]:
    """Return ordered speaker runs, preserving one-word turns by default.

    Set ``min_run_words`` above one only when deliberate diarization smoothing is
    desired; automatic merging can otherwise erase real acknowledgements/interjections.
    """
    usable = [word for word in words if isinstance(word, dict) and _word_text(word)]
    if not usable:
        return []

    runs: list[SpeakerRun] = []
    for word in usable:
        speaker = _speaker(word)
        if not runs:
            runs.append(SpeakerRun(speaker_id=speaker, words=[word]))
            continue
        current = runs[-1]
        if speaker == current.speaker_id:
            current.words.append(word)
        else:
            runs.append(SpeakerRun(speaker_id=speaker, words=[word]))

    # Fill an unlabelled run only when adjacent evidence does not contradict it.
    # In particular, keep an unknown word/run between two different speakers
    # unknown instead of attributing it to the person who spoke immediately before.
    for index, run in enumerate(runs):
        if run.speaker_id is not None:
            continue
        previous = runs[index - 1].speaker_id if index > 0 else None
        following = runs[index + 1].speaker_id if index + 1 < len(runs) else None
        if previous is not None and (following is None or previous == following):
            run.speaker_id = previous
        elif previous is None and following is not None:
            run.speaker_id = following

    runs = _coalesce_adjacent(runs)
    runs = _merge_short_runs(runs, min_run_words)
    return runs


def _merge_short_runs(runs: list[SpeakerRun], min_run_words: int) -> list[SpeakerRun]:
    changed = True
    while changed and len(runs) > 1:
        changed = False
        for index, run in enumerate(runs):
            if len(run.words) >= min_run_words:
                continue
            if index > 0:
                runs[index - 1].words.extend(run.words)
                del runs[index]
            else:
                runs[1].words = run.words + runs[1].words
                del runs[0]
            changed = True
            break
        runs = _coalesce_adjacent(runs)
    return runs


def _coalesce_adjacent(runs: list[SpeakerRun]) -> list[SpeakerRun]:
    merged: list[SpeakerRun] = []
    for run in runs:
        if merged and merged[-1].speaker_id == run.speaker_id:
            merged[-1].words.extend(run.words)
        else:
            merged.append(run)
    return merged
