"""ls, folders, show, text, annotations, note show, summary and the library counts of status (§4.3, §4.5).

Page numbers are the page's position among the document's (original) pages, as the window shows them,
and a translated page goes by the number of the original it belongs to. For an imported PDF that is its
pdfPage; after pages were added, removed or moved the two differ.
"""
from __future__ import annotations

import base64
from collections import Counter
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

from papeer.commands.catalog import Catalog, bibliography, is_summary, is_template
from papeer.commands.errors import CommandError
from papeer.commands.pdf_text import PageTexts
from papeer.layout.page_selection import parse_page_selection

ITEM_KINDS = ("pdf", "markdown", "notebook", "attachment")
# "text" is a text box; "pen" to "ellipse" are the other ink shapes.
ANNOTATION_KINDS = ("sticky", "highlight", "text", "pen", "line", "arrow", "rect", "ellipse")
_DOCUMENTS = ("pdf", "notebook")


def translated_pages(document: dict) -> dict[str, dict]:
    """{original page id: its translated page}, by the reader's rule (readerSurfaceModel.readerTranslationPages):
    the binding is current and names exactly one translated page that no other original uses."""
    translation = document.get("translation")
    if not translation:
        return {}
    bindings = {binding["original"]["pageId"]: binding for binding in translation["bindings"]}
    pool = {page["id"]: page for page in translation["pages"]}
    found: dict[str, dict] = {}
    for original in document["pages"]:
        binding = bindings.get(original["id"])
        if (not binding or binding["original"]["backgroundRevision"] != original["backgroundRevision"]
                or len(binding["candidates"]) != 1):
            continue
        candidate = binding["candidates"][0]
        page = pool.get(candidate["pageId"])
        if page and page["backgroundRevision"] == candidate["backgroundRevision"]:
            found[original["id"]] = page
    uses = Counter(page["id"] for page in found.values())
    return {original: page for original, page in found.items() if uses[page["id"]] == 1}


def translated_numbers(document: dict) -> list[int]:
    translated = translated_pages(document)
    return [number for number, page in enumerate(document["pages"], 1) if page["id"] in translated]


def selected_pages(document: dict, pages: str | None) -> set[int]:
    count = len(document["pages"])
    if pages is None:
        return set(range(1, count + 1))
    try:
        return parse_page_selection(pages, count)
    except ValueError as exc:
        raise CommandError("usage", str(exc)) from None


def _document(catalog: Catalog, item_id: str) -> tuple[dict, dict]:
    item = catalog.item(item_id)
    if item["kind"] not in _DOCUMENTS:
        hint = "ノートは note show を使ってください。" if item["kind"] == "markdown" else None
        raise CommandError("usage", f"「{item['title']}」は PDF でも手書きノートでもありません。", hint=hint)
    return item, catalog.content(item)


# --- folders and lists ---

def folders(catalog: Catalog) -> list[dict[str, Any]]:
    """[{id, path, parentId, items}] in the tree's order; `items` counts the items directly inside."""
    counts = Counter(item["folderId"] for item in catalog.items.values()
                     if item["ownerId"] is None and not is_template(item))
    return [{"id": key, "path": catalog.folder_path(key), "parentId": catalog.folders[key]["parentId"],
             "items": counts[key]} for key in sorted(catalog.folders, key=catalog.folder_order)]


def _row(catalog: Catalog, item: dict, document: dict | None) -> dict[str, Any]:
    return {"id": item["id"], "kind": item["kind"], "title": item["title"],
            "folder": catalog.folder_ref(item["folderId"]), "ownerId": item["ownerId"],
            "tags": list(item["tags"]), "read": item["read"], "bibliography": bibliography(item),
            "pageCount": len(document["pages"]) if document else None,
            "translatedPages": len(translated_pages(document)) if document else None,
            "summaryId": catalog.summary_id(item["id"]) if item["kind"] == "pdf" else None}


def list_items(catalog: Catalog, *, folder: str | None = None, kind: str | None = None, all_folders: bool = False,
               owner: str | None = None, tags: Sequence[str] = (), untagged: bool = False) -> list[dict[str, Any]]:
    """ls: the items of one folder (the root by default; with all_folders those below too), or what `owner` owns.

    `tags` (all of them) and `untagged` look below the folder too, as the window's tag filter does; a tag is also
    found on what a paper owns, which is where its paper is.
    """
    if kind is not None and kind not in ITEM_KINDS:
        raise CommandError("usage", f"種類は {' / '.join(ITEM_KINDS)} のどれかです。")
    if tags and untagged:
        raise CommandError("usage", "--tag と --untagged は一緒に指定できません。")
    if owner is not None:
        if folder is not None or all_folders:
            raise CommandError("usage", "--owner はフォルダーの指定と一緒に使えません。")
        selected = catalog.children(catalog.item(owner)["id"])
    else:
        top = catalog.folder(folder) if folder is not None else None
        inside = catalog.subfolders(top) if all_folders or tags or untagged else {top}
        selected = [item for item in catalog.ordered(catalog.items.values())
                    if (item["folderId"] in inside if item["ownerId"] is None
                        else tags and catalog.items[item["ownerId"]]["folderId"] in inside)]
    selected = [item for item in selected if not is_template(item) and (kind is None or item["kind"] == kind)
                and all(tag in item["tags"] for tag in tags) and not (untagged and item["tags"])]
    documents = catalog.contents(item for item in selected if item["kind"] in _DOCUMENTS)
    return [_row(catalog, item, documents.get(item["id"])) for item in selected]


def overview(catalog: Catalog, storage: str) -> dict[str, int]:
    """status: {items, pendingUploads, conflicts} of one library; a conflict is a list or content with two versions."""
    ids = [item["id"] for item in catalog.items.values() if item["kind"] != "attachment"]
    contents = catalog.repository.read_current(ids)
    return {"items": sum(not is_template(item) for item in catalog.items.values()),
            "pendingUploads": len(catalog.repository.pending_records()) if storage == "google-drive" else 0,
            "conflicts": (len(catalog.heads) > 1) + sum(len(heads) > 1 for heads, _ in contents.values())}


# --- one item ---

def _annotations(document: dict) -> Iterator[tuple[str, int | None, dict]]:
    """(side, page number, annotation) of the document's pages, originals first."""
    for number, page in enumerate(document["pages"], 1):
        for annotation in page["annotations"]:
            yield "original", number, annotation
    translation = document.get("translation")
    if not translation:
        return
    translated = translated_pages(document)
    numbers = {translated[original["id"]]["id"]: number
               for number, original in enumerate(document["pages"], 1) if original["id"] in translated}
    for page in translation["pages"]:
        for annotation in page["annotations"]:
            yield "translation", numbers.get(page["id"]), annotation


def annotation_row(side: str, number: int | None, annotation: dict) -> dict[str, Any]:
    """{id, kind, side, page, text, quote, color}; pen strokes and shapes give their kind and page only."""
    row = {"id": annotation["id"], "kind": annotation["kind"], "side": side, "page": number,
           "text": None, "quote": None, "color": None}
    if annotation["kind"] in ("sticky", "highlight"):
        row.update(text=annotation["text"], quote=annotation.get("quote"), color=annotation["color"])
        return row
    geometry = annotation["geometry"]
    if geometry["kind"] == "text":
        row.update(kind="text", text=geometry["text"], color=annotation["style"]["color"])
    else:
        row["kind"] = "pen" if geometry["kind"] == "path" else geometry["kind"]
    return row


def annotation_rows(document: dict) -> list[dict[str, Any]]:
    return [annotation_row(*value) for value in _annotations(document)]


def _annotation_counts(document: dict) -> dict[str, int]:
    return dict(Counter(row["kind"] for row in annotation_rows(document)))


def list_annotations(catalog: Catalog, item_id: str, *, pages: str | None = None,
                     kind: str | None = None) -> list[dict[str, Any]]:
    if kind is not None and kind not in ANNOTATION_KINDS:
        raise CommandError("usage", f"種類は {' / '.join(ANNOTATION_KINDS)} のどれかです。")
    _, document = _document(catalog, item_id)
    wanted = None if pages is None else selected_pages(document, pages)
    rows = [row for row in annotation_rows(document) if (wanted is None or row["page"] in wanted) and (kind is None or row["kind"] == kind)]
    rows.sort(key=lambda row: (row["side"] != "original", row["page"] is None, row["page"] or 0))
    return rows


def show(catalog: Catalog, item_id: str) -> dict[str, Any]:
    """The item's ls row with children, links, annotation counts and translated page numbers."""
    item = catalog.item(item_id)
    document = catalog.contents([item]).get(item["id"]) if item["kind"] in _DOCUMENTS else None
    linked = [link["noteId"] if link["pdfId"] == item["id"] else link["pdfId"] for link in catalog.links
              if item["id"] in (link["pdfId"], link["noteId"])]
    return {**_row(catalog, item, document),
            "children": [{"id": child["id"], "kind": child["kind"], "title": child["title"], "summary": is_summary(child)}
                         for child in catalog.children(item["id"])],
            "links": [{key: catalog.items[other][key] for key in ("id", "kind", "title")} for other in linked],
            "annotationCounts": _annotation_counts(document) if document else {},
            "translatedPageNumbers": translated_numbers(document) if document else []}


def text(catalog: Catalog, item_id: str, *, cache_dir: Path, pages: str | None = None,
         side: str = "original") -> dict[str, Any]:
    """{pages: [{page, text}]}; on the translation side a page without a translation has text None."""
    if side not in ("original", "translation"):
        raise CommandError("usage", "--side は original か translation です。")
    item, document = _document(catalog, item_id)
    translated = translated_pages(document) if side == "translation" else {}
    texts = PageTexts(catalog.repository, cache_dir)
    result = []
    for number in sorted(selected_pages(document, pages)):
        page = document["pages"][number - 1]
        if side == "translation":
            page = translated.get(page["id"])
        body = None
        if page is not None:
            body = texts.of(page)
            if body is None:
                raise CommandError("not-found", f"「{item['title']}」の PDF がこのPCにありません。",
                                   hint="アプリでそのライブラリを開いて同期してください。")
        result.append({"page": number, "text": body})
    return {"pages": result}


def note_show(catalog: Catalog, item_id: str, *, image_data: bool = False) -> dict[str, Any]:
    """{id, title, version, content, images}; `version` is what note edit expects. A handwritten notebook has
    no content: its page count and annotation counts instead. image_data adds each image's bytes (base64)."""
    item = catalog.item(item_id)
    if item["kind"] not in ("markdown", "notebook"):
        raise CommandError("usage", f"「{item['title']}」はノートではありません。")
    state = catalog.content(item)
    result = {"id": item["id"], "title": item["title"], "version": state["version"], "content": None, "images": []}
    if item["kind"] == "notebook":
        return {**result, "pageCount": len(state["pages"]), "annotationCounts": _annotation_counts(state)}
    result["content"] = state["content"]
    for reference in state["imageResources"]:
        resource_id, sha256 = reference["resourceId"], reference["sha256"]
        stored = catalog.repository.read_resource(resource_id) if image_data else None
        metadata = stored["metadata"] if stored else catalog.repository.resource_metadata(resource_id)
        image = {"resourceId": resource_id, "sha256": sha256,
                 "uri": f"papeer://resource/{resource_id}?sha256={sha256}",
                 "mediaType": metadata["mediaType"] if metadata else None}
        if stored:
            image["dataBase64"] = base64.b64encode(stored["bytes"]).decode("ascii")
        if metadata is None:
            catalog.warnings.append(f"画像 {resource_id} がこのPCにありません。")
        result["images"].append(image)
    return result


def summary(catalog: Catalog, item_id: str, *, image_data: bool = False) -> dict[str, Any]:
    """note show of the PDF's summary note."""
    item = catalog.item(item_id)
    if item["kind"] != "pdf":
        raise CommandError("usage", f"「{item['title']}」は PDF ではありません。")
    note = catalog.summary_id(item["id"])
    if note is None:
        raise CommandError("not-found", f"「{item['title']}」の要約はまだありません。", hint="summarize で作成できます。")
    return note_show(catalog, note, image_data=image_data)
