from __future__ import annotations

import hashlib
import json
from pathlib import Path
import tempfile
import time
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from sidecar.app import app
from sidecar.deps import job_manager

FIXTURE_PDF = Path(__file__).parent / "fixtures/sample.pdf"


@pytest.fixture
def test_env():
    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp_path = Path(tmp_dir)
        with patch.dict("os.environ", {"PAPEER_HOME": str(tmp_path), "PAPEER_TOKEN": "", "PAPEER_DEV_NO_AUTH": "1"}):
            client = TestClient(app)
            yield client, tmp_path


def test_health(test_env):
    client, _ = test_env
    response = client.get("/health")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ok"
    assert "version" in data
    assert "code_version" in data


def test_auth_token():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch.dict("os.environ", {"PAPEER_HOME": str(tmp_dir), "PAPEER_TOKEN": "secret-token-123"}):
            client = TestClient(app)
            # Without token
            resp = client.get("/api/settings")
            assert resp.status_code == 401

            # With invalid token
            resp = client.get("/api/settings", headers={"Authorization": "Bearer wrong"})
            assert resp.status_code == 401

            # With valid token
            resp = client.get("/api/settings", headers={"Authorization": "Bearer secret-token-123"})
            assert resp.status_code == 200

            # <img> tags pass the token as a query parameter instead of a header.
            assert client.get("/api/settings?token=secret-token-123").status_code == 200
            assert client.get("/api/settings?token=wrong").status_code == 401


def test_concurrency_conflict(test_env):
    client, _ = test_env

    def slow_action(cancel, progress):
        time.sleep(1.0)

    job = job_manager.submit_job("check", slow_action, paper_id=None)
    assert job.running

    # Try to submit another global job -> should conflict (409)
    resp = client.post("/api/providers/check")
    assert resp.status_code == 409

    # Wait for completion
    time.sleep(1.1)


def test_prompts_customize_and_reset(test_env):
    client, _ = test_env
    defaults = client.get("/api/prompts/defaults").json()
    assert "translation" in defaults
    assert client.get("/api/prompts").json() == defaults

    client.put("/api/prompts", json={"translation": "custom instruction"})
    assert client.get("/api/prompts").json()["translation"] == "custom instruction"
    assert client.get("/api/prompts/defaults").json()["translation"] == defaults["translation"]

    client.put("/api/prompts", json={"translation": ""})
    assert client.get("/api/prompts").json()["translation"] == defaults["translation"]


def test_translation_concurrency_setting_round_trips(test_env):
    client, _ = test_env
    settings = client.get("/api/settings").json()
    assert settings["translation_concurrency"] == 0

    assert client.put("/api/settings", json={**settings, "translation_concurrency": 2}).status_code == 200
    assert client.get("/api/settings").json()["translation_concurrency"] == 2

    rejected = client.put("/api/settings", json={**settings, "translation_concurrency": 99})
    assert rejected.status_code == 400
    assert client.get("/api/settings").json()["translation_concurrency"] == 2


def test_providers_are_listed_for_the_settings_dialog(test_env):
    client, _ = test_env
    providers = client.get("/api/providers").json()
    assert [p["id"] for p in providers] == ["codex", "claude", "api"]
    api = providers[-1]
    assert api["needs_api_key"] and not api["needs_login"]
    assert [f["key"] for f in api["fields"]] == ["base_url"] and api["fields"][0]["hint"]
    assert client.get("/api/providers/bogus/models").status_code == 400
    assert client.get("/api/providers/api/efforts").json() == [{"id": "", "name": "既定値"}]


@pytest.mark.parametrize("provider", ["antigravity", "gemini"])
def test_retired_connection_public_actions_are_refused(test_env, provider):
    client, _ = test_env

    before = {job.job_id for job in job_manager.get_jobs()}
    for action in ("models", "efforts"):
        response = client.get(f"/api/providers/{provider}/{action}")
        assert response.status_code == 400
        assert "Antigravity連携は提供を終了" in response.json()["detail"]
    for action in ("login", "check"):
        response = client.post(f"/api/providers/{action}", json={"provider": provider})
        assert response.status_code == 400
        assert "Antigravity連携は提供を終了" in response.json()["detail"]
    for field in ("provider", "paper_metadata_provider"):
        response = client.put("/api/settings", json={field: provider})
        assert response.status_code == 400
    assert {job.job_id for job in job_manager.get_jobs()} == before
    assert client.get("/api/settings").json()["provider"] == "codex"


@pytest.mark.parametrize("provider", ["antigravity", "gemini"])
def test_saved_retired_connections_can_be_preserved_and_migrated_independently(test_env, provider):
    client, tmp_path = test_env
    legacy_options = {"cli_path": "C:/legacy/agy.exe", "model": "legacy-model", "reasoning_effort": "high"}
    device_settings = tmp_path / "device" / "settings.json"
    device_settings.parent.mkdir(parents=True, exist_ok=True)
    device_settings.write_text(json.dumps({
        "provider": provider, "model": "legacy-model", "reasoning_effort": "high",
        "paper_metadata_provider": provider, "paper_metadata_model": "legacy-lookup-model",
        "paper_metadata_ai_enabled": True, "provider_options": {"antigravity": legacy_options},
    }), encoding="utf-8")
    original = client.get("/api/settings").json()
    assert original["provider"] == original["paper_metadata_provider"] == "antigravity"

    # Both partial API writes and the full settings form preserve the old selection/options.
    assert client.put("/api/settings", json={"translation_concurrency": 2}).status_code == 200
    assert client.put("/api/settings", json={**original, "translation_concurrency": 3}).status_code == 200
    saved = client.get("/api/settings").json()
    assert saved["translation_concurrency"] == 3
    assert saved["provider_options"]["antigravity"] == legacy_options
    assert saved["model"] == "legacy-model" and saved["reasoning_effort"] == "high"
    assert saved["paper_metadata_model"] == "legacy-lookup-model"
    # Keeping a setting never makes the connection executable, including body-less actions.
    for action in ("login", "check"):
        assert client.post(f"/api/providers/{action}").status_code == 400

    # Translate through API first, then move information lookup to the shared connection.
    assert client.put("/api/settings", json={"provider": "api", "model": "local-model"}).status_code == 200
    assert client.get("/api/settings").json()["paper_metadata_provider"] == "antigravity"
    assert client.put("/api/settings", json={"paper_metadata_provider": ""}).status_code == 200
    migrated = client.get("/api/settings").json()
    assert migrated["provider"] == "api" and migrated["paper_metadata_provider"] == ""
    assert migrated["provider_options"]["antigravity"] == legacy_options
    for field in ("provider", "paper_metadata_provider"):
        assert client.put("/api/settings", json={field: provider}).status_code == 400


def test_connection_settings_round_trip_per_provider(test_env):
    client, tmp_path = test_env
    settings = client.get("/api/settings").json()
    body = {**settings, "provider": "api", "model": "local-model",
            "provider_options": {"api": {"base_url": "http://localhost:11434/v1", "model": "local-model"},
                                 "claude": {"cli_path": "C:/claude.exe"}}}
    assert client.put("/api/settings", json=body).status_code == 200
    saved = client.get("/api/settings").json()
    assert saved["provider"] == "api"
    assert saved["provider_options"]["api"]["base_url"] == "http://localhost:11434/v1"
    assert saved["provider_options"]["api"]["model"] == "local-model"
    assert saved["provider_options"]["claude"] == {"cli_path": "C:/claude.exe"}
    assert client.put("/api/settings", json={**body, "provider": "bogus"}).status_code == 400
    assert client.put("/api/settings", json={**body, "provider": ""}).status_code == 400

    # A partial update keeps every other saved value.
    assert client.put("/api/settings", json={"translation_concurrency": 2}).status_code == 200
    partial = client.get("/api/settings").json()
    assert partial["translation_concurrency"] == 2
    assert partial["provider"] == "api" and partial["provider_options"]["claude"] == {"cli_path": "C:/claude.exe"}
    # Keys the API does not know, such as the flat codex_path/api_base of settings.json before
    # provider_options, are ignored in a request: only the settings file is migrated (Settings.load).
    assert client.put("/api/settings", json={"provider": "codex", "codex_path": "C:/codex.exe",
                                             "api_base": "http://localhost:9999/v1"}).status_code == 200
    flat = client.get("/api/settings").json()
    assert flat["provider"] == "codex" and "codex" not in flat["provider_options"]
    assert flat["provider_options"]["api"]["base_url"] == "http://localhost:11434/v1"
    assert not {"codex_path", "api_base"} & flat.keys()


def test_settings_file_with_keys_of_a_newer_version_still_loads(test_env):
    # settings.json lives in the (synced) library, so a newer Papeer on another PC may have written keys this one
    # does not know. They must not stop the settings from loading or being saved.
    client, tmp_path = test_env
    device_settings = tmp_path / "device" / "settings.json"
    device_settings.parent.mkdir(parents=True, exist_ok=True)
    device_settings.write_text(json.dumps(
        {"provider": "claude", "model": "claude-x", "future_option": {"a": 1}}), "utf-8")
    settings = client.get("/api/settings").json()
    assert settings["provider"] == "claude" and settings["model"] == "claude-x"
    assert "future_option" not in settings
    assert client.put("/api/settings", json={**settings, "timeout_seconds": 600}).status_code == 200
    assert client.get("/api/settings").json()["timeout_seconds"] == 600


def test_legacy_settings_file_is_served_in_the_new_shape(test_env):
    client, tmp_path = test_env
    device_settings = tmp_path / "device" / "settings.json"
    device_settings.parent.mkdir(parents=True, exist_ok=True)
    device_settings.write_text(json.dumps(
        {"provider": "gemini", "model": "gemini-x", "gemini_path": "C:/agy.exe"}), "utf-8")
    settings = client.get("/api/settings").json()
    assert settings["provider"] == "antigravity"
    assert settings["provider_options"]["antigravity"]["cli_path"] == "C:/agy.exe"


def test_unknown_effort_for_one_run_is_rejected(test_env):
    client, _ = test_env
    content = FIXTURE_PDF.read_bytes()
    source = f"/api/ai/sources/{hashlib.sha256(content).hexdigest()}"
    assert client.put(source, content=content).status_code == 200
    response = client.post(f"{source}/translate", json={"pages": "1", "effort": "ultra"})
    assert response.status_code == 400 and "effort" in response.json()["detail"]


def test_api_connection_needs_no_login(test_env):
    client, _ = test_env
    response = client.post("/api/providers/login", json={"provider": "api"})
    assert response.status_code == 200
    assert response.json()["already"] is False
    assert client.post("/api/providers/login", json={"provider": "bogus"}).status_code == 400
