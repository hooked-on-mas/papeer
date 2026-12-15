"""The libraries of this PC and which one a command means (--library, docs/restructure-cli.md §4.4)."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from papeer.commands.errors import CommandError
from papeer.commands.ids import match_id


def default_setting(path: Path) -> str | None:
    """cli.defaultLibrary (an id or a title) of this PC's settings file, if it names one."""
    try:
        value = json.loads(path.read_text("utf-8"))["cli"]["defaultLibrary"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return value if isinstance(value, str) and value else None


def describe(profiles: list[dict], default: str | None = None) -> list[dict[str, Any]]:
    """[{id, title, storage, default}] from the stored library profiles, by title."""
    rows = [{"id": profile["identity"]["libraryId"], "title": profile["title"],
             "storage": "local" if profile["remote"] is None else "google-drive", "default": False}
            for profile in profiles]
    rows.sort(key=lambda row: (row["title"], row["id"]))
    chosen = rows if len(rows) == 1 else [row for row in rows if default in (row["id"], row["title"])]
    if len(chosen) == 1:
        chosen[0]["default"] = True
    return rows


def choose(libraries: list[dict[str, Any]], selector: str | None, *, prefix: bool) -> dict[str, Any]:
    """The library of describe() that `selector` names (id or title); without one, the only or default one."""
    listed = [{"id": row["id"], "title": row["title"]} for row in libraries]
    if not libraries:
        raise CommandError("not-found", "ライブラリがありません。", hint="アプリでライブラリを作成してください。")
    if selector is None:
        for row in libraries:
            if row["default"]:
                return row
        raise CommandError("library-required", "ライブラリが複数あります。--library で指定してください。",
                           details={"libraries": listed})
    by_id = {row["id"]: row for row in libraries}
    if selector in by_id:
        return by_id[selector]
    titled = [row for row in libraries if row["title"] == selector]
    if len(titled) == 1:
        return titled[0]
    if titled:
        raise CommandError("ambiguous-id", f"「{selector}」という題名のライブラリが複数あります。",
                           hint="ID で指定してください。", details={"matches": [row["id"] for row in titled]})
    return by_id[match_id(selector, by_id, what="ライブラリ", prefix=prefix)]
