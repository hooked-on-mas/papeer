"""tag add/remove/set/list/rename, biblio set and apply: tags, bibliography and folders of many items in one save.

The rules are updateLibraryTags, updateLibraryBibliography and moveLibraryItems of
frontend/src/features/library/canonicalLibraryOperations.ts (tests/fixtures/library-commands.json checks the
first two against it).

Every change answers {changes: [{id, title, before, after}], revert}: `before` and `after` hold only what
changed, and `revert` is what `apply` takes to put it back.
"""
from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterable
from copy import deepcopy
import re
from typing import Any

from papeer.commands.catalog import BIBLIOGRAPHY_FIELDS, Catalog, is_template
from papeer.commands.changes import change_library
from papeer.commands.errors import CommandError
from papeer.commands.library_ops import append_position, check_movable
from papeer.pdf.bibliography import _DOI_PREFIX, clean_arxiv_id, clean_doi

TAG_MODES = ("add", "remove", "set")
_TAG_LENGTH = 200
_ENTRY_KEYS = ("id", "tags", "addTags", "removeTags", "bibliography", "folder")
# What an edit gives an item: any of tags, metadata and folderId.
Edit = tuple[dict, dict[str, Any]]


# --- rules (pure) ---

def checked_tags(tags: Any, *, removing: bool = False) -> list[str]:
    """The tags without doubles; a tag to remove is taken exactly as it is stored."""
    if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
        raise CommandError("usage", "タグは文字列の配列で指定してください。")
    values = [tag if removing else tag.strip() for tag in tags]
    if any(not 1 <= len(value) <= _TAG_LENGTH for value in values):
        raise CommandError("usage", f"タグは 1〜{_TAG_LENGTH} 文字で指定してください。")
    return list(dict.fromkeys(values))


def edited_tags(current: Iterable[str], mode: str, tags: list[str]) -> list[str]:
    current = list(current)
    if mode == "set":
        return tags
    if mode == "remove":
        return [tag for tag in current if tag not in tags]
    return current + [tag for tag in tags if tag not in current]


def _doi(value: str) -> str:
    bare = _DOI_PREFIX.sub("", value)
    if not bare:
        return ""
    doi = clean_doi(bare)
    if not doi or not bare.startswith(doi) or bare[len(doi):].strip(".,;:)'\"") or len(doi) > 500:
        raise CommandError("usage", f"DOI の形ではありません: {value}（例: 10.1000/xyz123）")
    return doi


def _arxiv_id(value: str) -> str:
    found = clean_arxiv_id(value) if value.isascii() else ""
    if not found or len(found) > 200:
        raise CommandError("usage", f"arXiv ID の形ではありません: {value}（例: 2101.00001）")
    return found


def bibliography_value(field: str, value: Any) -> str:
    """The value as it is stored; "" (which clears the field) for a blank one."""
    if field not in BIBLIOGRAPHY_FIELDS:
        raise CommandError("usage", f"書誌の項目は {' / '.join(BIBLIOGRAPHY_FIELDS)} のどれかです: {field}")
    if value is None:
        return ""
    if not isinstance(value, str):
        raise CommandError("usage", f"書誌の {field} は文字列で指定してください。")
    value = " ".join(value.split()) if field == "venue" else value.strip()
    if not value:
        return ""
    if field == "year" and not re.fullmatch(r"[0-9]{4}", value):
        raise CommandError("usage", f"年は 4 桁の数字で指定してください: {value}")
    limit = {"author": 200, "venue": 300}.get(field)
    if limit is not None and len(value) > limit:
        raise CommandError("usage", f"書誌の {field} は {limit} 文字までです。")
    return _doi(value) if field == "doi" else _arxiv_id(value) if field == "arxiv_id" else value


def edited_metadata(item: dict, values: Any) -> dict[str, str]:
    """The item's metadata with these bibliography fields; those not named, and all other metadata, stay."""
    if not isinstance(values, dict) or not values:
        raise CommandError("usage", "書誌の項目を 1 つ以上指定してください。")
    if item["kind"] != "pdf" or item["ownerId"] is not None:
        raise CommandError("usage", f"「{item['title']}」は PDF の資料ではないため、書誌を付けられません。")
    metadata = dict(item["metadata"])
    for field, value in values.items():
        stored = bibliography_value(field, value)
        if stored:
            metadata[field] = stored
        else:
            metadata.pop(field, None)
    return metadata


# --- saving ---

def _editable(catalog: Catalog, value: str) -> dict:
    item = catalog.item(value, prefix=False)
    if is_template(item):
        raise CommandError("usage", "ノートのテンプレートは変更できません。")
    return item


def _save(repository, edit: Callable[[Catalog], list[Edit]], *, dry_run: bool) -> dict[str, list[dict]]:
    """Save what edit(catalog) gives the items, all in one batch; items that already are so are left out."""

    def make(catalog: Catalog, state: dict, _current):
        changes, rows, revert = [], [], []
        ends: dict[str | None, float] = {}  # Where the last item moved into a folder went.
        for item, new in edit(catalog):
            value = deepcopy(item)
            before: dict[str, Any] = {}
            after: dict[str, Any] = {}
            undo: dict[str, Any] = {}
            if "tags" in new and new["tags"] != list(item["tags"]):
                before["tags"], after["tags"] = list(item["tags"]), list(new["tags"])
                undo["tags"], value["tags"] = before["tags"], after["tags"]
            if "metadata" in new:
                fields = [field for field in BIBLIOGRAPHY_FIELDS if new["metadata"].get(field) != item["metadata"].get(field)]
                if fields:
                    before["bibliography"] = {field: item["metadata"].get(field) for field in fields}
                    after["bibliography"] = {field: new["metadata"].get(field) for field in fields}
                    undo["bibliography"], value["metadata"] = before["bibliography"], new["metadata"]
            if "folderId" in new and new["folderId"] != item["folderId"]:
                folder = new["folderId"]
                ends[folder] = ends[folder] + 1 if folder in ends else append_position(state, folder)
                before["folder"], after["folder"] = catalog.folder_ref(item["folderId"]), catalog.folder_ref(folder)
                undo["folder"] = item["folderId"] or "/"
                value["folderId"], value["position"] = folder, ends[folder]
            if undo:
                changes.append({"type": "put-item", "item": value})
                rows.append({"id": item["id"], "title": item["title"], "before": before, "after": after})
                revert.append({"id": item["id"], **undo})
        return changes, {"changes": rows, "revert": revert}

    return change_library(repository, make, dry_run=dry_run)


def edit_tags(repository, mode: str, item_ids: list[str], tags: list[str], *, dry_run: bool = False) -> dict[str, list[dict]]:
    """tag add / remove / set ID... --tag T..."""
    if mode not in TAG_MODES:
        raise CommandError("usage", f"タグの操作は {' / '.join(TAG_MODES)} のどれかです。")
    checked = checked_tags(tags, removing=mode == "remove")
    if not checked:
        raise CommandError("usage", "タグを 1 つ以上指定してください。")

    def edit(catalog: Catalog) -> list[Edit]:
        items = {item["id"]: item for item in (_editable(catalog, value) for value in item_ids)}
        return [(item, {"tags": edited_tags(item["tags"], mode, checked)}) for item in items.values()]

    return _save(repository, edit, dry_run=dry_run)


def list_tags(catalog: Catalog) -> list[dict[str, Any]]:
    """tag list: [{tag, items}], the most used first; `items` is how many `ls --tag` lists."""
    counts = Counter(tag for item in catalog.items.values() if not is_template(item) for tag in item["tags"])
    return [{"tag": tag, "items": count} for tag, count in sorted(counts.items(), key=lambda row: (-row[1], row[0]))]


def rename_tag(repository, old: str, new: str, *, dry_run: bool = False) -> dict[str, list[dict]]:
    """tag rename OLD NEW, on every item that has OLD; an item that has both keeps one."""
    [wanted] = checked_tags([new])

    def edit(catalog: Catalog) -> list[Edit]:
        items = [item for item in catalog.ordered(catalog.items.values()) if old in item["tags"] and not is_template(item)]
        if not items:
            raise CommandError("not-found", f"「{old}」というタグの付いた資料はありません。",
                               hint="tag list で今のタグを確かめてください。")
        return [(item, {"tags": list(dict.fromkeys(wanted if tag == old else tag for tag in item["tags"]))}) for item in items]

    return _save(repository, edit, dry_run=dry_run)


def set_bibliography(repository, item_id: str, values: dict[str, str], *, dry_run: bool = False) -> dict[str, list[dict]]:
    """biblio set ID: the named fields ("" clears one)."""

    def edit(catalog: Catalog) -> list[Edit]:
        item = _editable(catalog, item_id)
        return [(item, {"metadata": edited_metadata(item, values)})]

    return _save(repository, edit, dry_run=dry_run)


def _entry(catalog: Catalog, entry: Any) -> Edit:
    if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
        raise CommandError("usage", "それぞれの変更は、\"id\" のあるオブジェクトにしてください。")
    unknown = [key for key in entry if key not in _ENTRY_KEYS]
    if unknown:
        raise CommandError("usage", f"使えない項目です: {', '.join(unknown)}（使えるのは {' / '.join(_ENTRY_KEYS)}）")
    if len(entry) == 1:
        raise CommandError("usage", "変更する項目がありません。")
    if "tags" in entry and ("addTags" in entry or "removeTags" in entry):
        raise CommandError("usage", "tags（置き換え）と addTags・removeTags は一緒に指定できません。")
    item = _editable(catalog, entry["id"])
    new: dict[str, Any] = {}
    if "tags" in entry:
        new["tags"] = checked_tags(entry["tags"])
    elif "addTags" in entry or "removeTags" in entry:
        kept = edited_tags(item["tags"], "remove", checked_tags(entry.get("removeTags", []), removing=True))
        new["tags"] = edited_tags(kept, "add", checked_tags(entry.get("addTags", [])))
    if "bibliography" in entry:
        new["metadata"] = edited_metadata(item, entry["bibliography"])
    if "folder" in entry:
        if not isinstance(entry["folder"], str) or not entry["folder"].strip():
            raise CommandError("usage", "folder は、フォルダーのパスか ID で指定してください（/ は一番上）。")
        check_movable(item)
        new["folderId"] = catalog.folder(entry["folder"], prefix=False)
    return item, new


def apply_entries(repository, entries: list[Any], *, dry_run: bool = False) -> dict[str, list[dict]]:
    """apply: a list of {id, tags | addTags/removeTags, bibliography, folder}; all of it is saved, or nothing."""
    if not entries:
        raise CommandError("usage", "変更が 1 件もありません。")

    def edit(catalog: Catalog) -> list[Edit]:
        found: dict[str, Edit] = {}
        errors = []
        for number, entry in enumerate(entries, 1):
            try:
                item, new = _entry(catalog, entry)
                if item["id"] in found:
                    raise CommandError("usage", "同じ資料の変更が 2 つあります。1 つにまとめてください。")
                found[item["id"]] = item, new
            except CommandError as error:
                errors.append({"entry": number, "id": entry.get("id") if isinstance(entry, dict) else None,
                               "code": error.code, "message": error.message})
        if errors:
            codes = {error["code"] for error in errors}
            raise CommandError(codes.pop() if len(codes) == 1 else "usage",
                               f"{len(entries)} 件のうち {len(errors)} 件に問題があるため、何も保存していません。"
                               f"{errors[0]['entry']} 件目: {errors[0]['message']}",
                               hint="details.errors の変更をすべて直してから、もう一度実行してください。",
                               details={"errors": errors})
        return list(found.values())

    return _save(repository, edit, dry_run=dry_run)
