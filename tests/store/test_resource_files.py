"""papeer/store/resource_files.py: resource bytes as plain files (docs/restructure-cli.md §3.2)."""
from __future__ import annotations

import hashlib
import os
import sqlite3

import pytest

from papeer.store import resource_files
from papeer.store.resource_files import (ResourceFileCorrupt, ResourceFileMissing, ResourceFiles)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def files(tmp_path):
    return ResourceFiles(tmp_path / "library")


def test_write_puts_the_file_at_its_name_and_reads_it_back(files):
    data = b"%PDF-1.7 some bytes"
    digest = sha(data)
    assert files.write(digest, data) == "written"
    assert files.path(digest) == files.root / digest[:2] / digest
    assert files.path(digest).read_bytes() == data
    assert files.exists(digest)
    assert files.read(digest) == data
    assert files.read(digest, len(data)) == data
    files.verify(digest, len(data))
    assert list(files.tmp.iterdir()) == []


def test_write_of_the_same_bytes_again_leaves_the_file_alone(files):
    data = b"same bytes"
    digest = sha(data)
    files.write(digest, data)
    before = files.path(digest).stat()
    assert files.write(digest, data) == "exists"
    after = files.path(digest).stat()
    assert (before.st_mtime_ns, before.st_ino) == (after.st_mtime_ns, after.st_ino)


def test_write_refuses_bytes_whose_hash_is_not_the_name(files):
    with pytest.raises(ValueError, match="resource-hash"):
        files.write(sha(b"one"), b"two")
    assert not files.root.exists() or not any(files.root.rglob("*"))
    assert not files.tmp.exists() or list(files.tmp.iterdir()) == []


@pytest.mark.parametrize("name", ["", "../" + "a" * 61, "A" * 64, "g" * 64, "a" * 63])
def test_a_name_that_is_not_a_sha256_is_refused(files, name):
    with pytest.raises(ValueError, match="resource-sha256-invalid"):
        files.path(name)


def test_a_failed_write_leaves_nothing_at_the_target_and_no_scratch_file(files, monkeypatch):
    data = b"never lands"
    digest = sha(data)

    def broken(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(os, "replace", broken)
    with pytest.raises(OSError):
        files.write(digest, data)
    assert not files.exists(digest)
    assert list(files.tmp.iterdir()) == []


def test_a_cut_off_write_never_shows_half_a_file(files, monkeypatch):
    data = b"x" * 5000
    digest = sha(data)
    seen = []
    real = os.replace

    def watching(source, target):
        seen.append(files.exists(digest))  # Before the rename the name is still free.
        real(source, target)

    monkeypatch.setattr(os, "replace", watching)
    files.write(digest, data)
    assert seen == [False]


def test_a_missing_file_is_a_clear_error(files):
    digest = sha(b"absent")
    for operation in (lambda: files.read(digest), lambda: files.verify(digest, 6)):
        with pytest.raises(ResourceFileMissing) as raised:
            operation()
        assert raised.value.code == "resource-file-missing"
        assert raised.value.sha256 == digest
        assert digest in str(raised.value)


def test_a_file_that_changed_is_never_read(files):
    data = b"original bytes"
    digest = sha(data)
    files.write(digest, data)
    files.path(digest).write_bytes(b"tampered bytes")  # Same length, other content.
    for operation in (lambda: files.read(digest), lambda: files.verify(digest), lambda: files.read(digest, len(data))):
        with pytest.raises(ResourceFileCorrupt) as raised:
            operation()
        assert raised.value.code == "resource-file-corrupt"


def test_a_file_of_another_length_is_corrupt_before_it_is_read(files):
    data = b"twelve bytes"
    digest = sha(data)
    files.write(digest, data)
    files.path(digest).write_bytes(data + b"!")
    with pytest.raises(ResourceFileCorrupt):
        files.read(digest, len(data))
    with pytest.raises(ResourceFileCorrupt):
        files.verify(digest, len(data))


def test_write_repairs_a_damaged_or_truncated_file(files):
    data = b"worth keeping" * 100
    digest = sha(data)
    files.write(digest, data)
    files.path(digest).write_bytes(data[:10])
    assert files.write(digest, data) == "repaired"
    assert files.read(digest, len(data)) == data
    files.path(digest).write_bytes(b"y" * len(data))
    assert files.write(digest, data) == "repaired"
    assert files.read(digest) == data


def test_write_restores_a_deleted_file(files):
    data = b"gone"
    digest = sha(data)
    files.write(digest, data)
    assert files.delete(digest) is True
    assert files.delete(digest) is False
    assert files.write(digest, data) == "written"


def test_another_writer_that_got_there_first_is_not_an_error(files, monkeypatch):
    data = b"two writers"
    digest = sha(data)
    real = os.replace

    def lose_the_race(source, target):
        real(source, target)  # The other writer finished...
        raise PermissionError("the target is busy")  # ...and ours was refused.

    monkeypatch.setattr(os, "replace", lose_the_race)
    assert files.write(digest, data) == "exists"
    assert files.read(digest) == data


def test_a_refused_rename_with_nothing_valid_there_raises_the_os_error(files, monkeypatch):
    data = b"nobody wins"

    def refuse(*_args, **_kwargs):
        raise PermissionError("denied")

    monkeypatch.setattr(os, "replace", refuse)
    with pytest.raises(PermissionError):
        files.write(sha(data), data)


def test_link_or_copy_makes_a_hard_link_when_it_can(files, tmp_path):
    data = b"%PDF original"
    digest = sha(data)
    files.write(digest, data)
    destination = tmp_path / "ai-work" / digest / "original.pdf"
    assert files.link_or_copy(digest, destination) == "linked"
    assert destination.read_bytes() == data
    assert os.path.samefile(destination, files.path(digest))


def test_link_or_copy_copies_when_links_are_not_possible(files, tmp_path, monkeypatch):
    data = b"%PDF original"
    digest = sha(data)
    files.write(digest, data)

    def no_links(*_args, **_kwargs):
        raise OSError("no hard links here")

    monkeypatch.setattr(os, "link", no_links)
    destination = tmp_path / "elsewhere" / "original.pdf"
    assert files.link_or_copy(digest, destination) == "copied"
    assert destination.read_bytes() == data
    assert not os.path.samefile(destination, files.path(digest))
    assert [path.name for path in destination.parent.iterdir()] == ["original.pdf"]


def test_link_or_copy_never_hands_on_a_damaged_file(files, tmp_path):
    data = b"fine at first"
    digest = sha(data)
    files.write(digest, data)
    files.path(digest).write_bytes(b"not fine anymore")
    destination = tmp_path / "ai" / "original.pdf"
    with pytest.raises(ResourceFileCorrupt):
        files.link_or_copy(digest, destination)
    assert not destination.exists()
    with pytest.raises(ResourceFileMissing):
        files.link_or_copy(sha(b"never stored"), destination)


def test_scan_names_the_files_and_the_strays(files):
    one, two = b"first", b"second"
    files.write(sha(one), one)
    files.write(sha(two), two)
    (files.root / "zz").mkdir()
    (files.root / "zz" / "note.txt").write_text("not a resource")
    (files.root / "README").write_text("stray")
    (files.path(sha(one)).parent / "not-a-sha").write_text("stray")
    found, stray = files.scan()
    assert sorted(found) == sorted([sha(one), sha(two)])
    assert found[sha(one)].size == len(one) and found[sha(one)].path == files.path(sha(one))
    assert {path.name for path in stray} == {"zz", "README", "not-a-sha"}


def test_scan_of_a_library_without_resources_is_empty(files):
    assert files.scan() == ({}, [])
    assert list(files.scratch_files()) == []


def test_scratch_files_lists_what_a_cut_off_write_left(files):
    files.tmp.mkdir(parents=True)
    (files.tmp / "left.tmp").write_bytes(b"12345")
    [(path, size, _)] = list(files.scratch_files())
    assert path.name == "left.tmp" and size == 5


def test_a_linked_resources_folder_is_refused(tmp_path):
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    library = tmp_path / "library"
    library.mkdir()
    try:
        os.symlink(outside, library / "resources", target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symbolic links are not available")
    data = b"must not leave the library"
    with pytest.raises(ValueError, match="resource-link-refused"):
        ResourceFiles(library).write(sha(data), data)
    assert list(outside.iterdir()) == []


def test_the_files_of_a_connection_are_those_next_to_its_database(tmp_path):
    database = tmp_path / "library" / "content.sqlite3"
    database.parent.mkdir()
    db = sqlite3.connect(database)
    try:
        found = resource_files.for_connection(db)
    finally:
        db.close()
    assert found.library_dir.resolve() == database.parent.resolve()
    assert found.root.resolve() == (database.parent / "resources").resolve()
    with pytest.raises(ValueError, match="resource-root-unavailable"):
        resource_files.for_connection(sqlite3.connect(":memory:"))
