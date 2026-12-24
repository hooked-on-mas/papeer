"""Which authority the sidecar's own commands (/api/commands/*) act with (docs/restructure-cli.md §4.9).

- reading(): every library, a Drive one offline and signed out too, through a read-only admission.
- writing() to a local library: issue and admit, as for the window.
- writing() to a Drive library the window has open: borrow the window replication's lease and admission.
- writing() to a Drive library with no window: in a sidecar the CLI started, `connect` (sidecar/provider/headless.py)
  opens it with the saved Google login; anywhere else it is refused (exit code 8).
- Every write to a Drive library first receives what is on Drive (one receive-only sync of the replication it
  uses), so the command builds on the latest version; if that cannot be done nothing is written.
"""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
import json
from typing import Any

from papeer.commands import libraries
from papeer.commands.errors import CommandError
from papeer.infra import paths
from papeer.infra.fileio import atomic_write_json
from papeer.store.bootstrap.canonical_local_grant_sqlite import discover_local_grant
from papeer.store.repository import SqliteEditRepository
from sidecar import deps
from sidecar.host.canonical_host import AuthorityError, authority
from sidecar.provider.owner import ProviderCommitUnknown

# This PC's settings (cli.defaultLibrary).
SETTINGS_FILE = "settings.json"
# verify_fresh's failures that only signing in again solves (papeer/drive/verifier.py), and a login of another
# Google account than the library's (sidecar/provider/create_service.py open_installed).
_LOGIN_FAILURES = ("drive-provider-not-connected", "drive-provider-auth-changed",
                   "drive-principal-invalid", "drive-principal-changed",
                   "provider-plan-missing", "provider-principal-changed")
# How long the receive before a write may take (the next run goes on where it stopped).
RECEIVE_TIMEOUT = 300.0


def _migration_required() -> CommandError:
    return CommandError(
        "internal",
        "旧形式のデータベースです。移行ツール（tools/migrate_storage_2026.py）を実行してください。",
        hint="移行手順に従ってデータを変換してから、もう一度実行してください。",
        details={"reason": "migration-required"},
    )


@contextmanager
def _lease(authorization: str | None) -> Iterator[str | None]:
    """A lease of this PC's library database, released at the end; None when there is no library yet."""
    state = discover_local_grant(deps.get_canonical_storage_path())
    status = state["status"]
    if status == "setup-required":
        yield None
        return
    if status == "recovery-required" and state.get("reason") == "migration-required":
        raise _migration_required()
    if status == "blocked":
        raise CommandError("internal", "ライブラリのデータベースが使用中です。", hint="少し待ってから、もう一度実行してください。",
                           details={"status": status})
    if status != "ready":
        raise CommandError("internal", "ライブラリのデータを確認できません。", hint="アプリを開いて確認してください。",
                           details={"status": status})
    try:
        lease = authority.issue(authorization)
    except AuthorityError as error:
        if str(error) == "migration-required":
            raise _migration_required() from None
        raise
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


def resolve_library(authorization: str | None, selector: str | None,
                    *, prefix: bool = False) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """(chosen library row, all library rows) matching `selector`."""
    with _lease(authorization) as lease:
        all_rows = _libraries(authorization, lease)
        return libraries.choose(all_rows, selector, prefix=prefix), all_rows


def library_scope(authorization: str | None, library_id: str) -> dict[str, Any]:
    """Read-only active dataset scope for `library_id`."""
    with _lease(authorization) as lease:
        assert lease is not None
        try:
            _, scope = authority.admit_read_only(authorization, lease, library_id)
            return scope
        except AuthorityError as error:
            if str(error) == "unauthorized":
                raise
            raise _unavailable(error) from None


def clear_default_library(library_id: str, title: str, remaining_titles: set[str]) -> bool:
    """Clear `cli.defaultLibrary` in device/settings.json when it names the forgotten library."""
    path = paths.device_directory() / SETTINGS_FILE
    try:
        data = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict) or not isinstance(data.get("cli"), dict):
        return False
    current = data["cli"].get("defaultLibrary")
    if current != library_id and (current != title or title in remaining_titles):
        return False
    del data["cli"]["defaultLibrary"]
    atomic_write_json(path, data)
    return True


def _unavailable(error: AuthorityError) -> CommandError:
    if str(error) == "migration-required":
        return _migration_required()
    return CommandError("internal", "このライブラリは今は読み書きできません。", hint="アプリで開いて確認してください。",
                        details={"reason": str(error)})


@contextmanager
def maintenance_db(authorization: str | None, *, write: bool = False) -> Iterator[Any]:
    """Library-wide database connection for `maint verify` / `maint gc` (None if no DB is provisioned yet)."""
    with _lease(authorization) as lease:
        if lease is None:
            yield None
            return
        try:
            with authority.maintenance_transaction(authorization, lease, write=write) as db:
                yield db
        except AuthorityError as error:
            if str(error) == "unauthorized":
                raise
            raise _unavailable(error) from None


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
    if isinstance(error, CommandError):
        return error
    status = getattr(error, "status", None)
    code = getattr(error, "code", None)
    if status == 401 or str(error) in _LOGIN_FAILURES or code == "invalid_grant":
        return CommandError("drive-login-required", "Google ドライブへのログインが必要です。",
                            hint="アプリで Google ドライブに接続し直してください。")
    if isinstance(error, ValueError) and str(error).startswith("開発モードでは"):
        return CommandError("drive-unavailable", str(error),
                            hint="開発モードでは「開発」で始まる名前のライブラリだけを使えます。")
    return CommandError("drive-unavailable", "Google ドライブを利用できないため、書き込めませんでした。",
                        hint="ネットワークを確認してから、もう一度実行してください。")


def _borrow(authorization: str | None, scope: dict[str, Any], hub, connect) -> tuple[str, str, Any]:
    """(lease id, admission id, replication) of the open Drive replication of `scope`: the window's (`hub`), or
    in a sidecar the CLI started the one `connect` opens. CommandError 8 when there is none."""
    try:
        borrowed = hub.live_admission(scope) if hub is not None else None
        if borrowed is None and connect is not None:
            borrowed = connect(authorization, scope)
    except Exception as error:  # noqa: BLE001 - whatever the live permission check or the connection raises
        raise _drive_failure(error) from None
    if borrowed is None:
        raise CommandError("drive-unavailable", "このライブラリは Google ドライブにあるため、今は書き込めません。",
                           hint="アプリでそのライブラリを開いた状態で、もう一度実行してください。")
    return borrowed


def receive_first(replication: Any) -> None:
    """One receive-only sync of `replication` (nothing is sent, no receipt is written); CommandError 8 when it
    fails or does not get to the end, so that nothing is built on a list the other devices have changed."""
    try:
        outcome = replication.sync(send=False, timeout=RECEIVE_TIMEOUT)
    except Exception as error:  # noqa: BLE001 - network, login, a changed file: all mean "not received"
        raise _drive_failure(error) from None
    if outcome["stopped"]:
        raise CommandError("drive-unavailable", "Google ドライブとの接続が切り替わったため、書き込めませんでした。",
                           hint="もう一度実行してください。")
    if not outcome["complete"]:
        raise CommandError("drive-unavailable", "Google ドライブの内容をまだ受け取りきれていないため、書き込めませんでした。",
                           hint="`papeer-cli sync --pull-only` で受け取ってから、もう一度実行してください。",
                           details={"read": outcome["read"], "more": outcome["more"]})


def drive_replication(authorization: str | None, selector: str | None, *, hub=None,
                      connect=None) -> tuple[dict[str, Any], Any | None]:
    """(library row, its open replication) of the library `selector` names; (row, None) for a local one."""
    with _lease(authorization) as lease:
        library = libraries.choose(_libraries(authorization, lease), selector, prefix=False)
        assert lease is not None
        if library["storage"] != "google-drive":
            return library, None
        try:
            _, scope = authority.admit_read_only(authorization, lease, library["id"])
        except AuthorityError as error:
            if str(error) == "unauthorized":
                raise
            raise _unavailable(error) from None
        return library, _borrow(authorization, scope, hub, connect)[2]


@contextmanager
def writing(authorization: str | None, selector: str | None, *, hub=None,
            connect=None) -> Iterator[tuple[dict[str, Any], SqliteEditRepository]]:
    """(library row, repository) to write to the library `selector` names (never the start of an id).

    `hub`: the window's NativeProviderHub if it has made one; its open replication lends the permission to
    write a Drive library. `connect(authorization, scope)`: in a sidecar the CLI started, opens the Drive library
    with the saved login. A Drive library is received first (receive_first). Each repository transaction proves
    that permission again.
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
                borrowed = _borrow(authorization, scope, hub, connect)
                window_lease, window_admission, replication = borrowed
                receive_first(replication)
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
