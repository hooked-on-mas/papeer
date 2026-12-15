"""Native connection for the library SQLite database (`library/library.sqlite3`)."""
from __future__ import annotations

from contextlib import closing, contextmanager
from pathlib import Path
import sqlite3

from papeer.infra.paths import library_directory


def canonical_edit_connection(library_dir: Path | None = None):
    root = Path(library_dir) if library_dir is not None else library_directory()

    @contextmanager
    def connect():
        if root.is_symlink() or root.is_junction():
            raise ValueError("edit-storage-link-refused")
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = root / "library.sqlite3"
        if path.is_symlink() or path.is_junction():
            raise ValueError("edit-storage-link-refused")
        with closing(sqlite3.connect(path, timeout=30)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA foreign_keys=ON")
            try:
                yield db
                db.commit()
            except BaseException:
                db.rollback()
                raise

    return connect
