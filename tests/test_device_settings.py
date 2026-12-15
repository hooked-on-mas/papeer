"""Settings live in one device file (device/settings.json) and preserve sibling cli keys."""
from __future__ import annotations

from dataclasses import replace
import json
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from papeer.ai.settings import Settings, device_settings_path
from papeer.infra.paths import device_directory


def read(path: Path) -> dict:
    return json.loads(path.read_text("utf-8"))


def test_device_settings_live_under_device_directory(isolated_app_data):
    assert device_settings_path() == device_directory() / "settings.json"
    assert device_settings_path().is_relative_to(isolated_app_data)


def test_saving_and_loading_round_trip_in_one_device_file(tmp_path):
    settings = Settings(provider="api", model="local-model", provider_options={
        "api": {"base_url": "http://localhost:11434/v1", "model": "local-model"},
        "codex": {"cli_path": "C:/codex.exe"}})
    settings.save()
    saved = read(device_settings_path())
    assert saved["provider_options"] == {
        "api": {"base_url": "http://localhost:11434/v1", "model": "local-model"},
        "codex": {"cli_path": "C:/codex.exe"},
    }
    assert "api_key" not in saved
    assert replace(Settings.load(), api_key="") == settings

    # Explicit root still works for isolated unit tests.
    settings.save(tmp_path)
    assert replace(Settings.load(tmp_path), api_key="") == settings


def test_cli_default_library_is_preserved_and_not_treated_as_unknown():
    path = device_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"provider": "claude", "cli": {"defaultLibrary": "lib-123"}}), "utf-8")
    loaded, unknown = Settings.load_with_unknown_keys()
    assert loaded.provider == "claude"
    assert unknown == []

    Settings(provider="api", model="m").save()
    saved = read(path)
    assert saved["provider"] == "api"
    assert saved["cli"] == {"defaultLibrary": "lib-123"}


@pytest.mark.parametrize("model", ["gpt-5.6-sol", "llama3.1:8b", "hf.co/user/model-GGUF:Q4_K_M", "claude_opus", "",
                                   "opus[1m]", "claude-sonnet-4-5[1m]", "claude-opus-4-1@20250805", "model@q4_k_m",
                                   "llama3+tools"])
def test_model_names_that_are_accepted(model):
    assert Settings(model=model).model == model


@pytest.mark.parametrize("model", ["-c", "--config=x", "gpt 5", "model;rm", "a\nb", "モデル", "modèle",
                                   "a&b", "a|b", "%PATH%", "a^b", '"quoted"'])
def test_model_names_that_are_rejected(model):
    with pytest.raises(ValueError, match="モデル名"):
        Settings(model=model)
    with pytest.raises(ValueError, match="モデル名"):
        Settings(provider_options={"codex": {"model": model}})


def test_bad_saved_model_falls_back_instead_of_breaking_settings(tmp_path):
    (tmp_path / "settings.json").write_text(json.dumps(
        {"model": "--dangerous", "provider_options": {"claude": {"model": "-x", "reasoning_effort": "low"}}}), "utf-8")
    settings = Settings.load(tmp_path)
    # The connection's own default, not Settings.model's Codex model handed to another CLI.
    assert settings.model == ""
    assert settings.options("claude") == {"reasoning_effort": "low"}


def test_settings_api_rejects_unsafe_model_names(tmp_path, monkeypatch):
    from sidecar.app import app
    monkeypatch.setenv("PAPEER_HOME", str(tmp_path))
    monkeypatch.setenv("PAPEER_DEV_NO_AUTH", "1")
    client = TestClient(app)
    assert client.put("/api/settings", json={"model": "--config=x"}).status_code == 400
    assert client.put("/api/settings", json={"provider_options": {"codex": {"model": "-c"}}}).status_code == 400
    assert client.put("/api/settings", json={"model": "gpt-5.6-sol"}).status_code == 200


def test_settings_update_keeps_what_was_left_out_and_merges_connection_options():
    saved = Settings(model="saved-model", timeout_seconds=300,
                     provider_options={"codex": {"cli_path": "C:/codex.exe", "model": "m"}, "api": {"base_url": "http://x"}})
    updated = saved.updated({"reasoning_effort": "high", "provider_options": {"codex": {"model": "n"}}})
    assert (updated.model, updated.timeout_seconds, updated.reasoning_effort) == ("saved-model", 300, "high")
    assert updated.provider_options == {"codex": {"cli_path": "C:/codex.exe", "model": "n"}, "api": {"base_url": "http://x"}}
    assert saved.provider_options["codex"]["model"] == "m"
    with pytest.raises(ValueError):
        saved.updated({"reasoning_effort": "extreme"})


def test_unknown_keys_are_reported_and_dropped_only_by_saving(tmp_path):
    (tmp_path / "settings.json").write_text(json.dumps({
        "provider": "claude", "model": "claude-x", "timeout_seconds": 600, "translation_concurrency": 2,
        "reasoning_effort": "high", "provider_options": {"claude": {"model": "claude-x", "future_option": "1"}},
        "future_setting": True, "another_new": {"a": 1},
    }), "utf-8")
    settings, unknown = Settings.load_with_unknown_keys(tmp_path)
    assert unknown == ["another_new", "future_setting"]
    assert settings == Settings.load(tmp_path)

    settings.save(tmp_path)
    saved = read(tmp_path / "settings.json")
    assert not {"future_setting", "another_new"} & saved.keys()
    assert saved["provider_options"]["claude"]["future_option"] == "1"
    assert Settings.load_with_unknown_keys(tmp_path)[1] == []


def test_older_flat_keys_are_not_unknown(tmp_path):
    (tmp_path / "settings.json").write_text(json.dumps({
        "provider": "gemini", "model": "m", "reasoning_effort": "", "timeout_seconds": 900, "translation_concurrency": 0,
        "api_key": "old", "provider_options": {"gemini": {"model": "m"}},
        "codex_path": "C:/codex.exe", "claude_path": "C:/claude.exe", "gemini_path": "C:/agy.exe",
        "base_url": "http://localhost:1234/v1", "api_base": "http://localhost:1234/v1",
    }), "utf-8")
    settings, unknown = Settings.load_with_unknown_keys(tmp_path)
    assert unknown == []
    assert settings.provider == "antigravity"
    assert Settings.load_with_unknown_keys(tmp_path / "missing")[1] == []


def test_settings_api_reports_unknown_keys_and_logs_dropping_them(tmp_path, monkeypatch, caplog):
    from sidecar.app import app
    monkeypatch.setenv("PAPEER_HOME", str(tmp_path))
    monkeypatch.setenv("PAPEER_DEV_NO_AUTH", "1")
    device_settings_path().parent.mkdir(parents=True, exist_ok=True)
    device_settings_path().write_text(json.dumps({"model": "m", "future_setting": 1, "codex_path": ""}), "utf-8")
    client = TestClient(app)
    body = client.get("/api/settings").json()
    assert body["unknown_keys"] == ["future_setting"]
    assert body["model"] == "m"
    with caplog.at_level("WARNING", logger="papeer.sidecar"):
        assert client.put("/api/settings", json={"model": "updated"}).status_code == 200
    assert "future_setting" in caplog.text
    assert "future_setting" not in read(device_settings_path())
