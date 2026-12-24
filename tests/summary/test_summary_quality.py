import json
import threading
from unittest.mock import patch

import pytest

from papeer.ai.summary.quality import finalize_article, verify_edits
from papeer.ai.backends import Cancelled


IDENTITY = "a" * 32
SOURCE = "At K=4 the methods are similar. At K=8 ADPT performs better."
UNITS = [{"page": 1, "text": SOURCE}]


def edit(original="ADPT always wins.", replacement="K=4では同等、K=8ではADPTが優れる。"):
    return dict(category="condition", reason="比較条件", original=original, replacement=replacement,
                page=1, evidence="At K=8 ADPT performs better.")


def verdict(request, supported=True):
    return json.dumps({"decisions": [dict(index=index, supported=supported, needs_change=True, reason="条件を照合した",
        page=1, evidence="At K=4 the methods are similar.") for index in range(len(request["edits"]))]})


def finalize(article, provider, units=UNITS, cancel=None):
    return finalize_article(article, IDENTITY, units, provider, cancel or threading.Event(),
                            lambda _: None, lambda text: text, lambda _: [])


def test_single_review_pass_applies_verified_edit_without_repeat_audit():
    calls = []

    class Provider:
        def generate(self, instruction, data, schema):
            request = json.loads(data)
            calls.append(request)
            if request.get("phase") == "verify_edits":
                return verdict(request)
            return json.dumps({"edits": [edit()]})

    article, report = finalize("ADPT always wins.", Provider())
    assert "K=4" in article and "always" not in article
    assert len(calls) == 2  # One review and one semantic verification; no further passes.
    assert len(report["edits"]) == len(report["verified_edits"]) == 1


def test_verified_fixes_are_kept_when_another_proposal_is_rejected():
    class Provider:
        def generate(self, instruction, data, schema):
            request = json.loads(data)
            if request.get("phase") == "verify_edits":
                answer = json.loads(verdict(request))
                answer["decisions"][1]["supported"] = False
                return json.dumps(answer)
            return json.dumps({"edits": [edit(), edit("Correct other finding.", "Wrong new finding.")]})

    article, report = finalize("ADPT always wins. Correct other finding.", Provider())
    assert "K=4" in article and "Correct other finding." in article and "Wrong new finding." not in article
    assert len(report["edits"]) == len(report["verified_edits"]) == len(report["rejected_edits"]) == 1


def test_optional_addition_or_false_positive_is_dismissed():
    class Provider:
        def generate(self, instruction, data, schema):
            request = json.loads(data)
            if request.get("phase") == "verify_edits":
                answer = json.loads(verdict(request))
                answer["decisions"][0]["needs_change"] = False
                return json.dumps(answer)
            return json.dumps({"edits": [edit("Accurate summary.", "Accurate summary with an optional derivation.")]})

    article, report = finalize("Accurate summary.", Provider())
    assert article == "Accurate summary." and report["edits"] == []
    assert len(report["dismissed_suggestions"]) == 1


def test_review_keeps_primary_scope_but_reads_neighbors_and_pages_cited_in_same_paragraph():
    units = [dict(page=page, text=SOURCE) for page in (1, 2, 8)]
    article = f"Draft [p.1](papeer://{IDENTITY}/1) [p.8](papeer://{IDENTITY}/8)"
    requests = []

    class Provider:
        def generate(self, instruction, data, schema):
            requests.append(json.loads(data))
            return '{"edits": []}'

    with patch("papeer.pdf.pdf_engine.batches", return_value=[[units[0]], [units[1]], [units[2]]]):
        finalize(article, Provider(), units)
    assert [r["review_pages"] for r in requests] == [[1], [2], [8]]
    assert [{u["page"] for u in r["source_pages"]} for r in requests] == [{1, 2, 8}, {1, 2}, {1, 2, 8}]


@pytest.mark.parametrize("fault", ["missing", "duplicate", "false_quote"])
def test_every_edit_needs_its_own_grounded_semantic_verdict(fault):
    class Provider:
        def generate(self, instruction, data, schema):
            request = json.loads(data)
            answer = json.loads(verdict(request))
            if fault == "missing":
                answer["decisions"] = []
            elif fault == "duplicate":
                answer["decisions"] *= 2
            else:
                answer["decisions"][0]["evidence"] = "This quote is not in the source document."
            return json.dumps(answer)

    with pytest.raises(ValueError):
        verify_edits("Draft", [edit()], UNITS, Provider(), threading.Event())


def test_verifier_receives_complete_cited_pages_and_neighbors_within_selected_scope():
    sources = [{"page": page, "text": f"Page {page}: contextual source evidence."} for page in [1, 2, 3, 7, 8, 9]]
    change = edit(original=f"Figure [p.8](papeer://{IDENTITY}/8) contradicts the table.")

    class Provider:
        def generate(self, instruction, data, schema):
            request = json.loads(data)
            assert [unit["page"] for unit in request["source_pages"]] == [1, 2, 7, 8, 9]
            return json.dumps({"decisions": [dict(index=0, supported=True, needs_change=True, reason="確認", page=8,
                evidence="Page 8: contextual source evidence.")]})

    verify_edits("Draft", [change], sources, Provider(), threading.Event())


def test_verifier_preserves_complete_long_condition_quote_instead_of_truncating_it():
    source = "The complete theorem requires " + "condition and " * 60 + "the stated finite-order assumptions."

    class Provider:
        def generate(self, *_):
            return json.dumps({"decisions": [dict(index=0, supported=True, needs_change=True, reason="条件を保持", page=1, evidence=source)]})

    decisions = verify_edits("Draft", [edit()], [{"page": 1, "text": source}], Provider(), threading.Event())
    assert 800 < len(decisions[0]["evidence"]) < 1600
    assert decisions[0]["evidence"].endswith("finite-order assumptions.")


def test_verifier_repairs_its_own_invented_quote_without_rewriting_the_proposed_edit():
    requests = []

    class Provider:
        def generate(self, instruction, data, schema):
            request = json.loads(data)
            requests.append(request)
            answer = json.loads(verdict(request))
            if len(requests) == 1:
                answer["decisions"][0]["evidence"] = "Paraphrased source with invented words."
            return json.dumps(answer)

    decisions = verify_edits("Draft", [edit()], UNITS, Provider(), threading.Event())
    assert decisions[0]["supported"] and len(requests) == 2
    assert requests[0]["edits"] == requests[1]["edits"] == [edit()]
    assert "Paraphrased source" in requests[1]["previous_response_error"]


def test_cancel_during_review_never_returns_article():
    cancel = threading.Event()

    class Provider:
        def generate(self, instruction, data, schema):
            cancel.set()
            return '{"edits": []}'

    with pytest.raises(Cancelled):
        finalize("Draft", Provider(), cancel=cancel)
