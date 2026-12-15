"""A command's failure, with the code the CLI turns into its exit code (docs/restructure-cli.md §4.4)."""
from __future__ import annotations

from typing import Any

from papeer.infra.errors import AppError

_STATUS = {
    "usage": 400, "ambiguous-id": 400, "library-required": 400, "ai-not-configured": 400,
    "not-found": 404,
    "conflict": 409, "conflict-unresolved": 409, "translation-would-lose": 409,
    "drive-unavailable": 409, "drive-login-required": 409,
    "ai-failed": 500, "internal": 500,
}


class CommandError(AppError):
    """`message` for the user, `code` for the CLI; `hint` says what to do, `details` is data about it."""

    def __init__(self, code: str, message: str, *, hint: str | None = None,
                 details: dict[str, Any] | None = None) -> None:
        super().__init__(message, code=code)
        self.status_code = _STATUS[code]
        self.hint = hint
        self.details = details
