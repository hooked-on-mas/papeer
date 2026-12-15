"""What a command's argument names: a full id, or (reading commands only) a unique start of one."""
from __future__ import annotations

from collections.abc import Iterable

from papeer.commands.errors import CommandError

PREFIX_LENGTH = 8


def match_id(value: str, ids: Iterable[str], *, what: str, prefix: bool) -> str:
    """The id among `ids` that `value` names; "not-found", or "ambiguous-id" for a start of several.

    `prefix` allows the first PREFIX_LENGTH or more characters: for reading only, a write takes the full id.
    """
    known = set(ids)
    wanted = value.strip().lower()
    if wanted in known:
        return wanted
    if prefix and len(wanted) >= PREFIX_LENGTH:
        found = sorted(key for key in known if key.startswith(wanted))
        if len(found) == 1:
            return found[0]
        if found:
            raise CommandError("ambiguous-id", f"{what}の ID の先頭「{value}」に当てはまるものが複数あります。",
                               hint="ID をもっと長く指定してください。", details={"matches": found})
    hint = None if prefix else "書き込むコマンドには完全な ID を指定してください。"
    raise CommandError("not-found", f"{what}が見つかりません: {value}", hint=hint)
