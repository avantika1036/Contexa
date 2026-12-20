from app.speaker_segments import split_words_by_speaker


def w(text, speaker, start=0.0, end=0.0):
    return {"word": text, "punctuated_word": text, "speaker": speaker, "start": start, "end": end}


def test_single_speaker_is_one_run():
    runs = split_words_by_speaker([w("Hello", 0, 0, 0.3), w("everyone.", 0, 0.4, 0.9)])
    assert len(runs) == 1
    assert runs[0].speaker_id == 0
    assert runs[0].text == "Hello everyone."
    assert (runs[0].start, runs[0].end) == (0, 0.9)


def test_speaker_change_splits_into_two_runs_with_own_timing():
    runs = split_words_by_speaker([
        w("I", 0, 0.0, 0.1), w("propose", 0, 0.2, 0.5), w("Redis.", 0, 0.6, 1.0),
        w("Cache", 1, 1.2, 1.5), w("invalidation", 1, 1.6, 2.2), w("worries", 1, 2.3, 2.6), w("me.", 1, 2.7, 3.0),
    ])
    assert [run.speaker_id for run in runs] == [0, 1]
    assert runs[0].text == "I propose Redis."
    assert runs[1].text == "Cache invalidation worries me."
    assert runs[1].start == 1.2 and runs[1].end == 3.0


def test_one_word_speaker_turn_is_preserved_by_default():
    runs = split_words_by_speaker([
        w("we", 0), w("should", 0), w("yes", 1), w("continue", 0),
    ])
    assert [(run.speaker_id, run.text) for run in runs] == [
        (0, "we should"), (1, "yes"), (0, "continue"),
    ]


def test_optional_smoothing_can_merge_an_isolated_one_word_label():
    runs = split_words_by_speaker([
        w("we", 0), w("should", 0), w("really", 1), w("use", 0), w("replicas", 0),
    ], min_run_words=2)
    assert len(runs) == 1
    assert runs[0].speaker_id == 0
    assert runs[0].text == "we should really use replicas"


def test_unlabelled_words_inherit_the_current_speaker():
    runs = split_words_by_speaker([w("so", None), w("yes", 2), w("that", None), w("works", 2)])
    assert len(runs) == 1
    assert runs[0].speaker_id == 2


def test_all_unlabelled_words_give_one_run_without_speaker():
    runs = split_words_by_speaker([w("hello", None), w("there", None)])
    assert len(runs) == 1 and runs[0].speaker_id is None


def test_short_leading_run_merges_only_when_smoothing_is_explicit():
    runs = split_words_by_speaker(
        [w("Okay", 0), w("let's", 1), w("benchmark", 1), w("first", 1)],
        min_run_words=2,
    )
    assert len(runs) == 1 and runs[0].speaker_id == 1


def test_empty_or_invalid_words_return_no_runs():
    assert split_words_by_speaker([]) == []
    assert split_words_by_speaker([{"word": ""}, "not-a-word"]) == []  # type: ignore[list-item]


def test_word_timestamps_include_vad_gap_and_resume_offset():
    from app.main import AudioTimeline, _map_words_to_meeting_timeline

    timeline = AudioTimeline()
    timeline.reset(raw_pcm=True, sample_rate=48000, channels=2)
    timeline.base_offset = 12.0
    timeline.gaps = [(2.0, 5.0)]

    mapped = _map_words_to_meeting_timeline([
        {"word": "before", "start": 1.0, "end": 1.4},
        {"word": "after", "start": 2.2, "end": 2.5},
    ], timeline)

    assert mapped[0]["start"] == 13.0
    assert mapped[0]["end"] == 13.4
    assert mapped[1]["start"] == 19.2
    assert mapped[1]["end"] == 19.5


def test_audio_timeline_diagnostics_count_chunks_and_estimate_result_latency(monkeypatch):
    from app.main import AudioTimeline
    from app import main as main_module

    current = [100.0]
    monkeypatch.setattr(main_module.time, "monotonic", lambda: current[0])
    timeline = AudioTimeline()
    timeline.reset(raw_pcm=True, sample_rate=1000, channels=1)

    current[0] = 100.3
    timeline.record_chunk(200)  # 100 ms of 16-bit mono PCM after a 300 ms start gap.
    current[0] = 100.5
    timeline.record_chunk(200)  # Another 100 ms, with no additional suppressed gap.
    current[0] = 100.55
    diagnostics = timeline.diagnostics(0.2)

    assert diagnostics["audio_chunks_received"] == 2
    assert diagnostics["audio_bytes_received"] == 400
    assert diagnostics["vad_gap_count"] == 1
    assert diagnostics["vad_gap_ms"] == 300
    assert diagnostics["result_latency_ms"] == 50
    assert diagnostics["last_audio_age_ms"] == 50


def test_audio_timeline_maps_shared_gap_boundary_differently_for_word_start_and_end():
    from app.main import AudioTimeline

    timeline = AudioTimeline()
    timeline.reset(raw_pcm=True, sample_rate=48000, channels=2)
    timeline.base_offset = 4.0
    timeline.gaps = [(2.0, 3.0)]

    # A word ending at the boundary belongs before the silence; the next word
    # starting at that same compressed offset belongs after the silence.
    assert timeline.map_time(2.0, include_boundary_gaps=False) == 6.0
    assert timeline.map_time(2.0, include_boundary_gaps=True) == 9.0
