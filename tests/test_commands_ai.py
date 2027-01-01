"""translate and summarize through the CLI's routes, with a fake AI provider: prepare-source, the job, then
register-translation or save-summary (papeer/commands/ai_results.py)."""
import hashlib
import time
from unittest.mock import patch
import uuid

import pytest

from _native_owner_api import AUTH, TOKEN, owner_api
from sidecar.host import commands_host
from test_ai_sources_api import PDF
from test_commands_read import LIBRARY, REVISION, command
from test_workflow import FakeProvider

SHA = hashlib.sha256(PDF).hexdigest()


def empty_library(repository):
    repository.initialize({"kind": "library", "id": LIBRARY, "version": REVISION, "items": [], "folders": [],
                           "links": [], "deletions": []})


@pytest.fixture
def ai(tmp_path, monkeypatch):
    with patch("sidecar.deps.create_provider", lambda settings, cancel=None: FakeProvider(cancel)), \
            owner_api(tmp_path, monkeypatch, LIBRARY, "ai-epoch", seed=empty_library) as api:
        source = tmp_path / "paper.pdf"
        source.write_bytes(PDF)
        [added] = command(api, "add", paths=[str(source)])["data"]
        yield api, added["id"]


def data(api, route, **body):
    return command(api, route, **body)["data"]


def run_job(api, kind, **body):
    started = api.client.post(f"/api/ai/sources/{SHA}/{kind}", json=body, headers=AUTH)
    assert started.status_code == 200, started.text
    job_id = started.json()["job_id"]
    for _ in range(600):
        job = api.client.get(f"/api/jobs/{job_id}", headers=AUTH).json()
        if not job["running"]:
            assert job["error"] is None, job["error"]
            return job
        time.sleep(0.1)
    raise AssertionError("job did not finish")


def commit(document, build):
    """A document or page edit made as the window would, on the current version."""
    with commands_host.writing("Bearer " + TOKEN, None) as (_, repository):
        [head], [state] = repository.read_current([document])[document]
        batch = {"id": str(uuid.uuid4()), "libraryId": repository.scope["libraryId"], "targetId": document,
                 "parents": [head], **build(state)}
        assert repository.commit(batch)["status"] == "durable"


def annotate_translation(document):
    def build(state):
        page = state["translation"]["pages"][0]
        sticky = {"kind": "sticky", "id": str(uuid.uuid4()), "text": "訳への書き込み", "quote": "",
                  "anchor": {"x": 1, "y": 1}, "color": None, "metadata": {"label": "", "createdAt": None}}
        return {"kind": "page", "changes": [{"type": "create", "annotation": sticky}],
                "expected": {"pageId": page["id"], **{key: page[key] for key in
                                                      ("annotationVersion", "backgroundRevision", "lifecycleVersion")}}}
    commit(document, build)


def test_translate_registers_once_and_keeps_annotated_translations(ai):
    api, paper = ai
    prepared = data(api, "ai/prepare-source", id=paper, kind="translate", pages="1")
    assert (prepared["action"], prepared["pages"], prepared["sha256"]) == ("generate", "1", SHA)
    refused = command(api, "ai/register-translation", expect=404, id=paper)
    assert refused["code"] == "not-found"

    run_job(api, "translate", pages="1")
    assert data(api, "ai/prepare-source", id=paper, kind="translate", pages="1")["action"] == "register"
    assert data(api, "ai/register-translation", id=paper) == {"id": paper, "translatedPages": 1, "registered": True}
    assert data(api, "show", id=paper)["translatedPageNumbers"] == [1]
    assert data(api, "text", id=paper, side="translation", pages="1")["pages"][0]["text"].strip()
    assert data(api, "ai/prepare-source", id=paper, kind="translate", pages="1") == {
        "id": paper, "sha256": SHA, "action": "none", "pages": None, "translatedPages": 1, "noteId": None}
    assert data(api, "ai/register-translation", id=paper)["registered"] is False
    # --replace translates again: what the AI work holds is what the library already has.
    assert data(api, "ai/prepare-source", id=paper, kind="translate", pages="1", replace=True)["action"] == "generate"

    annotate_translation(paper)
    run_job(api, "translate", pages="2")
    refused = command(api, "ai/register-translation", expect=409, id=paper)
    assert refused["code"] == "translation-would-lose" and refused["details"] == {"lostPages": 0, "annotations": 1}
    assert data(api, "show", id=paper)["translatedPageNumbers"] == [1]
    assert data(api, "ai/register-translation", id=paper, replace=True)["translatedPages"] == 2
    assert data(api, "show", id=paper)["translatedPageNumbers"] == [1, 2]


def test_pages_given_are_the_documents_and_the_job_takes_the_pdfs(ai):
    api, paper = ai

    def remove_first(state):
        page = state["pages"][0]
        return {"kind": "document", "changes": [{"type": "remove", "expected": {
            "pageId": page["id"], **{key: page[key] for key in
                                     ("annotationVersion", "backgroundRevision", "lifecycleVersion")}}}]}
    commit(paper, remove_first)
    assert data(api, "ai/prepare-source", id=paper, kind="translate", pages="1")["pages"] == "2"
    assert data(api, "ai/prepare-source", id=paper, kind="summary", pages="1")["pages"] == "2"
    assert command(api, "ai/prepare-source", expect=400, id=paper, kind="translate", pages="99")["code"] == "usage"


def test_summary_is_saved_once_as_the_papers_note(ai):
    api, paper = ai
    assert data(api, "ai/prepare-source", id=paper, kind="summary")["action"] == "generate"
    run_job(api, "summary", full_document=True)
    assert data(api, "ai/prepare-source", id=paper, kind="summary")["action"] == "register"

    saved = data(api, "ai/save-summary", id=paper)
    assert saved["status"] == "created"
    note = data(api, "summary", id=paper)
    assert note["id"] == saved["noteId"] and note["title"] == "要約"
    assert f"papeer://citation/{LIBRARY}/{paper}/" in note["content"] and f"papeer://{SHA[:32]}/" not in note["content"]
    assert data(api, "ai/save-summary", id=paper) == {**saved, "status": "exists"}
    prepared = data(api, "ai/prepare-source", id=paper, kind="summary")
    assert (prepared["action"], prepared["noteId"]) == ("none", saved["noteId"])


def test_replace_makes_the_summary_again_and_deletes_the_earlier_note(ai):
    api, paper = ai
    assert data(api, "ai/prepare-source", id=paper, kind="summary", pages="1")["action"] == "generate"
    run_job(api, "summary", pages="1")
    first = data(api, "ai/save-summary", id=paper)
    # Without replace nothing is made; with it the AI runs, although a note and a cached article are there.
    assert data(api, "ai/prepare-source", id=paper, kind="summary", pages="2")["action"] == "none"
    prepared = data(api, "ai/prepare-source", id=paper, kind="summary", pages="2", replace=True)
    assert (prepared["action"], prepared["pages"]) == ("generate", "2")
    assert data(api, "ai/save-summary", id=paper, replace=True) == {**first, "status": "exists"}  # Same article.

    run_job(api, "summary", pages="2")
    second = data(api, "ai/save-summary", id=paper, replace=True)
    assert second["status"] == "created" and second["noteId"] != first["noteId"]
    assert data(api, "summary", id=paper)["id"] == second["noteId"]
    # The earlier one is deleted like any other item, so restore brings it back; the new one stays the summary.
    assert [item["id"] for item in data(api, "ls", owner=paper)] == [second["noteId"]]
    assert data(api, "restore", deletionId=second["deletionId"])["restored"] == [first["noteId"]]
    assert data(api, "summary", id=paper)["id"] == second["noteId"]
    assert data(api, "note/show", id=first["noteId"])["content"] != data(api, "summary", id=paper)["content"]
