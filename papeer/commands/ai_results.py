"""The AI results of translate and summarize, for the CLI (docs/restructure-cli.md §4.3, §4.6).

The window keeps its own registration (adapters/desktop/ai/aiDocument.ts, translationMapping.ts,
summaryMarkdown.ts and TranslationPdfImportSession.submit); this gives the same result, checked by
tests/fixtures/library-commands.json. The order is prepare_source, the AI job when it says "generate",
then register_translation or save_summary. Every step does nothing when the library already has the result.
"""
from __future__ import annotations

from collections.abc import Callable, Sequence
import hashlib
from pathlib import Path
import re
from typing import Any

from papeer.ai.ai_work import CachedPaper
from papeer.ai.summary.scope import page_ranges
from papeer.commands.catalog import Catalog
from papeer.commands.changes import new_id, only_head, reader, refusals
from papeer.commands.errors import CommandError
from papeer.commands.library_ops import delete
from papeer.commands.markdown import citation_link, store_image
from papeer.commands.publications import publish_note
from papeer.commands.reading import selected_pages, translated_pages
from papeer.infra.paths import PaperFiles

KINDS = ("translate", "summary")
_IMAGE = re.compile(r"(!\[[^\]]*\]\()(?:\./)?media/([^)\s?#]+)\)")
_CITATION = re.compile(r"\[([^\]]*)\]\(papeer://([0-9a-f]{32})/([0-9]+)\)")
_LEFTOVER = re.compile(r"\[([^\]]*)\]\(papeer://[0-9a-f]{32}/[^)]*\)")


# --- rules (pure) ---

def source_page(pages: Sequence[dict], resource_id: str, pdf_page: int) -> dict | None:
    return next((page for page in pages if page["background"]["kind"] == "pdf"
                 and page["background"]["resourceId"] == resource_id and page["background"]["pdfPage"] == pdf_page), None)


def translation_mapping(pages: Sequence[dict], resource_id: str, translated: Sequence[int], count: int) -> list[str | None]:
    """For each page of the translated PDF (the original's page count): the original page it belongs to."""
    found = (source_page(pages, resource_id, number) if number in translated else None for number in range(1, count + 1))
    return [page["id"] if page else None for page in found]


def lost_translation_pages(document: dict, mapping: Sequence[str | None]) -> int:
    """Original pages that have a translation now and would have none with this mapping."""
    pages = {page["id"] for page in document["pages"]}
    bindings = (document.get("translation") or {}).get("bindings", [])
    return len({binding["original"]["pageId"] for binding in bindings
                if binding["original"]["pageId"] not in mapping and binding["original"]["pageId"] in pages})


def translation_annotations(document: dict) -> int:
    """Annotations on the current translated pages; a new translation starts without them."""
    return sum(len(page["annotations"]) for page in (document.get("translation") or {}).get("pages", []))


def translation_change(document: dict, mapping: Sequence[str | None], resource_id: str, sha256: str,
                       sizes: Sequence[dict], version: str) -> dict:
    """The change of TranslationPdfImportSession.submit: every page of the translated PDF, bound to `mapping`."""
    pages = [{"id": new_id(), "backgroundRevision": new_id(), "lifecycleVersion": version, "annotationVersion": version,
              "widthPt": size["widthPt"], "heightPt": size["heightPt"],
              "background": {"kind": "pdf", "resourceId": resource_id, "sourceRevision": sha256, "pdfPage": number},
              "annotations": []} for number, size in enumerate(sizes, 1)]
    originals = {page["id"]: page for page in document["pages"]}
    bindings = [{"original": {"pageId": original, "backgroundRevision": originals[original]["backgroundRevision"]},
                 "candidates": [{"pageId": page["id"], "backgroundRevision": page["backgroundRevision"]}]}
                for page, original in zip(pages, mapping) if original is not None]
    translation = document.get("translation")
    return {"type": "translation", "expectedRevision": translation["revision"] if translation else None,
            "translation": {"pages": pages, "bindings": bindings}}


def summary_image_names(article: str) -> list[str]:
    return list(dict.fromkeys(match[2] for match in _IMAGE.finditer(article)))


def rewrite_summary(article: str, *, paper_key: str, images: dict[str, dict], citation: Callable[[int], dict | None]) -> str:
    """The job's article as a note: figures become image resources, page citations become citation links."""

    def image(match: re.Match) -> str:
        found = images.get(match[2])
        return f"{match[1]}papeer://resource/{found['resourceId']}?sha256={found['sha256']})" if found else match[0]

    def cite(match: re.Match) -> str:
        target = citation(int(match[3])) if match[2] == paper_key else None
        return citation_link(target, match[1]) if target else match[1]

    return _LEFTOVER.sub(lambda match: match[1], _CITATION.sub(cite, _IMAGE.sub(image, article)))


# --- the document ---

def _pdf(repository, document_id: str) -> tuple[Catalog, dict]:
    catalog = Catalog.load(repository)
    item = catalog.item(document_id, prefix=False)
    if item["kind"] != "pdf":
        raise CommandError("usage", f"「{item['title']}」は PDF ではありません。")
    return catalog, item


def _source(item: dict, document: dict) -> tuple[str, str]:
    """(resource id, sha256) of the original: the first PDF behind a page (sourceResourceId)."""
    for page in document["pages"]:
        if page["background"]["kind"] == "pdf":
            return page["background"]["resourceId"], page["background"]["sourceRevision"]
    raise CommandError("usage", f"「{item['title']}」には原文の PDF がありません。")


def _document(repository, item: dict) -> dict:
    return only_head(reader(repository), item["id"], f"「{item['title']}」")[1]


def _registered_sha(document: dict) -> str | None:
    pages = (document.get("translation") or {}).get("pages", [])
    return pages[0]["background"]["sourceRevision"] if pages else None


# --- commands ---

def prepare_source(repository, ai_work_dir: Path, document_id: str, *, kind: str, pages: str | None = None,
                   replace: bool = False) -> dict[str, Any]:
    """What translate or summarize has to do, with the original put where the AI job reads it.

    {id, sha256, action: "none" | "register" | "generate", pages, translatedPages, noteId}. "none": the library
    has it; "register": the job's result only needs registering; "generate": start the job first. `pages` given
    counts the document's pages; the returned `pages` counts the PDF's, as the job takes them (None: all).
    `replace` asks for a summary anew, whatever the library or the AI work holds; for a translation the AI
    work's result is still registered when the library does not have it.
    """
    if kind not in KINDS:
        raise CommandError("usage", f"種類は {' / '.join(KINDS)} のどれかです。")
    catalog, item = _pdf(repository, document_id)
    document = catalog.content(item)
    resource_id, sha256 = _source(item, document)
    wanted = selected_pages(document, pages)
    originals = [page for number, page in enumerate(document["pages"], 1) if number in wanted
                 and page["background"]["kind"] == "pdf" and page["background"]["resourceId"] == resource_id]
    if not originals:
        raise CommandError("usage", "指定したページに原文の PDF のページがありません。")
    translated = translated_pages(document)
    result = {"id": item["id"], "sha256": sha256, "action": "none", "pages": None,
              "translatedPages": len(translated), "noteId": catalog.summary_id(item["id"])}
    done = not replace and (result["noteId"] is not None if kind == "summary"
                            else all(page["id"] in translated for page in originals))
    if done:
        return result

    document = _document(repository, item)  # A result cannot be saved over several versions.
    paper = CachedPaper(ai_work_dir, sha256)
    if not paper.cached:
        located = repository.resource_path(resource_id)
        if located is None:
            raise CommandError("not-found", f"「{item['title']}」の PDF がこのPCにありません。",
                               hint="アプリでそのライブラリを開いて同期してください。")
        paper.link_source(located[1])
    status = paper.status()
    numbers = {page["background"]["pdfPage"] for page in originals}
    if pages is not None or (kind == "translate" and len(numbers) < paper.page_count()):
        result["pages"] = page_ranges(numbers)
    if kind == "summary":
        result["action"] = "register" if status["summary"] and not replace else "generate"
        return result
    made = status["translation"]
    covered = set(made["translated_pages"]) if made else set()
    if made and covered and made["pdf_sha256"] != _registered_sha(document):
        # Pages a run asked for and could not make are not asked for again here: translate after registering does.
        covered |= set(PaperFiles(paper.dir).read_json(paper.files.translation_report, {}).get("requested_pages", []))
        result["action"] = "register" if numbers <= covered else "generate"
    else:
        result["action"] = "generate"
    return result


def register_translation(repository, ai_work_dir: Path, document_id: str, *, replace: bool = False) -> dict[str, Any]:
    """Put the job's translated PDF into the document: {id, translatedPages, registered}."""
    _, item = _pdf(repository, document_id)
    document = _document(repository, item)
    resource_id, source_sha = _source(item, document)
    paper = CachedPaper(ai_work_dir, source_sha)
    status = paper.status()
    made = status["translation"]
    if not made or not made["translated_pages"]:
        raise CommandError("not-found", f"「{item['title']}」の翻訳結果がありません。", hint="translate を実行してください。")
    data = paper.files.translated_pdf.read_bytes()
    sha256 = hashlib.sha256(data).hexdigest()

    def mapping_for(current_document: dict) -> list[str | None]:
        mapping = translation_mapping(current_document["pages"], resource_id, made["translated_pages"], status["page_count"])
        lost = lost_translation_pages(current_document, mapping)
        notes = translation_annotations(current_document)
        if (lost or notes) and not replace:
            raise CommandError("translation-would-lose", "今の訳文を置き換えると、訳文か書き込みが失われます。",
                               hint="置き換えてよければ --replace を付けてください（直後なら、アプリでその PDF を開いて「元に戻す」で戻せます）。",
                               details={"lostPages": lost, "annotations": notes})
        return mapping

    result = {"id": item["id"], "translatedPages": len(translated_pages(document)), "registered": False}
    if _registered_sha(document) == sha256:
        return result
    mapping_for(document)  # Before storing the PDF.
    translated_id = new_id()
    with refusals():
        resource = repository.store_resource(translated_id, sha256, "application/pdf", data)

    def build(current):
        version, latest = only_head(current, item["id"], f"「{item['title']}」")
        if _registered_sha(latest) == sha256:
            return None
        mapping = mapping_for(latest)
        batch_id = new_id()
        change = translation_change(latest, mapping, translated_id, sha256, resource["pdfPages"], batch_id)
        result.update(translatedPages=sum(value is not None for value in mapping), registered=True)
        return {"kind": "document", "id": batch_id, "libraryId": repository.scope["libraryId"], "targetId": item["id"],
                "parents": [version], "changes": [change]}

    with refusals():
        repository.commit_built(item["id"], build)
    return result


def save_summary(repository, ai_work_dir: Path, document_id: str, *, replace: bool = False) -> dict[str, Any]:
    """Keep the job's article as the PDF's summary: {id, noteId, status: "created" | "exists"}.

    `replace`: also when the PDF has a summary of another article. As when the window makes another, the
    earlier one is then deleted, and the result has the `deletionId` that restores it (None: it could not be
    deleted; the new one is the summary all the same).
    """
    catalog, item = _pdf(repository, document_id)
    existing = catalog.summary_id(item["id"])
    if existing and not replace:
        return {"id": item["id"], "noteId": existing, "status": "exists"}
    document = _document(repository, item)
    resource_id, sha256 = _source(item, document)
    paper = CachedPaper(ai_work_dir, sha256)
    if not paper.files.article_md.is_file():
        raise CommandError("not-found", f"「{item['title']}」の要約の結果がありません。", hint="summarize を実行してください。")
    data = paper.files.article_md.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if existing and catalog.items[existing]["metadata"].get("papeer.summaryArticle") == digest:
        return {"id": item["id"], "noteId": existing, "status": "exists"}  # Saved already.
    article = data.decode("utf-8")
    images = {}
    for name in summary_image_names(article):
        path = paper.files.media / name
        if Path(name).name != name or not path.is_file():
            raise CommandError("not-found", f"要約の図がありません: {name}", hint="summarize をやり直してください。")
        images[name] = store_image(repository, path.read_bytes(), "image/png")

    def citation(number: int) -> dict | None:
        page = source_page(document["pages"], resource_id, number)
        return page and {"libraryId": repository.scope["libraryId"], "documentId": item["id"], "pageId": page["id"],
                         "backgroundRevision": page["backgroundRevision"], "surface": "original"}

    content = rewrite_summary(article, paper_key=paper.paper_id, images=images, citation=citation)
    created = publish_note(repository, title="要約", content=content, owner_id=item["id"],
                           metadata={"papeer.summary": "v1", "papeer.summaryArticle": digest},
                           skip=lambda latest: latest.summary_id(item["id"]) != existing)
    if created is None:  # Saved meanwhile (the window, or another command).
        return {"id": item["id"], "noteId": Catalog.load(repository).summary_id(item["id"]), "status": "exists"}
    result = {"id": item["id"], "noteId": created["id"], "status": "created"}
    if earlier := catalog.summary_ids(item["id"]):
        try:
            result["deletionId"] = delete(repository, earlier)["deletionId"]
        except CommandError:
            result["deletionId"] = None
    return result
