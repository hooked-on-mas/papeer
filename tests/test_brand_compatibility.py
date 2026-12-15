import sys

from papeer.infra.paths import app_env, home_directory, library_directory


def test_home_directory_ignores_legacy_paperdesk_and_data_dir_vars(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.delenv("PAPEER_DATA_DIR", raising=False)
    monkeypatch.delenv("PAPERDESK_DATA_DIR", raising=False)
    monkeypatch.setenv("PAPEER_HOME", str(tmp_path))
    (tmp_path / "PaperDesk" / "papers" / "a").mkdir(parents=True)
    assert home_directory() == tmp_path
    assert library_directory() == tmp_path / "library"
    monkeypatch.setenv("PAPERDESK_DATA_DIR", str(tmp_path / "old"))
    monkeypatch.setenv("PAPEER_DATA_DIR", str(tmp_path / "new"))
    assert home_directory() == tmp_path
    assert library_directory() == tmp_path / "library"


def test_new_env_overrides_legacy_including_empty_token(monkeypatch):
    monkeypatch.delenv("PAPEER_TOKEN", raising=False)
    monkeypatch.setenv("PAPERDESK_TOKEN", "legacy")
    assert app_env("TOKEN") == "legacy"
    monkeypatch.setenv("PAPEER_TOKEN", "")
    assert app_env("TOKEN") == ""
