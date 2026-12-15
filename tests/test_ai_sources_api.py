"""AI work on a PDF of the shared-app library (sidecar/routes/ai.py), with a fake provider."""
import hashlib
from pathlib import Path
import tempfile
import time
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from papeer.infra.paths import library_directory
from sidecar.app import app
from test_workflow import FIXTURE, FakeProvider

PDF = FIXTURE.read_bytes()
SHA = hashlib.sha256(PDF).hexdigest()
SOURCE = f"/api/ai/sources/{SHA}"


@pytest.fixture
def ai():
    with tempfile.TemporaryDirectory() as tmp_dir:
        home = Path(tmp_dir) / "home"
        home.mkdir()
        env = {"PAPEER_HOME": str(home), "PAPEER_TOKEN": "", "PAPEER_DEV_NO_AUTH": "1"}
        with patch.dict("os.environ", env), patch("sidecar.deps.create_provider", lambda s, c=None: FakeProvider(c)):
            yield TestClient(app), home


def finish(client, started):
    assert started.status_code == 200, started.text
    job_id = started.json()["job_id"]
    for _ in range(600):
        job = client.get(f"/api/jobs/{job_id}").json()
        if not job["running"]:
            assert job["error"] is None, job["error"]
            return job
        time.sleep(0.1)
    raise AssertionError("job did not finish")


def upload(client):
    response = client.put(SOURCE, content=PDF, headers={"Content-Type": "application/pdf"})
    assert response.status_code == 200, response.text
    return response.json()["page_count"]


def test_translates_an_uploaded_source_without_a_legacy_library(ai):
    client, home = ai
    assert client.get(SOURCE).json()["cached"] is False
    assert client.put(f"/api/ai/sources/{'0' * 64}", content=PDF).status_code == 400
    count = upload(client)
    finish(client, client.post(f"{SOURCE}/translate", json={"pages": "1"}))
    status = client.get(SOURCE).json()
    assert status["page_count"] == count
    assert status["translation"]["translated_pages"] == [1]
    translated = client.get(f"{SOURCE}/translated.pdf")
    assert hashlib.sha256(translated.content).hexdigest() == status["translation"]["pdf_sha256"]
    assert not list(home.rglob("library.sqlite3"))
    assert not list(library_directory().rglob("library.sqlite3"))


def test_summarizes_an_uploaded_source(ai):
    client, home = ai
    upload(client)
    job = finish(client, client.post(f"{SOURCE}/summary", json={"full_document": True}))
    summary = client.get(f"{SOURCE}/summary").json()
    assert summary["content"] == job["result"]["content"]
    assert f"papeer://{SHA[:32]}/" in summary["content"]
    assert client.get(SOURCE).json()["summary"]["article_sha256"] == summary["article_sha256"]
    assert not list(home.rglob("library.sqlite3"))
    assert not list(library_directory().rglob("library.sqlite3"))
