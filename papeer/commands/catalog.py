"""A library's current list and the content of its items, as one command sees them.

A list in conflict (several heads) is read as the union of its versions, the first one winning where they
differ, so that nothing added on either side looks absent; a document or note in conflict is read at its
first version. Both add a warning. Writes must refuse a conflicted target ("conflict-unresolved").
"""
from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from papeer.commands.errors import CommandError
from papeer.commands.ids import match_id
from papeer.store.model import deleted_item_ids

NOTE_TEMPLATE_KEY = "papeer.note-template"
SUMMARY_KEY = "papeer.summary"
BIBLIOGRAPHY_FIELDS = ("author", "year", "venue", "doi", "arxiv_id")


def is_template(item: dict) -> bool:
    return item["metadata"].get(NOTE_TEMPLATE_KEY) == "v1"


def is_summary(item: dict) -> bool:
    return item["kind"] == "markdown" and item["metadata"].get(SUMMARY_KEY) == "v1"


def bibliography(item: dict) -> dict[str, str | None]:
    return {field: item["metadata"].get(field) or None for field in BIBLIOGRAPHY_FIELDS}


class Catalog:
    """`items`, `folders` and `links` are the live ones (deleted items left out, note templates kept).

    The records are frozen EditGraph states: deepcopy one before changing it.
    """

    def __init__(self, repository, heads: list[str], states: list[dict]):
        self.repository = repository
        self.heads = heads
        self.warnings: list[str] = []
        self.items: dict[str, dict] = {}
        self.folders: dict[str, dict] = {}
        links: dict[tuple[str, str], dict] = {}
        for state in states:
            deleted = deleted_item_ids(state)
            for item in state["items"]:
                if item["id"] not in deleted:
                    self.items.setdefault(item["id"], item)
            for folder in state["folders"]:
                self.folders.setdefault(folder["id"], folder)
            for link in state["links"]:
                links.setdefault((link["pdfId"], link["noteId"]), link)
        self.links = [link for (pdf, note), link in links.items() if pdf in self.items and note in self.items]
        if len(heads) > 1:
            self.warnings.append("資料一覧に複数の版があります（競合）。すべての版を合わせて表示しています。"
                                 "アプリで表示する版を選んでください。")

    @classmethod
    def load(cls, repository) -> "Catalog":
        library_id = repository.scope["libraryId"]
        found = repository.read_current([library_id]).get(library_id)
        if found is None:
            raise CommandError("internal", "ライブラリの資料一覧がありません。", hint="アプリで開いて確認してください。")
        return cls(repository, *found)

    # --- folders ---

    def _chain(self, folder_id: str | None) -> list[dict]:
        """The folders from the top one down to `folder_id` (empty for the root)."""
        chain: list[dict] = []
        seen: set[str] = set()
        while folder_id in self.folders and folder_id not in seen:
            seen.add(folder_id)
            chain.append(self.folders[folder_id])
            folder_id = self.folders[folder_id]["parentId"]
        return chain[::-1]

    def folder_path(self, folder_id: str | None) -> str:
        """ "A/B"; "" for the root."""
        return "/".join(folder["title"] for folder in self._chain(folder_id))

    def folder_ref(self, folder_id: str | None) -> dict[str, Any]:
        return {"id": folder_id, "path": self.folder_path(folder_id)}

    def folder_order(self, folder_id: str | None) -> tuple:
        """Sorts folders as the tree shows them: a folder just before what it holds."""
        return tuple((folder["position"], folder["title"], folder["id"]) for folder in self._chain(folder_id))

    def folder(self, spec: str, *, prefix: bool = True) -> str | None:
        """The folder named by path ("A/B"; "" or "/" is the root: None) or by id."""
        path = spec.strip().strip("/")
        if not path:
            return None
        found = sorted(key for key in self.folders if self.folder_path(key) == path)
        if len(found) == 1:
            return found[0]
        if found:
            raise CommandError("ambiguous-id", f"「{path}」というフォルダーが複数あります。",
                               hint="ID で指定してください。", details={"matches": found})
        return match_id(spec, self.folders, what="フォルダー", prefix=prefix)

    def subfolders(self, folder_id: str | None) -> set[str | None]:
        """`folder_id` and every folder below it; everything (the root included) for None."""
        if folder_id is None:
            return {None, *self.folders}
        return {key for key in self.folders if any(folder["id"] == folder_id for folder in self._chain(key))}

    # --- items ---

    def item(self, value: str, *, prefix: bool = True) -> dict:
        return self.items[match_id(value, self.items, what="資料", prefix=prefix)]

    def ordered(self, items: Iterable[dict]) -> list[dict]:
        return sorted(items, key=lambda item: (self.folder_order(item["folderId"]), item["position"], item["id"]))

    def children(self, owner_id: str) -> list[dict]:
        """The notes, summaries and attachments the item owns."""
        return sorted((item for item in self.items.values() if item["ownerId"] == owner_id),
                      key=lambda item: (item["position"], item["id"]))

    def summary_ids(self, pdf_id: str) -> list[str]:
        """The summaries of a PDF, the newest last; more than one only after an earlier one was restored."""
        return [item["id"] for item in self.children(pdf_id) if is_summary(item)]

    def summary_id(self, pdf_id: str) -> str | None:
        """The newest summary of a PDF (the one the window shows)."""
        return next(reversed(self.summary_ids(pdf_id)), None)

    def contents(self, items: Iterable[dict]) -> dict[str, dict]:
        """{item id: its current document or note}, in one read; attachments and missing content are left out."""
        wanted = [item["id"] for item in items if item["kind"] != "attachment"]
        result: dict[str, dict] = {}
        for item_id, (heads, states) in self.repository.read_current(wanted).items():
            result[item_id] = states[0]
            if len(heads) > 1:
                self.warnings.append(f"「{self.items[item_id]['title']}」に複数の版があります（競合）。片方の版を表示しています。")
        return result

    def content(self, item: dict) -> dict:
        found = self.contents([item]).get(item["id"])
        if found is None:
            raise CommandError("not-found", f"「{item['title']}」の内容がこのPCにありません。",
                               hint="アプリでそのライブラリを開いて同期してください。")
        return found
