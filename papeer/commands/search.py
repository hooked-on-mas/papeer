"""search QUERY: the window's matching (NFKC, lower case, every word) over titles, tags, bibliography, folder
paths, note bodies and annotations; with fulltext, over the PDFs' text too (§4.3, §4.5)."""
from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
import unicodedata
from typing import Any

from papeer.commands import reading
from papeer.commands.catalog import Catalog, bibliography, is_template
from papeer.commands.errors import CommandError
from papeer.commands.pdf_text import PageTexts

DEFAULT_LIMIT = 50
_CONTEXT = 20
_PLACES = ("title", "tag", "bibliography", "folder", "markdown", "annotation", "pdf")


def normalize(text: str) -> str:
    return unicodedata.normalize("NFKC", text).lower()


def snippet(text: str, tokens: list[str]) -> str:
    """One line around the first word found, as the window shows it (librarySnippet.ts)."""
    flat = " ".join(text.split())
    # The position in `flat` each character of the normalized text comes from (NFKC changes lengths).
    starts: list[int] = []
    pieces = []
    for index, character in enumerate(flat):
        piece = normalize(character)
        pieces.append(piece)
        starts.extend([index] * len(piece))
    folded = "".join(pieces)
    phrase = " ".join(tokens)
    at, length = folded.find(phrase), len(phrase)
    if at < 0:
        found = [(folded.find(token), len(token)) for token in tokens if token in folded]
        at, length = min(found) if found else (0, 0)
    first = starts[at] if at < len(starts) else 0
    last = starts[at + length] if at + length < len(starts) else len(flat)
    begin, end = max(0, first - _CONTEXT), min(len(flat), last + _CONTEXT)
    return ("…" if begin else "") + flat[begin:end].strip() + ("…" if end < len(flat) else "")


def _segments(catalog: Catalog, item: dict, content: dict | None,
              texts: PageTexts | None) -> Iterator[tuple[str, int | None, str]]:
    """(where, page number, text) of everything of the item that can match."""
    yield "title", None, item["title"]
    for tag in item["tags"]:
        yield "tag", None, tag
    references = " / ".join(value for value in bibliography(item).values() if value)
    if references:
        yield "bibliography", None, references
    path = catalog.folder_path(item["folderId"])
    if path:
        yield "folder", None, path
    if content is None:
        return
    if item["kind"] == "markdown":
        yield "markdown", None, content["content"]
        return
    for row in reading.annotation_rows(content):
        body = "\n".join(part for part in (row["quote"], row["text"]) if part)
        if body:
            yield "annotation", row["page"], body
    if texts is None:
        return
    translated = reading.translated_pages(content)
    missing = False
    for number, original in enumerate(content["pages"], 1):
        for page in (original, translated.get(original["id"])):
            if page is None:
                continue
            body = texts.of(page)
            if body is None:
                missing = True
            elif body:
                yield "pdf", number, body
    if missing:
        catalog.warnings.append(f"「{item['title']}」の PDF がこのPCにないため、本文は検索していません。")


def search(catalog: Catalog, query: str, *, cache_dir: Path, fulltext: bool = False, kind: str | None = None,
           limit: int = DEFAULT_LIMIT) -> list[dict[str, Any]]:
    """[{id, kind, title, where, page, snippet}]: the items holding every word, one row per place and page.

    The places holding all the words are listed; when the words are spread out, the first place of each kind.
    """
    tokens = normalize(query).split()
    if not tokens:
        raise CommandError("usage", "検索する語を指定してください。")
    if kind is not None and kind not in reading.ITEM_KINDS:
        raise CommandError("usage", f"種類は {' / '.join(reading.ITEM_KINDS)} のどれかです。")
    if limit < 1:
        raise CommandError("usage", "--limit は 1 以上で指定してください。")
    items = catalog.ordered(item for item in catalog.items.values()
                            if not is_template(item) and (kind is None or item["kind"] == kind))
    contents = catalog.contents(items)
    texts = PageTexts(catalog.repository, cache_dir) if fulltext else None
    results: list[dict[str, Any]] = []
    for item in items:
        segments = [(where, page, text, normalize(text))
                    for where, page, text in _segments(catalog, item, contents.get(item["id"]), texts)]
        if not all(any(token in folded for *_, folded in segments) for token in tokens):
            continue
        hits = [value for value in segments if all(token in value[3] for token in tokens)]
        if not hits:
            first: dict[str, tuple] = {}
            for value in segments:
                if any(token in value[3] for token in tokens):
                    first.setdefault(value[0], value)
            hits = list(first.values())
        seen: set[tuple[str, int | None]] = set()
        for where, page, text, _ in sorted(hits, key=lambda value: (_PLACES.index(value[0]), value[1] or 0)):
            if (where, page) in seen:
                continue
            seen.add((where, page))
            if len(results) == limit:
                catalog.warnings.append(f"結果が多いため、先頭の {limit} 件だけを返します（--limit で増やせます）。")
                return results
            results.append({"id": item["id"], "kind": item["kind"], "title": item["title"], "where": where,
                            "page": page, "snippet": snippet(text, tokens)})
    return results
