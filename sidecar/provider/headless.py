"""The Drive connection of a sidecar the CLI started (launcher "cli"; docs/restructure-cli.md §4.1, §4.9).

With a window the CLI borrows the window's open replication (NativeProviderHub.live_admission). Without one
this sidecar connects to Drive itself with the saved Google login: reconnect_saved, then for each library
open_installed (by the request id the library was installed with), inspect_handle and open_replication. The
replication lives in the hub, so later commands find it through live_admission like a window's.

One connection per sidecar: reconnect_saved cuts every transfer made before it (and a window's), so it runs
once, and further libraries open on the same (lease, operation). It is never used in a sidecar whose window
may use the library (the routes pass `connect` only when the launcher is "cli").
"""
from __future__ import annotations

from contextlib import suppress
import threading
from typing import Any

from papeer.commands.errors import CommandError
from sidecar.host.canonical_host import AuthorityError

# What a check of the permission says when the login this connection was made with is gone: connect afresh.
_STALE = ("drive-provider-auth-changed", "drive-provider-not-connected")

_instances: dict[int, "HeadlessDrive"] = {}
_instances_lock = threading.Lock()


class HeadlessDrive:
    def __init__(self, hub: Any) -> None:
        self._hub = hub
        self._lock = threading.RLock()
        self._connection: tuple[str, str] | None = None  # (lease, operation) of the one reconnect_saved
        self._authorization: str | None = None
        self._replications: dict[str, Any] = {}  # library id -> the replication opened for it here

    def connect(self, authorization: str | None, scope: dict[str, Any]) -> tuple[str, str, Any] | None:
        """(lease id, admission id, replication) of the library `scope`, opened now unless it already is.

        CommandError drive-login-required when there is no saved login (or it is another account's);
        other failures (offline, expired) are raised as they are, for commands_host to name."""
        with self._lock:
            found = self._live(scope)
            if found is not None:
                self._replications[scope["libraryId"]] = found[2]
                return found
            if self._connection is not None:
                # Opened before, now gone or stale: connect afresh, once (this cuts what was open).
                self._forget()
            lease, operation = self._connect(authorization)
            request_id = self._hub.authority.provider_request_id(authorization, lease, scope)
            if request_id is None:
                raise CommandError("internal", "このライブラリの Google ドライブとの結び付きを確認できません。",
                                   hint="アプリで開いて確認してください。")
            self._hub.open_library(authorization, lease, operation, request_id)
            opened = self._live(scope)
            if opened is None:
                raise CommandError("drive-unavailable", "Google ドライブのライブラリを開けませんでした。",
                                   hint="ネットワークを確認してから、もう一度実行してください。")
            self._replications[scope["libraryId"]] = opened[2]
            return opened

    def replication(self, library_id: str) -> Any | None:
        """The replication connect() last gave for this library."""
        with self._lock:
            return self._replications.get(library_id)

    def _live(self, scope: dict[str, Any]) -> tuple[str, str, Any] | None:
        """The open replication of `scope`. A stale connection (the login changed meanwhile, or Google answered
        401) is forgotten and counts as none, so the caller connects afresh; any other failure (offline, ...)
        is raised."""
        try:
            return self._hub.live_admission(scope)
        except ValueError as error:
            if str(error) not in _STALE and getattr(error, "status", None) != 401:
                raise
            self._forget()
            return None

    def _connect(self, authorization: str | None) -> tuple[str, str]:
        if self._connection is None:
            connected = self._hub.reconnect_saved(authorization)
            if connected is None:
                raise CommandError("drive-login-required", "Google ドライブにログインしていません。",
                                   hint="アプリで一度 Google ドライブに接続してください。")
            self._connection, self._authorization = (connected["leaseId"], connected["operationId"]), authorization
        return self._connection

    def _forget(self) -> None:
        """Drop what this connection opened (reconnect_saved is about to cut it anyway)."""
        connection, self._connection = self._connection, None
        self._replications.clear()
        if connection is not None:
            with suppress(AuthorityError, ValueError):
                self._hub.authority.release(self._authorization, connection[0])  # No admission named: the whole lease.


def for_hub(hub: Any) -> HeadlessDrive:
    """The HeadlessDrive of `hub` (a sidecar has one hub)."""
    with _instances_lock:
        drive = _instances.get(id(hub))
        if drive is None or drive._hub is not hub:
            _instances.clear()
            drive = _instances[id(hub)] = HeadlessDrive(hub)
        return drive
