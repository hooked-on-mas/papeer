"""add (PDF import) and note create (docs/restructure-cli.md §4.3), by importPdf and create of
frontend/src/features/library/LibrarySession.ts.
"""
from __future__ import annotations

from collections.abc import Callable
import hashlib
from pathlib import Path
from typing import Any

import pymupdf

from papeer.commands import title as pdf_title
from papeer.commands.catalog import Catalog, is_template
from papeer.commands.changes import checked_title, library_batch, library_state, new_id, only_head, reader, refusals
from papeer.commands.errors import CommandError
from papeer.commands.library_ops import append_position, ensure_folder, owned_append_position
from papeer.commands.markdown import clean_text, image_references, with_images
from papeer.pdf.pdf_engine import PDF_LOCK
from papeer.store.contracts import EDIT_LIMITS


def _read(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        raise CommandError("not-found", f"ファイルがありません: {path}") from None
    except OSError as error:
        raise CommandError("usage", f"ファイルを読めません: {path}（{error.strerror}）") from None


def _inspect(path: Path, data: bytes) -> str | None:
    """The title guessed from a PDF that can be added."""
    try:
        with PDF_LOCK, pymupdf.open(stream=data, filetype="pdf") as document:
            if document.needs_pass:
                raise CommandError("usage", f"パスワードの付いた PDF は追加できません: {path}")
            if not document.page_count:
                raise CommandError("usage", f"ページのない PDF です: {path}")
            return pdf_title.guess(document, path.name)
    except pymupdf.FileDataError:
        raise CommandError("usage", f"PDF を読み込めません: {path}") from None


def add_pdfs(repository, paths: list[str], *, folder: str | None = None, title: str | None = None) -> list[dict[str, Any]]:
    """[{path, id, title, status: "added" | "exists"}]; a PDF with the same content is not added twice.

    Every file is checked before any is added. `folder` (path or id) is made when missing.
    """
    if not paths:
        raise CommandError("usage", "追加する PDF を指定してください。")
    if title is not None and len(paths) != 1:
        raise CommandError("usage", "題名を指定できるのは、追加する PDF が1件のときだけです。")
    given = None if title is None else checked_title(title)
    files = []
    for value in paths:
        path = Path(value)
        if not path.is_absolute():
            raise CommandError("usage", f"ファイルは絶対パスで指定してください: {value}")
        files.append((value, path, _inspect(path, _read(path))))

    # A list with two versions is refused before any PDF is stored.
    only_head(reader(repository), repository.scope["libraryId"], "資料一覧")
    catalog = Catalog.load(repository)
    pdfs = [item for item in catalog.items.values() if item["kind"] == "pdf"]
    hashes = repository.resource_hashes([item["resourceId"] for item in pdfs])
    known = {hashes[item["resourceId"]]: item for item in pdfs if item["resourceId"] in hashes}

    results, folder_id = [], None
    for value, path, guessed in files:
        data = _read(path)
        sha256 = hashlib.sha256(data).hexdigest()
        existing = known.get(sha256)
        if existing is not None:
            results.append({"path": value, "id": existing["id"], "title": existing["title"], "status": "exists"})
            continue
        if folder is not None and folder_id is None:
            folder_id = ensure_folder(repository, folder)
        name = given or guessed or path.name.strip()[:EDIT_LIMITS["title"]]
        item = _import(repository, data, sha256, name, folder_id)
        known[sha256] = item
        results.append({"path": value, "id": item["id"], "title": item["title"], "status": "added"})
    return results


def _import(repository, data: bytes, sha256: str, title: str, folder_id: str | None) -> dict:
    resource_id, item_id = new_id(), new_id()
    with refusals():
        resource = repository.store_resource(resource_id, sha256, "application/pdf", data)
    pages = [{"id": new_id(), "backgroundRevision": new_id(), "lifecycleVersion": new_id(),
              "annotationVersion": new_id(), "widthPt": size["widthPt"], "heightPt": size["heightPt"],
              "background": {"kind": "pdf", "resourceId": resource_id, "sourceRevision": sha256, "pdfPage": number},
              "annotations": []} for number, size in enumerate(resource["pdfPages"], 1)]
    content = {"kind": "document", "id": item_id, "version": new_id(), "pages": pages, "deletedPages": []}
    item = {"id": item_id, "kind": "pdf", "title": title, "ownerId": None, "folderId": folder_id,
            "resourceId": resource_id, "position": 0, "tags": [], "read": False, "metadata": {}}
    _publish(repository, item, content)
    return item


def _publish(repository, item: dict, content: dict, *, skip: Callable[[Catalog], bool] | None = None) -> bool:
    """Add a new item with its content at the end of its folder or owner; False when skip() said not to."""

    def build(current):
        version, state, catalog = library_state(repository, current)
        if skip is not None and skip(catalog):
            return None
        if item["ownerId"] is not None:
            if item["ownerId"] not in catalog.items:
                raise CommandError("not-found", "親の資料が削除されています。")
            item["position"] = owned_append_position(state, item["ownerId"])
        else:
            if item["folderId"] is not None and item["folderId"] not in catalog.folders:
                raise CommandError("not-found", "追加先のフォルダーが削除されています。")
            item["position"] = append_position(state, item["folderId"])
        batch = library_batch(repository.scope["libraryId"], version, [{"type": "put-item", "item": item}])
        return {"libraryBatch": batch, "content": content}

    with refusals():
        return repository.publish_built(build) is not None


def publish_note(repository, *, title: str, content: str, owner_id: str | None = None, folder_id: str | None = None,
                 metadata: dict[str, str] | None = None,
                 skip: Callable[[Catalog], bool] | None = None) -> dict[str, str] | None:
    """A new Markdown note whose images are already resources: {id, version}, or None when skipped."""
    note_id, version = new_id(), new_id()
    item = {"id": note_id, "kind": "markdown", "title": title, "ownerId": owner_id, "folderId": folder_id,
            "position": 0, "tags": [], "read": False, "metadata": metadata or {}}
    root = {"kind": "markdown", "id": note_id, "version": version, "content": content, "appendIds": [],
            "imageResources": image_references(content)}
    return {"id": note_id, "version": version} if _publish(repository, item, root, skip=skip) else None


def create_note(repository, *, title: str, content: str, owner: str | None = None, folder: str | None = None,
                base_dir: Path | None = None) -> dict[str, str]:
    """note create: {id, version}. An owned note belongs to `owner`; otherwise it is in `folder` (root)."""
    title = checked_title(title)
    if owner is not None and folder is not None:
        raise CommandError("usage", "--owner と --folder は一緒に指定できません。")
    catalog = Catalog.load(repository)
    owner_id = folder_id = None
    if owner is not None:
        item = catalog.item(owner, prefix=False)
        if item["ownerId"] is not None or is_template(item):
            raise CommandError("usage", f"「{item['title']}」には付属ノートを付けられません。")
        owner_id = item["id"]
    elif folder is not None:
        folder_id = catalog.folder(folder, prefix=False)
    content = with_images(repository, clean_text(content), base_dir)
    created = publish_note(repository, title=title, content=content, owner_id=owner_id, folder_id=folder_id)
    assert created is not None
    return created
