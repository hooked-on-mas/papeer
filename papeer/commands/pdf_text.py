"""The text of PDF pages for `text` and `search --fulltext`, extracted once per PDF (cache\\text\\<sha256>.json)."""
from __future__ import annotations

import json
from pathlib import Path

import pymupdf

from papeer.infra.fileio import atomic_write_json
from papeer.pdf.pdf_engine import PDF_LOCK

# Raise it when the extraction changes, so that older cache files are made again.
CACHE_VERSION = 1


class PageTexts:
    """The text of document pages, for one command."""

    def __init__(self, repository, cache_dir: Path):
        self._repository, self._cache_dir = repository, Path(cache_dir)
        self._pdfs: dict[str, list[str] | None] = {}

    def of(self, page: dict) -> str | None:
        """The page's text: "" for a paper page, None when its PDF is not on this PC."""
        background = page["background"]
        if background["kind"] != "pdf":
            return ""
        sha256 = background["sourceRevision"]
        if sha256 not in self._pdfs:
            self._pdfs[sha256] = self._load(background["resourceId"], sha256)
        texts = self._pdfs[sha256]
        if texts is None:
            return None
        return texts[background["pdfPage"] - 1] if background["pdfPage"] <= len(texts) else ""

    def _load(self, resource_id: str, sha256: str) -> list[str] | None:
        path = self._cache_dir / f"{sha256}.json"
        try:
            saved = json.loads(path.read_text("utf-8"))
            if saved["version"] == CACHE_VERSION:
                return saved["pages"]
        except (OSError, ValueError, KeyError, TypeError):
            pass
        resource = self._repository.read_resource(resource_id)
        if resource is None or resource["metadata"]["sha256"] != sha256:
            return None
        with PDF_LOCK, pymupdf.open(stream=resource["bytes"], filetype="pdf") as document:
            texts = [str(page.get_text("text", sort=True)) for page in document]
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_json(path, {"version": CACHE_VERSION, "pages": texts}, indent=None)
        except OSError:
            pass  # Only a cache: the next command extracts again.
        return texts
