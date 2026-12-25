"""Regression checks for user-visible recovery answer formatting."""
from app.qa_service import _strip_internal_identifiers


def test_strip_bracketed_segment_uuids_from_answer_prose():
    answer = 'The team selected Postgres [5cf3eb06-a063-4a7b-8bfa-def061416bd6] as the current option.'
    assert _strip_internal_identifiers(answer) == 'The team selected Postgres as the current option.'


def test_strip_multiple_ids_without_removing_normal_punctuation():
    answer = 'Alex owns the checklist [1aba0bf2-a3ab-4f64-a729-11b53d4a27ea], due Friday [f720ce56-36f7-4f55-ab1c-45b7f87efefd].'
    assert _strip_internal_identifiers(answer) == 'Alex owns the checklist, due Friday.'


def test_strip_uuid_from_broader_research_or_meeting_text_and_keep_none():
    assert _strip_internal_identifiers('Evidence: 56c7f824-1837-41a8-b911-0292dfc09637') == 'Evidence:'
    assert _strip_internal_identifiers(None) is None


def test_remove_parenthetical_quote_citation_when_it_contains_segment_id():
    answer = 'First, the team selected Postgres ("Both options were chosen" [5cf3eb06-a063-4a7b-8bfa-def061416bd6]). Next, Alex received the checklist.'
    assert _strip_internal_identifiers(answer) == 'First, the team selected Postgres. Next, Alex received the checklist.'
