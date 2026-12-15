"""The job contract (sidecar/lifecycle/job_types.py): kinds, a result model per kind and the finished jobs kept for
GET /api/jobs/{job_id}, as the frontend's types follow them."""
from __future__ import annotations

import logging
import threading
import time

from fastapi.testclient import TestClient
import pytest

from sidecar import deps
from sidecar.lifecycle import jobs
from sidecar.app import app
from sidecar.lifecycle.job_types import (
    RESULT_TYPES, ArticleResult, JobKind, TranslateResult, job_result,
)
from sidecar.lifecycle.jobs import JobManager


def test_every_job_kind_has_a_result_model():
    assert set(RESULT_TYPES) == set(JobKind)


@pytest.fixture
def manager(monkeypatch):
    monkeypatch.setenv("PAPEER_DEV_NO_AUTH", "1")
    manager = JobManager()
    monkeypatch.setattr(deps, "job_manager", manager)
    return manager


def _run(manager: JobManager, kind: str, result, paper_id: str | None = None):
    job = manager.submit_job(kind, lambda *_: result, paper_id=paper_id)
    deadline = time.monotonic() + 5
    while job.running:
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)
    return job


def test_a_result_becomes_its_kinds_model(manager):
    job = _run(manager, "article", {"content": "本文", "usage": None}, paper_id="a")
    assert job.status == "succeeded" and job.result == ArticleResult(content="本文", usage=None)
    assert _run(manager, "check", "応答を受信しました").result == "応答を受信しました"
    # A translation report keeps the fields the model does not name.
    report = {"pages": 2, "requested_pages": [1], "selected_pages": [1], "already_translated_pages": [],
              "preserved_pages": [], "translated_pages": [1], "untranslated_pages": [2], "skipped_pages": [],
              "skipped_blocks": [], "skipped_block_pages": [], "page_errors": {}, "model": "m", "usage": None,
              "scaled_blocks": 3}
    translated = _run(manager, "translate", report, paper_id="p")
    assert isinstance(translated.result, TranslateResult)
    assert translated.result.model_dump() == report


def test_the_reports_a_translation_really_gives_are_translate_results(tmp_path):
    # The report as PaperService.translate writes it now (parallel translation, status codes), not one
    # written by hand: part of the paper first, then the rest with the first page kept.
    from papeer.core.service import PaperService
    from test_large_json import make_paper
    from test_workflow import FakeProvider

    library, identity = make_paper(tmp_path, [["Original content on page one."], ["Original content on page two."]])
    service = PaperService(library, FakeProvider(), threading.Event())
    for pages in ({1}, None):
        report = service.translate(identity, pages)
        result = job_result(JobKind.TRANSLATE, report)
        assert isinstance(result, TranslateResult) and result.model_dump() == report
    assert result.translated_pages == [1, 2] and result.untranslated_pages == []
    assert isinstance(job_result(JobKind.ARTICLE, {"content": service.article(identity), "usage": service.usage()}),
                      ArticleResult)


def test_a_result_of_another_shape_fails_the_job_as_a_bug(manager, caplog):
    with caplog.at_level(logging.ERROR, logger="papeer.sidecar"):
        job = _run(manager, "article", {"destination": "x.zip"})
    assert job.status == "failed" and job.result is None
    assert job.error and job.error.startswith("予期しないエラーが発生しました（ValidationError）")
    assert caplog.records[-1].exc_info is not None


def test_finished_jobs_are_kept_for_a_while_and_told_by_their_id(manager, monkeypatch):
    monkeypatch.setattr(jobs, "FINISHED_JOBS_KEPT", 3)
    client = TestClient(app)
    gate = threading.Event()
    running = manager.submit_job("translate", lambda *_: gate.wait(5) and None, paper_id="p")
    # A connection check may run beside a paper's job.
    finished = [_run(manager, "check", f"応答{i}") for i in range(4)]
    try:
        # Only the running ones in the list; a finished one by its id, with its result.
        assert [job["job_id"] for job in client.get("/api/jobs").json()] == [running.job_id]
        told = client.get(f"/api/jobs/{finished[-1].job_id}").json()
        assert told["status"] == "succeeded" and not told["running"] and told["result"] == "応答3"
        assert told["kind"] == "check" and told["error"] is None
        assert client.get(f"/api/jobs/{running.job_id}").json()["running"] is True
        # Beyond FINISHED_JOBS_KEPT the oldest is forgotten.
        assert client.get(f"/api/jobs/{finished[0].job_id}").status_code == 404
        assert client.get(f"/api/jobs/{finished[1].job_id}").status_code == 200
        assert client.get("/api/jobs/unknown").json()["detail"] == "ジョブが見つかりません。"
    finally:
        gate.set()
        assert manager.wait_idle(5)
    # The running job, once it failed (its None is no translation report), is told too.
    assert client.get(f"/api/jobs/{running.job_id}").json()["status"] == "failed"
    assert client.get(f"/api/jobs/{finished[1].job_id}").status_code == 404


def test_the_api_schema_has_the_results():
    schemas = app.openapi()["components"]["schemas"]
    for name in ("JobInfo", "JobKind", "TranslateResult", "ArticleResult", "Usage"):
        assert name in schemas, name
    kinds = set(schemas["JobKind"]["enum"])
    assert kinds == {kind.value for kind in JobKind}
    paths = app.openapi()["paths"]
    assert paths["/api/jobs/{job_id}"]["get"]["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/JobInfo"}
