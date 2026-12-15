import json
from contextlib import contextmanager
import shutil

from fastapi.testclient import TestClient
import pymupdf
import pytest

from papeer.core import notebook
from papeer.core.storage import Library


@pytest.fixture
def book(tmp_path, monkeypatch):
    lib = Library(tmp_path / "library")
    monkeypatch.setenv("PAPEER_DATA_DIR", str(lib.root))
    monkeypatch.setenv("PAPEER_DEV_NO_AUTH", "1")
    from sidecar.app import app
    with TestClient(app) as client:
        yield lib, client


@pytest.mark.parametrize("target", ["notebook.json", "original.pdf"])
def test_file_failure_rolls_back_then_retries(book, monkeypatch, target):
    lib, _ = book
    identity = notebook.create(lib, "復旧", {})
    before = notebook.read(lib, identity)
    original = (lib.folder(identity) / "original.pdf").read_bytes()
    function = notebook.atomic_write_text if target.endswith("json") else notebook.atomic_write_bytes
    once = True
    def fail(path, data):
        nonlocal once
        if path.name == target and once:
            once = False
            raise OSError("simulated replacement failure")
        return function(path, data)
    monkeypatch.setattr(notebook, "atomic_write_text" if target.endswith("json") else "atomic_write_bytes", fail)
    with pytest.raises(OSError):
        notebook.change(lib, identity, 1, "append")
    assert notebook.read(lib, identity) == before
    assert (lib.folder(identity) / "original.pdf").read_bytes() == original
    assert lib.paper(identity)["pages"] == 1
    assert len(notebook.change(lib, identity, 1, "append")["pages"]) == 2


def test_interrupted_post_commit_cleanup_finishes_on_live_open(book, monkeypatch):
    lib, _ = book
    identity = notebook.create(lib, "復旧", {})
    clean = notebook._clean
    monkeypatch.setattr(notebook, "_clean", lambda folder: (_ for _ in ()).throw(KeyboardInterrupt()))
    with pytest.raises(KeyboardInterrupt):
        notebook.change(lib, identity, 1, "append")
    folder = lib.folder(identity)
    journal = folder / ".notebook-change.json"
    assert journal.exists()
    assert json.loads(journal.read_text("utf-8"))["after"]["revision"] == 2
    monkeypatch.setattr(notebook, "_clean", clean)
    reopened = Library(lib.root)
    assert len(notebook.read(reopened, identity)["pages"]) == reopened.paper(identity)["pages"] == 2
    assert not journal.exists()


def test_commit_failure_restores_database_files_and_annotations(book, monkeypatch):
    lib, _ = book
    identity = notebook.create(lib, "復旧", {})
    mark = lib.add_bookmark(identity, 1, "original", "", "重要", "残す")
    original = lib.connection
    @contextmanager
    def fail_commit():
        with original() as db:
            yield db
            if db.in_transaction:
                raise OSError("simulated database commit failure")
    monkeypatch.setattr(lib, "connection", fail_commit)
    with pytest.raises(OSError):
        notebook.change(lib, identity, 1, "append")
    monkeypatch.setattr(lib, "connection", original)
    assert notebook.read(lib, identity)["revision"] == 1
    assert lib.paper(identity)["pages"] == 1
    assert lib.bookmarks(identity) == [mark]
    with pymupdf.open(lib.folder(identity) / "original.pdf") as pdf:
        assert len(pdf) == 1


def test_snapshot_comparison_never_replays_notebook_recovery(book, monkeypatch, tmp_path):
    from papeer.core.drive_sync import library_difference
    lib, _ = book
    identity = notebook.create(lib, "復旧", {})
    monkeypatch.setattr(notebook, "_clean", lambda folder: (_ for _ in ()).throw(KeyboardInterrupt()))
    with pytest.raises(KeyboardInterrupt):
        notebook.change(lib, identity, 1, "append")
    snapshot = tmp_path / "snapshot"
    shutil.copytree(lib.root, snapshot)
    before = {path.relative_to(snapshot): path.read_bytes() for path in snapshot.rglob("*") if path.is_file()}
    library_difference(lib.root / "library.sqlite3", snapshot / "library.sqlite3")
    assert {path.relative_to(snapshot): path.read_bytes() for path in snapshot.rglob("*") if path.is_file()} == before
