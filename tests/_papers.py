"""Tests only: several PDFs in one folder, each a papeer.core.ai_cache.CachedPaper the engine works on.

The app gives the engine one CachedPaper: no status, no dictionary. Engine tests also need several
papers, the status a run reports and the database the dictionary reads, which this adds.
"""
from __future__ import annotations

from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3

from papeer.core.ai_cache import CachedPaper, write_document
from papeer.core.fileio import atomic_write_bytes
from papeer.core.paths import PaperFiles
from papeer.pdf.pdf_engine import extract_pdf


class Papers:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self._write("CREATE TABLE IF NOT EXISTS papers (id TEXT PRIMARY KEY, sha256 TEXT, status TEXT)")
        self._write("CREATE TABLE IF NOT EXISTS pages (paper_id TEXT, number INTEGER, text TEXT)")

    def _write(self, sql: str, *values: object) -> None:
        with closing(sqlite3.connect(self.root / "library.sqlite3", timeout=30)) as db, db:
            db.execute(sql, values)

    def _row(self, paper_id: str) -> tuple[str, str]:
        with closing(sqlite3.connect(self.root / "library.sqlite3", timeout=30)) as db:
            return db.execute("SELECT sha256,status FROM papers WHERE id=?", (paper_id,)).fetchone()

    def import_pdf(self, source: Path) -> tuple[str, bool]:
        data = Path(source).read_bytes()
        sha256 = hashlib.sha256(data).hexdigest()
        paper_id = sha256[:32]
        files = PaperFiles(self.folder(paper_id))
        if files.original_pdf.is_file():
            return paper_id, False
        document = extract_pdf(Path(source))
        files.folder.mkdir(parents=True)
        atomic_write_bytes(files.original_pdf, data)
        write_document(files.document_json, document)
        self._write("INSERT INTO papers VALUES(?,?,?)", paper_id, sha256, "not_translated")
        for page in document["pages"]:
            self._write("INSERT INTO pages VALUES(?,?,?)", paper_id, page["number"], page["text"])
        return paper_id, True

    def folder(self, paper_id: str) -> Path:
        return self.root / "papers" / paper_id

    def paper(self, paper_id: str) -> dict:
        return {"id": paper_id, "kind": "pdf", "status": self._row(paper_id)[1]}

    def update(self, paper_id: str, *, status: str) -> None:
        self._write("UPDATE papers SET status=? WHERE id=?", str(status), paper_id)

    def document(self, paper_id: str) -> dict:
        paper = CachedPaper(self.root, self._row(paper_id)[0])
        paper.dir, paper.files = self.folder(paper_id), PaperFiles(self.folder(paper_id))
        return paper.document(paper_id)
