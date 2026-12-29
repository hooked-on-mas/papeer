"""Per-PDF working folder for AI jobs (translation, summary) under `ai-work/<sha256>/`.

The engine (PaperService, TranslationRun) was written against the old Library. CachedPaper gives it
the few members it uses, over one folder `ai-work/<sha256 of the original>/`.
No library.sqlite3 is created: the folder only holds work that can be made again.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
import re

import pymupdf as fitz

from papeer.store.resource_files import ResourceFiles
from papeer.infra.errors import Invalid, NotFound
from papeer.infra.fileio import atomic_write_bytes, atomic_write_json
from papeer.infra.paths import PaperFiles
from papeer.infra.shared_json import read_shared_json, remember
from papeer.layout.math_layout import LAYOUT_VERSION
from papeer.pdf.pdf_lock import PDF_LOCK
from papeer.translation.translation_preview import read_preview, translated_page_numbers

_SHA256 = re.compile(r"[0-9a-f]{64}")


def write_document(path: Path, document: dict) -> None:
    """Save an extraction as document.json, kept in memory for the next read (CachedPaper.document).

    Without indentation: only the app reads it, and a long paper's is a third smaller and written
    in less than half the time (198 pages: 4.2 MB in 0.15 s instead of 6.5 MB in 0.4 s).
    """
    atomic_write_json(path, document, indent=None)
    remember(path, document)


class CachedPaper:
    def __init__(self, ai_work_dir: Path, sha256: str):
        if not _SHA256.fullmatch(sha256):
            raise Invalid("原文の指定が不正です。")
        self.root = Path(ai_work_dir)
        self.dir = self.root / sha256
        self.sha256 = sha256
        # The engine writes this id into citations and keys jobs by it; it expects 32 hex digits.
        self.paper_id = sha256[:32]
        self.files = PaperFiles(self.dir)

    @property
    def cached(self) -> bool:
        return self.files.original_pdf.is_file()

    def require(self) -> "CachedPaper":
        if not self.cached:
            raise NotFound("原文がまだ届いていません。もう一度やり直してください。")
        return self

    def store(self, data: bytes) -> int:
        """Keep the original PDF (once) and return its page count."""
        if hashlib.sha256(data).hexdigest() != self.sha256:
            raise Invalid("原文の内容が指定と一致しません。")
        if not self.cached:
            self.dir.mkdir(parents=True, exist_ok=True)
            atomic_write_bytes(self.files.original_pdf, data)
        return self.page_count()

    def link_source(self, files: ResourceFiles) -> int:
        """Place original.pdf as a hard link to the resource file (or copy when links are unavailable)."""
        if not self.cached:
            self.dir.mkdir(parents=True, exist_ok=True)
            files.link_or_copy(self.sha256, self.files.original_pdf)
        return self.page_count()

    def page_count(self) -> int:
        with PDF_LOCK, fitz.open(self.require().files.original_pdf) as pdf:
            return pdf.page_count

    # --- the members of Library that the engine uses ---

    def folder(self, _paper_id: str | None = None) -> Path:
        return self.dir

    def paper(self, _paper_id: str | None = None) -> dict:
        return {"id": self.paper_id, "kind": "pdf", "title": "", "pages": self.page_count(),
                "original_name": "original.pdf"}

    def update(self, *_args: object, **_kwargs: object) -> None:
        """The run records its status on the paper; there is no paper row here."""

    def document(self, _paper_id: str | None = None) -> dict:
        """The extraction (document.json), made on first use. Slow for long papers: call it inside a job."""
        path = self.require().files.document_json
        if path.is_file():
            document = read_shared_json(path)
            if document.get("layout_version") == LAYOUT_VERSION:
                return document
        # Here, not above: the engine is slow to load, and the app starts without needing it.
        from papeer.pdf.pdf_engine import extract_pdf
        document = extract_pdf(self.files.original_pdf)
        document["title"] = document.get("extracted_title") or "document"
        document["layout_version"] = LAYOUT_VERSION
        write_document(path, document)
        return document

    # --- what the host asks for ---

    def status(self) -> dict:
        if not self.cached:
            return {"cached": False, "page_count": None, "translation": None, "summary": None}
        count = self.page_count()
        translation = None
        preview = read_preview(self.dir)
        # While a run is unfinished (stopped or failed), translated.pdf is missing or older than the
        # pages the preview names: running the same pages again continues it.
        if self.files.translated_pdf.is_file() and (preview is None or preview.get("complete")):
            translation = {"translated_pages": translated_page_numbers(self.dir, count),
                           "pdf_sha256": hashlib.sha256(self.files.translated_pdf.read_bytes()).hexdigest()}
        summary = None
        if self.files.article_md.is_file():
            summary = {"article_sha256": hashlib.sha256(self.files.article_md.read_bytes()).hexdigest()}
        return {"cached": True, "page_count": count, "translation": translation, "summary": summary}
