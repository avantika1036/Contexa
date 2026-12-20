from app.speaker_segments import SpeakerIdentityMap, split_words_by_speaker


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


def test_unlabelled_run_between_different_speakers_stays_unknown():
    runs = split_words_by_speaker([
        w("I", 0), w("think", 0), w("maybe", None), w("yes", 1), w("definitely", 1),
    ])
    assert [(run.speaker_id, run.text) for run in runs] == [
        (0, "I think"), (None, "maybe"), (1, "yes definitely"),
    ]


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


def test_speaker_identity_map_keeps_provider_ids_stable_within_stream():
    mapper = SpeakerIdentityMap(next_id=4)
    mapped = mapper.normalize_words([
        w("hello", 0), w("there", 0), w("yes", 1), w("again", 0),
    ], audio_channel=0)
    assert [word["speaker"] for word in mapped] == [4, 4, 5, 4]
    assert [word["provider_speaker_id"] for word in mapped] == [0, 0, 1, 0]


def test_new_stream_can_allocate_new_meeting_speaker_ids_without_reusing_provider_numbers():
    first_stream = SpeakerIdentityMap(next_id=0)
    first = first_stream.normalize_words([w("hello", 0), w("yes", 1)], audio_channel=0)
    second_stream = SpeakerIdentityMap(next_id=2)
    second = second_stream.normalize_words([w("hello again", 0)], audio_channel=0)
    assert [word["speaker"] for word in first] == [0, 1]
    assert second[0]["speaker"] == 2


def test_local_microphone_channel_uses_source_identity_instead_of_provider_diarization():
    mapper = SpeakerIdentityMap(next_id=3)
    mapped = mapper.normalize_words([w("local voice", 0)], audio_channel=1)
    assert mapped[0]["speaker"] is None
    assert mapped[0]["provider_speaker_id"] == 0
    assert mapper.next_id == 3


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


def test_audio_timeline_detects_missing_sequence_numbers_and_compensates_timestamps(monkeypatch):
    from app.main import AudioTimeline
    from app import main as main_module

    current = [100.0]
    monkeypatch.setattr(main_module.time, "monotonic", lambda: current[0])
    timeline = AudioTimeline()
    timeline.reset(raw_pcm=True, sample_rate=1000, channels=1)
    current[0] += 0.1
    timeline.record_chunk(200, {"sequence": 0, "duration_ms": 100}, default_chunk_interval_ms=100)
    current[0] += 0.1
    timeline.record_chunk(200, {"sequence": 3, "duration_ms": 100}, default_chunk_interval_ms=100)

    diagnostics = timeline.diagnostics(0.2)
    assert diagnostics["audio_chunks_missing"] == 2
    assert diagnostics["audio_missing_ms"] == 200
    assert diagnostics["audio_sequence_anomalies"] == 0
    # The second received chunk starts after the two estimated missing frames.
    assert abs(timeline.map_time(0.1) - 0.3) < 1e-9


def test_container_audio_timeline_tracks_chunk_duration_and_sequence_gaps():
    from app.main import AudioTimeline

    timeline = AudioTimeline()
    timeline.reset(raw_pcm=False, sample_rate=48000, channels=2)
    timeline.record_chunk(1000, {"sequence": 0, "duration_ms": 100}, default_chunk_interval_ms=1000)
    timeline.record_chunk(1000, {"sequence": 2, "duration_ms": 100}, default_chunk_interval_ms=1000)
    assert timeline.stream_seconds == 0.2
    assert abs(timeline.map_time(0.2) - 0.3) < 1e-9


def test_transcript_quality_flags_invalid_word_timestamps_without_rewriting_them():
    from app.transcript_quality import validate_word_timestamps

    words, counts = validate_word_timestamps([
        {"word": "valid", "start": 1.0, "end": 1.2},
        {"word": "outside", "start": 2.0, "end": 2.2},
        {"word": "reversed", "start": 1.5, "end": 1.4},
    ], segment_start=1.0, segment_end=1.8)
    assert [word["timing_valid"] for word in words] == [True, False, False]
    assert words[1]["start"] == 2.0  # flagged, not silently clamped
    assert counts == {
        "timestamp_valid_words": 1,
        "timestamp_invalid_words": 2,
        "timestamp_non_monotonic_words": 1,
    }


def test_cross_channel_echo_similarity_is_conservative():
    from app.transcript_quality import cross_channel_echo_similarity

    assert cross_channel_echo_similarity(
        "The meeting starts at nine tomorrow.",
        "The meeting starts at nine tomorrow!",
    ) is not None
    assert cross_channel_echo_similarity("yes", "yes") is None
    assert cross_channel_echo_similarity("completely different words", "another unrelated sentence") is None


def test_echo_pair_annotations_can_be_recomputed_after_transcript_reload():
    from app.transcript_quality import find_cross_channel_echo_pairs

    matches = find_cross_channel_echo_pairs([
        {"id": "remote", "audio_channel": 0, "text": "The meeting starts at nine tomorrow.", "start_seconds": 4.0, "end_seconds": 5.5},
        {"id": "local", "audio_channel": 1, "text": "The meeting starts at nine tomorrow!", "start_seconds": 4.1, "end_seconds": 5.6},
        {"id": "later", "audio_channel": 0, "text": "A separate discussion starts now.", "start_seconds": 20.0, "end_seconds": 21.0},
    ])
    assert matches["remote"][0]["matched_segment_id"] == "local"
    assert matches["local"][0]["matched_segment_id"] == "remote"
    assert "later" not in matches


def test_audio_timeline_reports_channel_queue_loss_separately_from_privacy_suppression():
    from app.main import AudioTimeline

    timeline = AudioTimeline()
    timeline.reset(raw_pcm=True, sample_rate=48000, channels=2)
    timeline.record_chunk(19200, {
        "sequence": 0,
        "duration_ms": 100,
        "microphone_queue_dropped_samples": 4800,
        "meeting_queue_dropped_samples": 2400,
        "microphone_privacy_suppressed_samples": 9600,
    })

    diagnostics = timeline.diagnostics(0.1)
    assert diagnostics["microphone_queue_dropped_ms"] == 100
    assert diagnostics["meeting_queue_dropped_ms"] == 50
    assert diagnostics["microphone_privacy_suppressed_ms"] == 200
    assert diagnostics["source_counter_anomalies"] == 0


def test_audio_timeline_ignores_regressing_cumulative_source_counters():
    from app.main import AudioTimeline

    timeline = AudioTimeline()
    timeline.reset(raw_pcm=True, sample_rate=48000, channels=2)
    timeline.record_chunk(19200, {
        "sequence": 0,
        "duration_ms": 100,
        "microphone_queue_dropped_samples": 4800,
    })
    timeline.record_chunk(19200, {
        "sequence": 1,
        "duration_ms": 100,
        "microphone_queue_dropped_samples": 1200,
    })

    diagnostics = timeline.diagnostics(0.2)
    assert diagnostics["microphone_queue_dropped_ms"] == 100
    assert diagnostics["source_counter_anomalies"] == 1


def test_failed_provider_send_does_not_advance_timeline_and_next_sequence_marks_gap():
    from app.main import AudioTimeline

    timeline = AudioTimeline()
    timeline.reset(raw_pcm=True, sample_rate=1000, channels=1)
    timeline.note_provider_send_failure()
    timeline.record_chunk(200, {"sequence": 1, "duration_ms": 100})

    diagnostics = timeline.diagnostics(0.2)
    assert diagnostics["provider_send_failures"] == 1
    assert diagnostics["audio_chunks_missing"] == 1
    assert diagnostics["audio_missing_ms"] == 100
    assert abs(timeline.map_time(0.1) - 0.2) < 1e-9
