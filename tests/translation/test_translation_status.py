"""The translation state a run reports for a paper is a code, decided in one place."""
from papeer.core.translation_status import TranslationStatus, translation_status


def test_translation_status_decides_the_stored_code():
    assert translation_status(running=True) == TranslationStatus.TRANSLATING
    finished = {"untranslated_pages": [], "skipped_blocks": []}
    assert translation_status(report=finished) == TranslationStatus.TRANSLATED
    assert translation_status(report={**finished, "untranslated_pages": [3]}) == TranslationStatus.PARTIAL
    assert translation_status(report={**finished, "skipped_blocks": ["p2b4"]}) == TranslationStatus.PARTIAL
    # Stopped by a cancel or an error: resumable only when some translated text was saved.
    assert translation_status(resumable=True) == TranslationStatus.RESUMABLE
    assert translation_status() == TranslationStatus.INCOMPLETE
    assert {code.value for code in TranslationStatus} == {
        "not_translated", "translating", "partial", "resumable", "incomplete", "translated"}
