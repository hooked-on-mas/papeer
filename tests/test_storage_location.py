"""This PC's choice of data folder (storage-location.json, written by earlier versions) is still honoured."""
from contextlib import contextmanager
import json
import os
import subprocess
import sys
import time

import pytest

from papeer.infra import paths
from papeer.infra.instance import LibraryLock


@pytest.fixture
def library(monkeypatch):
    monkeypatch.delenv("PAPEER_DATA_DIR", raising=False)
    monkeypatch.delenv("PAPERDESK_DATA_DIR", raising=False)
    root = paths.data_directory()
    root.mkdir(parents=True, exist_ok=True)
    (root / "memo.md").write_text("initial", "utf-8")
    return root


def select(value: dict) -> None:
    setting = paths.device_directory() / "storage-location.json"
    setting.parent.mkdir(parents=True, exist_ok=True)
    setting.write_text(json.dumps(value), "utf-8")


@contextmanager
def stopped(process):
    try:
        yield
    finally:
        assert process.stdin is not None
        process.stdin.close()
        try:
            process.wait(30)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(10)
        if process.stderr:
            process.stderr.close()


def test_environment_override_takes_precedence(library, tmp_path, monkeypatch):
    select({"path": str(tmp_path / "selected")})
    assert paths.data_directory() == tmp_path / "selected"
    override = tmp_path / "override"
    monkeypatch.setenv("PAPEER_DATA_DIR", str(override))
    assert paths.data_directory() == override


def test_invalid_location_setting_does_not_fall_back_to_empty_library(library):
    select({"path": "relative"})
    with pytest.raises(ValueError, match="保存先の設定"):
        paths.data_directory()


def test_oversized_location_setting_does_not_fall_back_to_empty_library(library):
    select({"path": str(library), "padding": "x" * 65_536})
    with pytest.raises(ValueError, match="保存先の設定"):
        paths.data_directory()
    assert (library / "memo.md").read_text("utf-8") == "initial"


@pytest.mark.parametrize("occupied", [False, True])
def test_real_startup_preserves_pending_location_until_explicit_admission(library, tmp_path, occupied):
    """Canonical startup keeps both old roots/settings unchanged for deliberate P6 admission."""
    from papeer.infra.instance import read_instance

    root, target = library, tmp_path / "new-library"
    select({"path": str(root), "pending": {"source": str(root), "destination": str(target)}})
    if occupied:
        target.mkdir()
        (target / "existing.txt").write_text("keep", "utf-8")
    setting = paths.device_directory() / "storage-location.json"
    setting_before = setting.read_bytes(), setting.stat().st_mtime_ns

    def bodies(folder):
        return {path.relative_to(folder).as_posix(): (path.read_bytes(), path.stat().st_mtime_ns)
                for path in folder.rglob('*') if path.is_file()} if folder.exists() else None

    source_before, target_before = bodies(root), bodies(target)
    env = os.environ | {"PAPEER_TOKEN": "storage-startup-token", "PAPEER_PORT": "0",
                        "PAPEER_WATCH_STDIN": "1", "PAPEER_LAUNCHER": "app"}
    process = subprocess.Popen([sys.executable, "-m", "sidecar"], env=env, stdin=subprocess.PIPE,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    with stopped(process):
        deadline = time.monotonic() + 60
        info = None
        while time.monotonic() < deadline and process.poll() is None:
            info = read_instance(root)
            if info is not None:
                break
            time.sleep(0.05)
        assert info is not None, "sidecar did not advertise the selected library"
        assert info.data_dir == str(root)
        assert (setting.read_bytes(), setting.stat().st_mtime_ns) == setting_before
        assert bodies(root) == source_before
        assert bodies(target) == target_before
        assert not list(target.parent.glob('.papeer-storage-*'))
        probe = LibraryLock()
        try:
            assert probe.try_acquire(root) is False
            assert probe.try_acquire(target) is True
        finally:
            probe.release()
