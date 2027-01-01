"""rename, mv, folder create/move/delete, delete and restore (docs/restructure-cli.md §4.3, §4.8).

The rules are those of frontend/src/features/library/canonicalLibraryOperations.ts; which items a delete
takes and how a folder is removed are checked against it (tests/fixtures/library-commands.json).
"""
from __future__ import annotations

from copy import deepcopy
import re
from typing import Any

from papeer.commands.catalog import Catalog, is_summary, is_template
from papeer.commands.changes import change_library, checked_title, new_id
from papeer.commands.errors import CommandError
from papeer.commands.ids import match_id
from papeer.store.model import deleted_item_ids

# A delete of more items than this needs --force (§4.8).
DELETE_WITHOUT_FORCE = 20
_FULL_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)


# --- rules (pure) ---

def end_position(positions: list) -> float:
    return max(positions) + 1 if positions else 0


def append_position(state: dict, parent_id: str | None) -> float:
    """After everything directly in a folder (None: the root); folders and items share one order."""
    return end_position([folder["position"] for folder in state["folders"] if folder["parentId"] == parent_id]
                        + [item["position"] for item in state["items"]
                           if item["ownerId"] is None and item["folderId"] == parent_id])


def owned_append_position(state: dict, owner_id: str) -> float:
    return end_position([item["position"] for item in state["items"] if item["ownerId"] == owner_id])


def delete_targets(state: dict, item_ids: list[str]) -> list[str]:
    """The live items named and everything they own (notes, summaries, attachments).

    resolveLibraryDeleteTargets with childNotes "delete".
    """
    deleted = deleted_item_ids(state)
    live = {item["id"] for item in state["items"]} - deleted
    targets = dict.fromkeys(item_ids)
    if not targets or any(item_id not in live for item_id in targets):
        raise CommandError("not-found", "削除できる資料が見つかりません。")
    for item in state["items"]:
        if item["id"] in live and item["ownerId"] in targets:
            targets.setdefault(item["id"])
    return list(targets)


def delete_changes(state: dict, targets: list[str], deletion_id: str, heads: dict[str, list[str]]) -> list[dict]:
    """deleteLibraryItems: unlink the targets and record the deletion with the content versions seen."""
    kinds = {item["id"]: item["kind"] for item in state["items"]}
    observed = [{"targetId": key, "heads": list(heads[key])} for key in targets if kinds[key] != "attachment"]
    links = [{"type": "remove-link", "link": deepcopy(link)} for link in state["links"]
             if link["pdfId"] in targets or link["noteId"] in targets]
    record = {"id": deletion_id, "itemIds": targets, "observed": observed, "active": True}
    return [*links, {"type": "put-deletion", "deletion": record}]


def folder_removal(state: dict, folder_id: str) -> list[dict]:
    """removeLibraryFolder: what the folder holds (deleted items too) moves up to the end of its parent."""
    folders = {folder["id"]: folder for folder in state["folders"]}
    parent = folders[folder_id]["parentId"]
    entries = ([(folder["position"], 0, folder["id"], folder) for folder in state["folders"] if folder["parentId"] == folder_id]
               + [(item["position"], 1, item["id"], item) for item in state["items"] if item["folderId"] == folder_id])
    positions = ([folder["position"] for folder in state["folders"]
                  if folder["parentId"] == parent and folder["id"] != folder_id]
                 + [item["position"] for item in state["items"] if item["ownerId"] is None and item["folderId"] == parent])
    changes = []
    for _, is_item, _, value in sorted(entries, key=lambda entry: entry[:3]):
        position = end_position(positions)
        positions.append(position)
        if is_item:
            changes.append({"type": "put-item", "item": {**deepcopy(value), "folderId": parent, "position": position}})
        else:
            changes.append({"type": "put-folder", "folder": {**deepcopy(value), "parentId": parent, "position": position}})
    return [*changes, {"type": "remove-folder", "id": folder_id}]


# --- commands ---

def _folder_id(catalog: Catalog, value: str) -> str:
    """A folder that a command changes, by full id or path (never the root)."""
    found = catalog.folder(value, prefix=False)
    if found is None:
        raise CommandError("usage", "フォルダーを指定してください。")
    return found


def _brief(item: dict) -> dict[str, str]:
    return {"id": item["id"], "title": item["title"], "kind": item["kind"]}


def rename(repository, target_id: str, title: str) -> dict[str, str]:
    """An item by its full id, or a folder by full id or path: {id, title}."""
    title = checked_title(title)

    def make(catalog: Catalog, state: dict, _current):
        path = target_id.strip().strip("/")
        if any(catalog.folder_path(key) == path for key in catalog.folders):
            found = _folder_id(catalog, path)
        else:
            found = match_id(target_id, [*catalog.items, *catalog.folders], what="資料かフォルダー", prefix=False)
        kind = "item" if found in catalog.items else "folder"
        record = (catalog.items if kind == "item" else catalog.folders)[found]
        changes = [] if record["title"] == title else [{"type": f"put-{kind}", kind: {**deepcopy(record), "title": title}}]
        return changes, {"id": found, "title": title}

    return change_library(repository, make)


def check_movable(item: dict) -> None:
    """Only an item of its own is in a folder: what a paper owns goes with it."""
    if item["ownerId"] is not None:
        raise CommandError("usage", f"「{item['title']}」は付属ノートか添付なので、単独では移動できません。",
                           hint="親の資料を移動してください。")
    if is_template(item):
        raise CommandError("usage", "ノートのテンプレートは移動できません。")


def move_items(repository, item_ids: list[str], folder: str) -> dict[str, list[str]]:
    """mv: {moved: [id]} (items already there are left out)."""

    def make(catalog: Catalog, state: dict, _current):
        destination = catalog.folder(folder, prefix=False)
        moving = []
        for value in dict.fromkeys(item_ids):
            if value.strip().lower() in catalog.folders:
                raise CommandError("usage", "フォルダーの移動は folder move を使ってください。")
            item = catalog.item(value, prefix=False)
            check_movable(item)
            if item["folderId"] != destination:
                moving.append(item)
        start = append_position(state, destination)
        changes = [{"type": "put-item", "item": {**deepcopy(item), "folderId": destination, "position": start + index}}
                   for index, item in enumerate(moving)]
        return changes, {"moved": [item["id"] for item in moving]}

    return change_library(repository, make)


def create_folder(repository, path: str) -> dict[str, Any]:
    """folder create "A/B": makes the folders of the path that do not exist yet; {id, path}."""
    names = [checked_title(name) for name in path.strip().strip("/").split("/") if name.strip()]
    if not names or len(names) != len(path.strip().strip("/").split("/")):
        raise CommandError("usage", "フォルダーは「親/子」の形で指定してください。")

    def make(catalog: Catalog, state: dict, _current):
        parent: str | None = None
        changes: list[dict] = []
        for name in names:
            found = [] if changes else sorted(key for key, folder in catalog.folders.items()
                                              if folder["parentId"] == parent and folder["title"] == name)
            if len(found) > 1:
                raise CommandError("ambiguous-id", f"「{name}」というフォルダーが複数あります。",
                                   hint="ID で指定してください。", details={"matches": found})
            if found:
                parent = found[0]
                continue
            # A folder made just now is empty.
            position = 0 if changes else append_position(state, parent)
            folder = {"id": new_id(), "title": name, "parentId": parent, "position": position}
            changes.append({"type": "put-folder", "folder": folder})
            parent = folder["id"]
        return changes, {"id": parent, "path": "/".join(names)}

    return change_library(repository, make)


def ensure_folder(repository, spec: str) -> str | None:
    """The folder `spec` names (id, or a path made when missing); None for the root."""
    if not spec.strip().strip("/"):
        return None
    if _FULL_ID.fullmatch(spec.strip()):
        return Catalog.load(repository).folder(spec, prefix=False)
    return create_folder(repository, spec)["id"]


def move_folder(repository, folder_id: str, parent: str, *, dry_run: bool = False) -> dict[str, str]:
    """folder move ID --to PARENT ("/" is the root): {id, path} after the move."""

    def make(catalog: Catalog, state: dict, _current):
        moving = catalog.folders[_folder_id(catalog, folder_id)]
        destination = catalog.folder(parent, prefix=False)
        if destination in catalog.subfolders(moving["id"]):
            raise CommandError("usage", "フォルダーを自分自身やその中へは移動できません。")
        path = "/".join(filter(None, [catalog.folder_path(destination), moving["title"]]))
        changes = [] if moving["parentId"] == destination else [{"type": "put-folder", "folder": {
            **deepcopy(moving), "parentId": destination, "position": append_position(state, destination)}}]
        return changes, {"id": moving["id"], "path": path}

    return change_library(repository, make, dry_run=dry_run)


def delete_folder(repository, folder_id: str, *, dry_run: bool = False) -> dict[str, Any]:
    """folder delete ID: what it holds moves to its parent. {id, path, parent, folders, items} (what moves)."""

    def make(catalog: Catalog, state: dict, _current):
        found = _folder_id(catalog, folder_id)
        result = {"id": found, "path": catalog.folder_path(found),
                  "parent": catalog.folder_ref(catalog.folders[found]["parentId"]),
                  "folders": [{"id": key, "title": folder["title"]} for key, folder in catalog.folders.items()
                              if folder["parentId"] == found],
                  "items": [_brief(item) for item in catalog.ordered(catalog.items.values()) if item["folderId"] == found]}
        return folder_removal(state, found), result

    return change_library(repository, make, dry_run=dry_run)


def delete(repository, item_ids: list[str], *, dry_run: bool = False, force: bool = False) -> dict[str, Any]:
    """delete ID...: one deletion record, which restore undoes. {deletionId (None for dry_run), items}."""

    def make(catalog: Catalog, state: dict, current):
        targets = delete_targets(state, [catalog.item(value, prefix=False)["id"] for value in item_ids])
        items = [_brief(catalog.items[key]) for key in targets]
        if dry_run:
            return [], {"deletionId": None, "items": items}
        if len(targets) > DELETE_WITHOUT_FORCE and not force:
            raise CommandError("usage", f"削除の対象が {len(targets)} 件あります。",
                               hint=f"{DELETE_WITHOUT_FORCE} 件を超えるときは --force を付けてください。",
                               details={"items": items})
        heads = {}
        for key in targets:
            if catalog.items[key]["kind"] == "attachment":
                continue
            try:
                heads[key], _ = current(key)
            except ValueError:
                raise CommandError("not-found", f"「{catalog.items[key]['title']}」の内容がこのPCにありません。",
                                   hint="アプリでそのライブラリを開いて同期してください。") from None
        deletion_id = new_id()
        return delete_changes(state, targets, deletion_id, heads), {"deletionId": deletion_id, "items": items}

    return change_library(repository, make)


def restore(repository, deletion_id: str) -> dict[str, list[str]]:
    """restore DELETION_ID: {restored: [id]} (restoreDeletedLibraryItems; removed links are not put back)."""

    def make(_catalog: Catalog, state: dict, _current):
        wanted = deletion_id.strip().lower()
        record = next((value for value in state["deletions"] if value["id"] == wanted and value["active"]), None)
        if record is None:
            raise CommandError("not-found", f"戻せる削除記録が見つかりません: {deletion_id}")
        others = {key for value in state["deletions"] if value["active"] and value["id"] != wanted for key in value["itemIds"]}
        items = {item["id"]: item for item in state["items"]}
        folders = {folder["id"] for folder in state["folders"]}
        for key in record["itemIds"]:
            item = items.get(key)
            if key in others or item is None:
                raise CommandError("conflict", "別の削除記録にも含まれる資料があるため、戻せません。")
            if item["folderId"] is not None and item["folderId"] not in folders:
                raise CommandError("conflict", f"「{item['title']}」の元のフォルダーがないため、戻せません。")
            owner = item["ownerId"]
            if owner is not None and (owner not in items or items[owner]["ownerId"] is not None or owner in others):
                raise CommandError("conflict", f"「{item['title']}」の親の資料がないため、戻せません。")
        change = {"type": "put-deletion", "deletion": {**deepcopy(record), "active": False}}
        # The newest summary of a paper is the one shown, so one asked back goes after the one that took its place.
        gone = deleted_item_ids(state)
        replaced = {item["ownerId"] for item in state["items"] if item["id"] not in gone and is_summary(item)}
        raised: list[dict] = []
        for item in sorted((items[key] for key in record["itemIds"]), key=lambda value: value["position"]):
            if item["ownerId"] in replaced and item["ownerId"] is not None and is_summary(item):
                position = max([owned_append_position(state, item["ownerId"]),
                                *(value["item"]["position"] + 1 for value in raised)])
                raised.append({"type": "put-item", "item": {**deepcopy(item), "position": position}})
        return [change, *raised], {"restored": list(record["itemIds"])}

    return change_library(repository, make)
