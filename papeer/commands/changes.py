"""What the commands that write share (docs/restructure-cli.md §4.2).

Each write reads, builds and saves in one transaction (SqliteEditRepository.commit_built / publish_built)
and refuses a target with several versions: the window is where one of them is chosen.
"""
from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any
import uuid

from papeer.commands.catalog import Catalog
from papeer.commands.errors import CommandError
from papeer.infra.errors import AppError
from papeer.store.contracts import EDIT_LIMITS


def new_id() -> str:
    return str(uuid.uuid4())


def checked_title(title: str) -> str:
    title = title.strip()
    if not title:
        raise CommandError("usage", "題名を入力してください。")
    if len(title) > EDIT_LIMITS["title"]:
        raise CommandError("usage", f"題名は {EDIT_LIMITS['title']} 文字までです。")
    return title


def only_head(current: Callable[[str], tuple], target_id: str, what: str) -> tuple[str, dict]:
    """(version, state) of a target that has content and a single version; the state is frozen."""
    try:
        heads, states = current(target_id)
    except ValueError as error:
        if str(error) != "missing-target":
            raise
        raise CommandError("not-found", f"{what}の内容がこのPCにありません。",
                           hint="アプリでそのライブラリを開いて同期してください。") from None
    if len(heads) > 1:
        raise CommandError("conflict-unresolved", f"{what}に複数の版があります（競合）。",
                           hint="アプリで使う版を選んでから、もう一度実行してください。",
                           details={"currentVersions": list(heads)})
    return heads[0], states[0]


def reader(repository) -> Callable[[str], tuple]:
    """current(id) as inside a build, for a check made outside one."""

    def current(target: str) -> tuple:
        found = repository.read_current([target]).get(target)
        if found is None:
            raise ValueError("missing-target")
        return found

    return current


@contextmanager
def refusals() -> Iterator[None]:
    """A change the edit rules refuse (a ValueError naming the rule) as a CommandError."""
    try:
        yield
    except ValueError as error:
        # Messages written for the user stay; commands_host.writing reports the "drive-..." ones.
        if isinstance(error, AppError) or str(error).startswith("drive-"):
            raise
        raise CommandError("usage", "この変更は保存できません。", details={"reason": str(error)}) from None


def library_batch(library_id: str, version: str, changes: list[dict]) -> dict:
    return {"kind": "library", "id": new_id(), "libraryId": library_id, "targetId": library_id,
            "parents": [version], "changes": changes}


def library_state(repository, current) -> tuple[str, dict, Catalog]:
    """(version, snapshot, catalog of it) of the library's list inside a build."""
    version, state = only_head(current, repository.scope["libraryId"], "資料一覧")
    return version, state, Catalog(repository, [version], [state])


def change_library(repository, make: Callable[..., tuple[list[dict], Any]], *, dry_run: bool = False) -> Any:
    """Save one change of the library's list and return make()'s result.

    make(catalog, state, current) -> (changes, result); no changes, or dry_run, writes nothing.
    """
    library_id = repository.scope["libraryId"]
    results: list[Any] = []

    def build(current):
        version, state, catalog = library_state(repository, current)
        changes, result = make(catalog, state, current)
        results.append(result)
        return library_batch(library_id, version, changes) if changes and not dry_run else None

    with refusals():
        repository.commit_built(library_id, build)
    return results[0]
