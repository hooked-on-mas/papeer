"""Which authority the sidecar's own commands (/api/commands/*) act with (docs/restructure-cli.md §4.9).

- reading(): every library, a Drive one offline and signed out too, through a read-only admission.
- writing() to a local library: issue and admit, as for the window.
- writing() to a Drive library the window has open: borrow the window replication's lease and admission.
- writing() to a Drive library with no window: not yet (stage 3c, for a sidecar the CLI started).
"""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from papeer.commands import libraries
from papeer.commands.errors import CommandError
from papeer.infra import paths
from papeer.store.bootstrap.canonical_local_grant_sqlite import discover_local_grant
from papeer.store.repository import SqliteEditRepository
from sidecar import deps
from sidecar.host.canonical_host import AuthorityError, authority
from sidecar.provider.owner import ProviderCommitUnknown

# This PC's settings (cli.defaultLibrary).
SETTINGS_FILE = "settings.json"
# verify_fresh's failures that only signing in again solves (papeer/drive/verifier.py).
_LOGIN_FAILURES = ("drive-provider-not-connected", "drive-provider-auth-changed",
                   "drive-principal-invalid", "drive-principal-changed")


@contextmanager
def _lease(authorization: str | None) -> Iterator[str | None]:
    """A lease of this PC's library database, released at the end; None when there is no library yet."""
    status = discover_local_grant(deps.get_canonical_storage_path())["status"]
    if status == "setup-required":
        yield None
        return
    if status != "ready":
        raise CommandError("internal", "ライブラリのデータを確認できません。", hint="アプリを開いて確認してください。",
                           details={"status": status})
    lease = authority.issue(authorization)
    try:
        yield lease
    finally:
        try:
            authority.release(authorization, lease)
        except AuthorityError:
            pass  # Revoked meanwhile: nothing left to release.


def _libraries(authorization: str | None, lease: str | None) -> list[dict[str, Any]]:
    if lease is None:
        return []
    try:
        profiles = authority.stored_profiles(authorization, lease)
    except AuthorityError as error:
        if str(error) == "unauthorized":
            raise
        raise _unavailable(error) from None
    return libraries.describe(profiles, libraries.default_setting(paths.device_directory() / SETTINGS_FILE))


def list_libraries(authorization: str | None) -> list[dict[str, Any]]:
    """[{id, title, storage: "local" | "google-drive", default}]."""
    with _lease(authorization) as lease:
        return _libraries(authorization, lease)


def _unavailable(error: AuthorityError) -> CommandError:
    return CommandError("internal", "このライブラリは今は読み書きできません。", hint="アプリで開いて確認してください。",
                        details={"reason": str(error)})


@contextmanager
def reading(authorization: str | None, selector: str | None) -> Iterator[tuple[dict[str, Any], SqliteEditRepository]]:
    """(library row, repository) to read the library `selector` names (id, start of id, title, or None for the
    default one). The repository refuses every write."""
    with _lease(authorization) as lease:
        library = libraries.choose(_libraries(authorization, lease), selector, prefix=True)
        assert lease is not None  # choose() refused an empty list.
        try:
            admission, scope = authority.admit_read_only(authorization, lease, library["id"])
            yield library, SqliteEditRepository(authority.bind_repository(authorization, lease, admission), scope)
        except AuthorityError as error:
            if str(error) == "unauthorized":
                raise
            raise _unavailable(error) from None


def _drive_failure(error: Exception) -> CommandError:
    status = getattr(error, "status", None)
    code = getattr(error, "code", None)
    if status == 401 or str(error) in _LOGIN_FAILURES or code == "invalid_grant":
        return CommandError("drive-login-required", "Google ドライブへのログインが必要です。",
                            hint="アプリで Google ドライブに接続し直してください。")
    return CommandError("drive-unavailable", "Google ドライブを利用できないため、書き込めませんでした。",
                        hint="ネットワークを確認してから、もう一度実行してください。")


@contextmanager
def writing(authorization: str | None, selector: str | None, *,
            hub=None) -> Iterator[tuple[dict[str, Any], SqliteEditRepository]]:
    """(library row, repository) to write to the library `selector` names (never the start of an id).

    `hub`: the window's NativeProviderHub if it has made one; its open replication lends the permission to
    write a Drive library. Each repository transaction proves that permission again.
    """
    with _lease(authorization) as lease:
        library = libraries.choose(_libraries(authorization, lease), selector, prefix=False)
        assert lease is not None
        borrowed = None
        try:
            if library["storage"] == "local":
                admission, scope = authority.admit(authorization, lease, library["id"])
                bound = authority.bind_repository(authorization, lease, admission)
            else:
                _, scope = authority.admit_read_only(authorization, lease, library["id"])
                try:
                    borrowed = hub.live_admission(scope) if hub is not None else None
                except Exception as error:  # noqa: BLE001 - whatever the live permission check raises
                    raise _drive_failure(error) from None
                if borrowed is None:
                    # Stage 3c: a sidecar the CLI started connects by itself here (and receives before writing).
                    raise CommandError(
                        "drive-unavailable", "このライブラリは Google ドライブにあるため、今は書き込めません。",
                        hint="アプリでそのライブラリを開いた状態で、もう一度実行してください。")
                window_lease, window_admission, _ = borrowed
                bound = authority.bind_repository(authorization, window_lease, window_admission)
            yield library, SqliteEditRepository(bound, scope)
        except ProviderCommitUnknown:
            raise CommandError("internal", "書き込めたかどうかを確認できませんでした。",
                               hint="アプリか読み取りコマンドで結果を確認してから、必要ならやり直してください。") from None
        except AuthorityError as error:
            if borrowed is not None:  # The window released or lost its permission meanwhile.
                raise _drive_failure(error) from None
            if str(error) == "unauthorized":
                raise
            raise _unavailable(error) from None
        except ValueError as error:
            if borrowed is not None and str(error).startswith("drive-"):  # The window disconnected meanwhile.
                raise _drive_failure(error) from None
            raise
