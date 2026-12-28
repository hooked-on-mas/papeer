"""The HTTP client: a transport (swapped for a fake in tests), the repo's error body, and a session.

A Transport sends one request and returns its status and body; it raises ConnectionLost when nothing
answered. A Session adds what the commands need on top: the answer decoded, a failure as ApiError, and
(when it has a connector) a new connection when the sidecar it talked to has gone, once, for a request that
can safely be sent again (the sidecar leaves when idle, which may happen while the user reads something).

A failure has the code of docs/restructure-cli.md §4.4, which decides the exit code.

Standard library only (see papeer/cli/__init__.py).
"""
from __future__ import annotations

from dataclasses import dataclass
import http.client
import json
from typing import Any, Mapping, Protocol
import urllib.error
import urllib.parse
import urllib.request

# The `code` of the 503 a sidecar that is leaving answers with (sidecar/lifecycle/instance.py CLOSING_CODE).
CLOSING_CODE = "sidecar_closing"
DEFAULT_TIMEOUT = 30.0
# Cap on what is read of an answer: the biggest is a note with its images.
MAX_BODY = 512 * 1024 * 1024

EXIT_CODES = {
    "internal": 1,
    "usage": 2, "ambiguous-id": 2, "library-required": 2,
    "no-sidecar": 3,
    "not-found": 4,
    "conflict": 5, "conflict-unresolved": 5, "translation-would-lose": 5,
    "sync-incomplete": 6,
    "ai-not-configured": 7, "ai-failed": 7,
    "drive-unavailable": 8, "drive-login-required": 8,
    "interrupted": 130,
}
# The code of a failure that has none of its own: from the exit code, or from the sidecar's HTTP status.
_EXIT_DEFAULTS = {2: "usage", 3: "no-sidecar", 130: "interrupted"}
_STATUS_DEFAULTS = {400: "usage", 401: "no-sidecar", 404: "not-found", 409: "conflict", 422: "usage"}
# Codes of the sidecar's other errors that stand for one of the above.
_SAME_AS = {"summary_scope_required": "usage", CLOSING_CODE: "no-sidecar"}


class CliError(Exception):
    """A failure to tell the user, with its code and the exit code of the command."""

    def __init__(self, message: str, exit_code: int | None = None, code: str | None = None, *,
                 hint: str | None = None, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code or _EXIT_DEFAULTS.get(exit_code or 1, "internal")
        self.exit_code = exit_code if exit_code is not None else EXIT_CODES.get(self.code, 1)
        self.hint = hint
        self.details = details


class ConnectionLost(CliError):
    """Nothing answered: refused, reset, timed out, or not HTTP at all. `sent` False: the request certainly
    did not arrive."""

    def __init__(self, reason: str, sent: bool = True) -> None:
        super().__init__(f"sidecar に接続できません（{reason}）。", code="no-sidecar")
        self.reason = reason
        self.sent = sent


class ApiError(CliError):
    """The sidecar answered with a failure ({"detail", "code", "hint"?, "details"?}, sidecar/errors.py).
    `raw_code` is its own code, `code` the one of §4.4 that stands for it."""

    def __init__(self, status: int, detail: str, code: str | None = None, *, hint: str | None = None,
                 details: dict[str, Any] | None = None) -> None:
        public = code if code in EXIT_CODES else _SAME_AS.get(code or "") or _STATUS_DEFAULTS.get(status, "internal")
        if code == "summary_scope_required":
            hint = hint or "--pages か --full を付けてください。"
        super().__init__(detail, code=public, hint=hint, details=details)
        self.status = status
        self.detail = detail
        self.raw_code = code


def error_from_reply(status: int, body: bytes) -> ApiError:
    """The ApiError for a failed answer: the repo's {"detail", "code"} body, FastAPI's 422 list, or plain text."""
    detail = f"HTTP {status}"
    code = hint = details = None
    try:
        data = json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        text = body.decode("utf-8", "replace").strip()
        return ApiError(status, f"{detail}: {text[:200]}" if text else detail)
    if isinstance(data, dict):
        value = data.get("detail")
        if isinstance(value, str) and value:
            detail = value
        elif isinstance(value, list):
            parts = []
            for item in value:
                if isinstance(item, dict) and isinstance(item.get("msg"), str):
                    where = ".".join(str(part) for part in item.get("loc", []) if part != "body")
                    parts.append(f"{where}: {item['msg']}" if where else item["msg"])
            if parts:
                detail = "入力が正しくありません（" + "; ".join(parts) + "）"
        code = data.get("code") if isinstance(data.get("code"), str) else None
        hint = data.get("hint") if isinstance(data.get("hint"), str) else None
        details = data.get("details") if isinstance(data.get("details"), dict) else None
    if status == 401:
        detail = "sidecar の認証に失敗しました（--token か PAPEER_TOKEN を確かめてください）。"
    elif status == 403:
        detail = f"この操作は許可されていません（{detail}）。"
    return ApiError(status, detail, code, hint=hint, details=details)


@dataclass
class Reply:
    status: int
    body: bytes

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8")) if self.body else None


class Transport(Protocol):
    def request(self, method: str, path: str, *, body: Any = None, query: Mapping[str, str] | None = None,
                timeout: float = DEFAULT_TIMEOUT) -> Reply:
        """Send one request; ConnectionLost when nothing answered. An HTTP failure is a Reply, not an error."""
        ...


class UrllibTransport:
    """The real transport: urllib to one sidecar, never through a proxy (the token must not go to one)."""

    def __init__(self, base_url: str, token: str | None = None) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(self, method: str, path: str, *, body: Any = None, query: Mapping[str, str] | None = None,
                timeout: float = DEFAULT_TIMEOUT) -> Reply:
        url = self.base_url + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        pdf = isinstance(body, bytes)
        data = body if pdf or body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers = {"Accept": "application/pdf" if path.endswith("/translated.pdf") else "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/pdf" if pdf else "application/json"
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self.opener.open(request, timeout=timeout) as response:
                return Reply(response.status, response.read(MAX_BODY))
        except urllib.error.HTTPError as error:  # Before OSError: it is one.
            with error:
                return Reply(error.code, error.read(MAX_BODY))
        except (OSError, http.client.HTTPException) as error:
            reason = getattr(error, "reason", None) or error
            raise ConnectionLost(str(reason) or type(error).__name__,
                                 sent=not isinstance(reason, ConnectionRefusedError)) from None


@dataclass(frozen=True)
class Target:
    """Which sidecar a session talks to (what its /api/instance said, or what the user gave)."""
    base_url: str
    token: str | None = None
    pid: int | None = None
    port: int | None = None
    launcher: str | None = None  # "app" | "dev" | "cli"
    version: str | None = None
    data_dir: str | None = None
    spawned: bool = False  # Started by this very command.


class Reconnector(Protocol):
    """What a session asks to find the sidecar again (papeer/cli/connect.py Connector)."""

    def alive(self, target: Target) -> bool:
        """Whether the sidecar `target` describes is still the one serving the library."""
        ...

    def connect(self, patience: float = 0.0) -> "Session":
        """A session to whichever sidecar serves the library now (starting one unless told not to);
        `patience` seconds of looking for another's before starting one."""
        ...


class Session:
    """A connection to one sidecar, returning JSON or a translated PDF."""

    def __init__(self, transport: Transport, target: Target | None = None, connector: Reconnector | None = None) -> None:
        self.transport = transport
        self.target = target or Target(base_url="")
        self.connector = connector

    # --- Requests ---

    def _once(self, method: str, path: str, body: Any, query: Mapping[str, str] | None, timeout: float) -> Any:
        reply = self.transport.request(method, path, body=body, query=query, timeout=timeout)
        if reply.status >= 400:
            raise error_from_reply(reply.status, reply.body)
        if path.endswith("/translated.pdf"):
            return reply.body
        try:
            return reply.json()
        except ValueError:
            raise ApiError(reply.status, "sidecar の応答を読めませんでした。") from None

    def request(self, method: str, path: str, *, body: Any = None, query: Mapping[str, str] | None = None,
                timeout: float = DEFAULT_TIMEOUT, reconnect: bool = True, idempotent: bool = True) -> Any:
        """The decoded answer. When the sidecar has gone (nothing answers and it no longer checks out, or
        it answered 503 sidecar_closing) and `reconnect`: connect again and send the request once more.

        A request that reached a sidecar that then died may have been done. `idempotent` False is for one
        that must not be done twice (note append, delete): it is sent again only when it cannot have arrived
        (the connection was refused, or the sidecar answered that it is leaving).
        """
        try:
            return self._once(method, path, body, query, timeout)
        except ConnectionLost as error:
            if not idempotent and error.sent:
                error.hint = "実行された可能性があります。読み取りコマンドで結果を確かめてから、やり直してください。"
                raise
            if not reconnect or self.connector is None or not self.gone() or not self.reconnect():
                raise
        except ApiError as error:
            if error.raw_code != CLOSING_CODE or not reconnect or self.connector is None or not self.reconnect():
                raise
        return self._once(method, path, body, query, timeout)

    def get(self, path: str, **kwargs: Any) -> Any:
        return self.request("GET", path, **kwargs)

    def post(self, path: str, body: Any = None, **kwargs: Any) -> Any:
        return self.request("POST", path, body=body if body is not None else {}, **kwargs)

    # --- The sidecar going away ---

    def gone(self) -> bool:
        """Whether the sidecar of this session is certainly gone (or another one serves the library now).

        False when that cannot be told (a `--url` session has no discovery file to ask).
        """
        return self.connector is not None and not self.connector.alive(self.target)

    def reconnect(self, patience: float = 0.0) -> bool:
        """Take the connection of whichever sidecar serves the library now; False when there is none."""
        if self.connector is None:
            return False
        try:
            fresh = self.connector.connect(patience)
        except CliError:
            return False
        self.transport, self.target = fresh.transport, fresh.target
        return True
