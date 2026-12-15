"""Unified PAPEER_HOME layout and production unmigrated legacy guard."""
from __future__ import annotations

import json
from pathlib import Path
import sys

import pytest

from papeer.infra import paths
from papeer.store.bootstrap.canonical_local_grant_sqlite import discover_local_grant
from sidecar import deps
from sidecar.host.canonical_host import AuthorityError, NativeAuthority


@pytest.fixture
def home(tmp_path, monkeypatch):
    for variable in ("PAPEER_HOME", "LOCALAPPDATA", "APPDATA", "HOME",
                     "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"):
        monkeypatch.delenv(variable, raising=False)
    return tmp_path


def _places() -> tuple[Path, Path, Path, Path, Path]:
    return (paths.library_directory(), paths.device_directory(), paths.ai_work_directory(),
            paths.cache_directory(), paths.log_directory())


def test_windows_frozen_uses_papeer_data(home, tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    local = tmp_path / "local"
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    root = local / "PapeerData"
    assert paths.home_directory() == root
    assert not paths.development_mode()
    assert _places() == (root / "library", root / "device", root / "ai-work", root / "cache", root / "logs")
    assert paths.database_path() == root / "library" / "library.sqlite3"


def test_source_run_keeps_everything_under_papeer_dev(home, tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.delattr(sys, "frozen", raising=False)
    local = tmp_path / "local"
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    dev = local / "PapeerDev"
    assert paths.development_mode()
    assert _places() == (dev / "library", dev / "device", dev / "ai-work", dev / "cache", dev / "logs")


def test_papeer_home_holds_every_folder(home, tmp_path, monkeypatch):
    monkeypatch.setenv("PAPEER_HOME", str(tmp_path / "custom"))
    custom = tmp_path / "custom"
    assert paths.home_directory() == custom
    assert paths.development_mode()
    assert _places() == (custom / "library", custom / "device", custom / "ai-work", custom / "cache", custom / "logs")


def test_windows_without_local_appdata_uses_the_usual_one(home, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    assert paths.home_directory() == home / "AppData" / "Local" / "PapeerData"


def test_macos_frozen_uses_application_support_papeer_data(home, monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    root = home / "Library" / "Application Support" / "PapeerData"
    assert paths.home_directory() == root
    assert _places() == (root / "library", root / "device", root / "ai-work", root / "cache", root / "logs")


def test_linux_follows_xdg_data_home(home, tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    xdg_data = tmp_path / "data"
    monkeypatch.setenv("XDG_DATA_HOME", str(xdg_data))
    root = xdg_data / "papeer"
    assert paths.home_directory() == root
    assert _places() == (root / "library", root / "device", root / "ai-work", root / "cache", root / "logs")


@pytest.mark.parametrize("value", ["", "relative/folder", "./here"])
def test_linux_ignores_non_absolute_xdg_data_home(home, monkeypatch, value):
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.setenv("XDG_DATA_HOME", value)
    assert paths.home_directory() == home / ".local/share" / "papeer"


def test_production_startup_refuses_to_create_empty_db_when_unmigrated_legacy_exists(home, tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    local = tmp_path / "local"
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    monkeypatch.setattr(deps, "get_auth_token", lambda: "test-token")

    assert not paths.unmigrated_legacy_exists()
    assert discover_local_grant(paths.database_path()) == {"status": "setup-required", "reason": "absent"}

    # Legacy DB in default location (.Papeer-shared-app/content.sqlite3).
    legacy_db = local / ".Papeer-shared-app" / "content.sqlite3"
    legacy_db.parent.mkdir(parents=True)
    legacy_db.write_bytes(b"legacy")
    assert paths.unmigrated_legacy_exists()
    assert discover_local_grant(paths.database_path()) == {"status": "recovery-required", "reason": "migration-required"}
    with pytest.raises(AuthorityError, match="migration-required"):
        NativeAuthority().provision("Bearer test-token")
    assert not paths.database_path().exists()

    # Development PAPEER_HOME override is never blocked by unmigrated legacy data.
    monkeypatch.setenv("PAPEER_HOME", str(tmp_path / "dev-home"))
    assert discover_local_grant(paths.database_path()) == {"status": "setup-required", "reason": "absent"}

    # storage-location.json pointing elsewhere is also detected.
    monkeypatch.delenv("PAPEER_HOME")
    legacy_db.unlink()
    assert not paths.unmigrated_legacy_exists()
    custom_legacy = tmp_path / "moved" / "MyLib"
    shared_custom = tmp_path / "moved" / ".MyLib-shared-app" / "content.sqlite3"
    shared_custom.parent.mkdir(parents=True)
    shared_custom.write_bytes(b"moved-legacy")
    sync_dir = local / "PapeerSync"
    sync_dir.mkdir(parents=True)
    (sync_dir / "storage-location.json").write_text(json.dumps({"path": str(custom_legacy)}), "utf-8")
    assert paths.unmigrated_legacy_exists()
