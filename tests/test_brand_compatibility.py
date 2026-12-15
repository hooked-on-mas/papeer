import sys

from papeer.infra.paths import app_env, data_directory


def test_data_directory_no_longer_reads_the_paperdesk_folder(tmp_path, monkeypatch):
    # PaperDesk kept its library in %LOCALAPPDATA%\PaperDesk; one still there is expected to have been moved.
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.delenv("PAPEER_DATA_DIR", raising=False)
    monkeypatch.delenv("PAPERDESK_DATA_DIR", raising=False)
    monkeypatch.setenv("PAPEER_HOME", str(tmp_path))
    (tmp_path / "PaperDesk" / "papers" / "a").mkdir(parents=True)
    assert data_directory() == tmp_path / "Papeer"
    monkeypatch.setenv("PAPERDESK_DATA_DIR", str(tmp_path / "old"))
    assert data_directory() == tmp_path / "old"
    monkeypatch.setenv("PAPEER_DATA_DIR", str(tmp_path / "new"))
    assert data_directory() == tmp_path / "new"


def test_new_env_overrides_legacy_including_empty_token(monkeypatch):
    monkeypatch.delenv("PAPEER_TOKEN", raising=False)
    monkeypatch.setenv("PAPERDESK_TOKEN", "legacy")
    assert app_env("TOKEN") == "legacy"
    monkeypatch.setenv("PAPEER_TOKEN", "")
    assert app_env("TOKEN") == ""
