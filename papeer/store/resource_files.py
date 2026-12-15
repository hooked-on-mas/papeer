"""The bytes of resources (PDFs, images, attachments) as plain files next to the library database
(docs/restructure-cli.md §3.2, §5).

`resources/<first two characters>/<sha256>`, no extension: the name is the SHA-256 of the content, so one file
serves every library and every resource that has those bytes. The database keeps only the metadata
(`edit_resources`) and, for resources received while joining a Drive library, the sha256 of the staged file.

The rules every caller relies on:
- A file is written to `tmp/`, flushed to disk, and renamed into place, so a reader never sees half a file.
  A file that is already there with the right size and hash is left alone (dedupe); a damaged one is replaced.
- The file is written *before* the row that names it (the caller writes the row after `write` returns), so a
  crash leaves at worst a file no row names, which `papeer-cli maint gc` removes later; never a row without
  its file.
- Bytes are checked against their SHA-256 when written and when read; a reader is never handed bytes whose
  hash differs (ResourceFileCorrupt), and a missing file is ResourceFileMissing.
- Files are never deleted here except by `delete`, which only `maint gc` calls.
"""
from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import re
import shutil
import sqlite3
import uuid

RESOURCES = "resources"
TMP = "tmp"
_SHA256 = re.compile(r"[0-9a-f]{64}")
_SHARD = re.compile(r"[0-9a-f]{2}")
_CHUNK = 1024 * 1024


class ResourceFileError(Exception):
    """A resource file cannot be used. `code` says why, `sha256` which file; the message is for the user."""

    code = "resource-file-invalid"

    def __init__(self, sha256: str, message: str) -> None:
        super().__init__(message)
        self.sha256 = sha256


class ResourceFileMissing(ResourceFileError):
    code = "resource-file-missing"


class ResourceFileCorrupt(ResourceFileError):
    code = "resource-file-corrupt"


@dataclass(frozen=True)
class FileInfo:
    sha256: str
    path: Path
    size: int
    mtime: float


def _hex(sha256: str) -> str:
    if not isinstance(sha256, str) or not _SHA256.fullmatch(sha256):
        raise ValueError("resource-sha256-invalid")
    return sha256


def library_directory(db: sqlite3.Connection) -> Path:
    """The folder of the database file `db` is connected to: the library folder."""
    for _, name, file in db.execute("PRAGMA database_list").fetchall():
        if name == "main" and file:
            return Path(file).parent
    raise ValueError("resource-root-unavailable")


def for_connection(db: sqlite3.Connection) -> ResourceFiles:
    """The resource files that belong to the database `db` is connected to."""
    return ResourceFiles(library_directory(db))


class ResourceFiles:
    """The resource files of one library folder: `<folder>/resources/<aa>/<sha256>`, scratch space `<folder>/tmp`.

    This is the single place that decides where they are; the library folder is the folder of the database.
    """

    def __init__(self, library_dir: Path | str) -> None:
        self.library_dir = Path(library_dir)
        self.root = self.library_dir / RESOURCES
        self.tmp = self.library_dir / TMP

    def path(self, sha256: str) -> Path:
        _hex(sha256)
        return self.root / sha256[:2] / sha256

    def exists(self, sha256: str) -> bool:
        return self.path(sha256).is_file()

    # --- checking ---

    @staticmethod
    def _digest(path: Path) -> tuple[int, str]:
        """(size, SHA-256) of a file, read in pieces: a large PDF is never held in memory for this."""
        digest, size = hashlib.sha256(), 0
        with open(path, "rb") as file:
            while chunk := file.read(_CHUNK):
                digest.update(chunk)
                size += len(chunk)
        return size, digest.hexdigest()

    def _check(self, sha256: str, byte_length: int | None) -> None:
        """Raise ResourceFileMissing / ResourceFileCorrupt unless the file is there with the right size and hash."""
        path = self.path(sha256)
        label = f"{RESOURCES}/{sha256[:2]}/{sha256}"
        try:
            if byte_length is not None and path.stat().st_size != byte_length:
                raise ResourceFileCorrupt(sha256, f"資料のファイルの大きさが記録と違います（{label}）。")
            size, actual = self._digest(path)
        except (FileNotFoundError, NotADirectoryError):
            raise ResourceFileMissing(sha256, f"資料のファイルが見つかりません（{label}）。") from None
        if actual != sha256 or (byte_length is not None and size != byte_length):
            raise ResourceFileCorrupt(sha256, f"資料のファイルの内容が壊れています（{label}）。")

    def verify(self, sha256: str, byte_length: int | None = None) -> None:
        """Check the file without keeping it (ResourceFileMissing / ResourceFileCorrupt)."""
        self._check(sha256, byte_length)

    def read(self, sha256: str, byte_length: int | None = None) -> bytes:
        """The bytes of the file, which hash to `sha256` (and are `byte_length` long when it is given)."""
        path = self.path(sha256)
        label = f"{RESOURCES}/{sha256[:2]}/{sha256}"
        try:
            if byte_length is not None and path.stat().st_size != byte_length:
                raise ResourceFileCorrupt(sha256, f"資料のファイルの大きさが記録と違います（{label}）。")
            data = path.read_bytes()
        except (FileNotFoundError, NotADirectoryError):
            raise ResourceFileMissing(sha256, f"資料のファイルが見つかりません（{label}）。") from None
        if hashlib.sha256(data).hexdigest() != sha256 or (byte_length is not None and len(data) != byte_length):
            raise ResourceFileCorrupt(sha256, f"資料のファイルの内容が壊れています（{label}）。")
        return data

    # --- writing ---

    def _directory(self, directory: Path) -> None:
        if directory.is_symlink() or directory.is_junction():
            raise ValueError("resource-link-refused")
        directory.mkdir(parents=True, exist_ok=True)

    def write(self, sha256: str, data: bytes) -> str:
        """Put `data` (which must hash to `sha256`) at its place; "exists", "written", or "repaired" (a damaged
        file of that name was replaced).

        Atomic: the bytes go to a file in tmp/, are flushed to disk, and replace the target in one step. Nothing
        is left at the target if the write fails.
        """
        _hex(sha256)
        data = bytes(data)
        if hashlib.sha256(data).hexdigest() != sha256:
            raise ValueError("resource-hash")
        target = self.path(sha256)
        try:
            self._check(sha256, len(data))
            return "exists"
        except ResourceFileMissing:
            outcome = "written"
        except ResourceFileCorrupt:
            outcome = "repaired"
        self._directory(self.root)
        self._directory(target.parent)
        self._directory(self.tmp)
        scratch = self.tmp / f"{sha256}.{uuid.uuid4().hex}.tmp"
        try:
            with open(scratch, "xb") as file:
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
            if scratch.stat().st_size != len(data):
                raise OSError("resource-short-write")
            try:
                os.replace(scratch, target)
            except OSError as error:
                # Another writer (or a scanner holding the old file) got there first: fine if what is there is right.
                try:
                    self._check(sha256, len(data))
                except ResourceFileError:
                    raise error from None
                return "exists"
            _sync_directory(target.parent)
        finally:
            scratch.unlink(missing_ok=True)
        return outcome

    def link_or_copy(self, sha256: str, destination: Path) -> str:
        """Make `destination` (a file in another folder) the same bytes as the resource: a hard link, or a copy
        when the two are on different drives or the file system has no links. "linked" or "copied". The
        resource is checked first, so a damaged file is never handed on. An existing `destination` is replaced."""
        self.verify(sha256)
        source = self.path(sha256)
        destination = Path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        scratch = destination.with_name(f"{destination.name}.{uuid.uuid4().hex}.tmp")
        try:
            try:
                os.link(source, scratch)
                outcome = "linked"
            except OSError:
                shutil.copyfile(source, scratch)
                outcome = "copied"
            os.replace(scratch, destination)
        finally:
            scratch.unlink(missing_ok=True)
        return outcome

    # --- listing and deleting (for maint verify / gc) ---

    def scan(self) -> tuple[dict[str, FileInfo], list[Path]]:
        """({sha256: FileInfo} of every file named as a resource, the paths of everything else under resources/)."""
        found: dict[str, FileInfo] = {}
        stray: list[Path] = []
        if not self.root.is_dir():
            return found, stray
        with os.scandir(self.root) as shards:
            for shard in sorted(shards, key=lambda entry: entry.name):
                if not shard.is_dir(follow_symlinks=False) or not _SHARD.fullmatch(shard.name):
                    stray.append(Path(shard.path))
                    continue
                with os.scandir(shard.path) as entries:
                    for entry in sorted(entries, key=lambda item: item.name):
                        if (entry.is_file(follow_symlinks=False) and _SHA256.fullmatch(entry.name)
                                and entry.name.startswith(shard.name)):
                            stat = entry.stat(follow_symlinks=False)
                            found[entry.name] = FileInfo(entry.name, Path(entry.path), stat.st_size, stat.st_mtime)
                        else:
                            stray.append(Path(entry.path))
        return found, stray

    def scratch_files(self) -> Iterator[tuple[Path, int, float]]:
        """(path, size, mtime) of every file in tmp/: what a write that was cut off leaves."""
        if not self.tmp.is_dir():
            return
        with os.scandir(self.tmp) as entries:
            for entry in sorted(entries, key=lambda item: item.name):
                if entry.is_file(follow_symlinks=False):
                    stat = entry.stat(follow_symlinks=False)
                    yield Path(entry.path), stat.st_size, stat.st_mtime

    def delete(self, sha256: str) -> bool:
        """Remove the file; whether there was one. Only `maint gc` calls this, for a file no row names."""
        path = self.path(sha256)
        try:
            path.unlink()
        except FileNotFoundError:
            return False
        return True


def _sync_directory(directory: Path) -> None:
    """Make the rename durable where the OS allows (POSIX); Windows cannot open a directory to flush it."""
    if os.name == "nt":
        return
    try:
        descriptor = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(descriptor)
    except OSError:
        pass
    finally:
        os.close(descriptor)
