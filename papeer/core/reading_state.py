"""What the reader shows about a paper's translation (the library list: library_list)."""
from __future__ import annotations

from pathlib import Path
import stat
from typing import Any

from papeer.core.paths import PaperFiles
from papeer.core.pdf_outline import original_outline
from papeer.core.storage import Library
from papeer.core.terminology import apply_glossary, glossary_for_folder
from papeer.layout.math_layout import restore_formula_text
from papeer.layout.reading_flow import unit_pages, materialize_flows, join_unit_translations, resolve_unit_joins
from papeer.pdf.pdf_engine import translation_units
from papeer.translation.translation import same_page_source
from papeer.translation.translation_preview import read_preview, translated_page, translated_page_numbers


def cached_translations(folder: Path, document: dict) -> tuple[list[dict], dict[str, str]]:
    """The paper's units (with their glossary) and the saved translations of those still current.

    Cached pages count only while they match the current extraction: after a re-extraction
    the math tokens of renumbered blocks would resolve to other formulas.
    """
    units = translation_units(document)
    apply_glossary(units, glossary_for_folder(folder))
    cache = PaperFiles.read_json(PaperFiles(folder).translation_cache, {})
    done = {}
    for number, entry in cache.get("completed_pages", {}).items():
        page_units = [u for u in units if int(number) in unit_pages(u)]
        if page_units and same_page_source(entry, page_units):
            done.update(entry.get("translations", {}))
    return units, done


def cached_page_texts(folder: Path, document: dict) -> dict[int, list[str]]:
    """The translated blocks of every page in the translation cache, by page number, with inline math as text.

    The translated PDF draws inline math as images, so text copied from it lacks the formulas.
    Blocks continued in the next column or on the next page are divided (materialize_flows) once
    for the whole paper, so a caller reading many pages asks for them once.
    """
    units, done = cached_translations(folder, document)
    started = {u["block"] for u in units if u["id"] in done}
    block_text = {}
    for unit in units:
        if unit["block"] in started:
            block_text.setdefault(unit["block"], []).append(done.get(unit["id"], unit["text"]))
    rendered_document, rendered_text = materialize_flows(
        document, {key: join_unit_translations(parts) for key, parts in block_text.items()})
    pages: dict[int, list[str]] = {}
    for block in rendered_document["blocks"]:
        if block["id"] in rendered_text:
            pages.setdefault(block["page"], []).append(
                restore_formula_text(resolve_unit_joins(rendered_text[block["id"]]), block))
    return pages


def page_translation_text(folder: Path, document: dict, page: int) -> list[str]:
    """Translated blocks of one page with inline math as text (cached_page_texts)."""
    blocks = cached_page_texts(folder, document).get(page)
    if blocks:
        return blocks
    # Otherwise the last completed translation.
    return [text for number, _, text in PaperFiles(folder).translation_sections() if number == page and text]


def reading_state(lib: Library, paper_id: str, last_page: int = 0) -> dict[str, Any]:
    """Everything the reader needs to show the original and the translation page by page."""
    if lib.paper(paper_id)["kind"] in ("notebook", "markdown"):
        from papeer.core.notebook import read
        document = read(lib, paper_id) if lib.paper(paper_id)["kind"] == "notebook" else {"pages": [], "revision": 1}
        count = len(document["pages"])
        return {"page_count": count, "source_page_count": count, "empty_pages": [],
                "translation_required_pages": [], "ocr_pages": [], "ocr_applied": [],
                "completed_pages": [], "preview": None, "in_progress": False, "report": None,
                "translated_pages": {}, "page_versions": {}, "last_page": max(0, min(last_page, count-1)),
                "has_translated": False, "has_article": False, "has_interleaved": False,
                "original_mtime": document["revision"], "outline": []}
    files = PaperFiles(lib.folder(paper_id))
    folder = files.folder
    info = lib.reading_info(paper_id)
    page_count = info["page_count"]
    preview = read_preview(folder)
    report = files.read_json(files.translation_report)
    in_progress = bool(preview and not preview["complete"])
    if report and not in_progress:
        # Papers translated before page alignment may have more translated pages.
        page_count = max(page_count, int(report.get("pages") or 0))
    completed = translated_page_numbers(folder, page_count)

    # Only completed pages belong in the right pane. The assembled PDF also
    # contains originals for failed/unselected pages to preserve page numbering.
    # Asked again whenever a page is ready: each file (translated.pdf for every page once complete)
    # is looked up once, not once per page.
    files_seen: dict[Path, tuple[str, int] | None] = {}
    translated_pages: dict[str, dict[str, Any] | None] = {}
    completed_set = set(completed)
    for index in range(page_count):
        path, page_index = (translated_page(folder, index, preview)
                            if index + 1 in completed_set else (None, 0))
        if path is not None and path not in files_seen:
            try:
                found_file = path.stat()
                files_seen[path] = ((path.relative_to(folder).as_posix(), int(found_file.st_mtime))
                                    if stat.S_ISREG(found_file.st_mode) else None)
            except (OSError, ValueError):
                files_seen[path] = None
        found = files_seen.get(path) if path is not None else None
        if found is None:
            translated_pages[str(index + 1)] = None
        else:
            translated_pages[str(index + 1)] = {"file": found[0], "index": page_index, "mtime": found[1]}

    # The translation key (TranslationKey.identity, or the code revision of older records)
    # and model that produced each page, as the old reader showed.
    page_versions: dict[str, dict[str, str]] = {}
    try:
        cache = files.read_json(files.translation_cache, {})
        for number, entry in (cache.get("completed_pages") or {}).items():
            version = entry.get("version", "")
            sha = version.rsplit("sha256-", 1)[1][:7] if "sha256-" in version else "不明"
            page_versions[number] = {"sha": sha, "model": entry.get("model") or "不明"}
    except (OSError, ValueError, AttributeError):
        pass

    return {
        "page_count": page_count,
        "source_page_count": info["page_count"],
        "empty_pages": info["empty_pages"],
        "translation_required_pages": info["translation_required_pages"],
        "ocr_pages": info["ocr_pages"],
        "ocr_applied": info["ocr_applied"],
        "completed_pages": completed,
        "preview": preview,
        "in_progress": in_progress,
        "report": report,
        "translated_pages": translated_pages,
        "page_versions": page_versions,
        "last_page": last_page,
        "has_translated": files.translated_pdf.is_file(),
        "has_article": files.article_md.is_file(),
        "has_interleaved": files.interleaved_pdf.is_file(),
        "original_mtime": int(files.original_pdf.stat().st_mtime) if files.original_pdf.is_file() else 0,
        "outline": original_outline(files.original_pdf),
    }


def translation_text(lib: Library, paper_id: str, page: int) -> list[str]:
    """The translated blocks of one page as text, formulas included."""
    files = PaperFiles(lib.folder(paper_id))
    if not files.translation_cache.is_file() and not files.translation_md.is_file():
        return []
    return page_translation_text(files.folder, lib.document(paper_id), page)
