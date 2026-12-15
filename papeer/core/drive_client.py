"""Authenticated Google Drive HTTP client, bound to one credential generation."""
from __future__ import annotations

from contextlib import contextmanager
import json
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlparse
from urllib.request import Request, urlopen

from papeer.core import cloud_drive_auth
from papeer.providers import check_cancel

API = "https://www.googleapis.com/drive/v3/files"
UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"


class Drive:
    def __init__(self, *, account_id=None, lease_id=None):
        self.generation = (cloud_drive_auth.lease_generation(account_id, lease_id) if lease_id is not None
                           else cloud_drive_auth.generation())

    def bind_account(self, account_id):
        value = self.json(API.removesuffix("/files") + "/about?fields=user(permissionId)")
        if value.get("user", {}).get("permissionId") != account_id:
            raise ValueError("drive-account-mismatch")
        self.lease_id = cloud_drive_auth.transfer_lease(account_id, self.generation)
        return self

    def assert_current(self):
        with cloud_drive_auth.transfer_guard(self.generation):
            pass

    @contextmanager
    def request(self, url: str, *, method: str = "GET", data: bytes | None = None, headers: dict | None = None):
        token = cloud_drive_auth.capture_provider_access_token(self.generation)
        with cloud_drive_auth.transfer_guard(self.generation):
            request = Request(url, method=method, data=data,
                              headers={"Authorization": "Bearer " + token, **(headers or {})})
            try:
                with urlopen(request, timeout=60) as response:
                    yield response
            except (HTTPError, URLError, TimeoutError) as exc:
                code = exc.code if isinstance(exc, HTTPError) else "通信"
                raise ValueError(f"Google Driveへの転送に失敗しました（{code}）。接続・空き容量を確認して再試行してください。") from exc

    def json(self, url: str, *, method: str = "GET", value: dict | None = None) -> dict:
        with self.request(url, method=method, data=json.dumps(value).encode() if value is not None else None,
                          headers={"Content-Type": "application/json"}) as response:
            return json.load(response)

    def list(self, query: str) -> list[dict]:
        files, token = [], None
        while True:
            params = {"q": query + " and trashed = false", "fields": "nextPageToken,files(id,name,size,sha256Checksum,version,properties)", "pageSize": "1000"}
            if token:
                params["pageToken"] = token
            result = self.json(API + "?" + urlencode(params))
            files.extend(result.get("files", []))
            token = result.get("nextPageToken")
            if not token:
                return files

    def upload(self, path: Path, metadata: dict, cancel, file_id: str | None = None) -> str:
        """Bounded-memory resumable upload. An interrupted attempt is retried on the next publish."""
        size = path.stat().st_size
        url = UPLOAD + ("/" + file_id if file_id else "") + "?uploadType=resumable&fields=id"
        with self.request(url, method="PATCH" if file_id else "POST", data=json.dumps(metadata).encode(),
                          headers={"Content-Type": "application/json", "X-Upload-Content-Length": str(size),
                                   "X-Upload-Content-Type": "application/octet-stream"}) as response:
            location = response.headers["Location"]
        # Never send the bearer token to a host supplied by an unexpected redirect/session response.
        parsed = urlparse(location)
        if parsed.scheme != "https" or parsed.hostname != "www.googleapis.com":
            raise ValueError("Google Driveのアップロード先が不正です。")
        with path.open("rb") as stream:
            offset = 0
            while True:
                check_cancel(cancel)
                chunk = stream.read(8 * 1024 * 1024)
                end = offset + len(chunk)
                headers = {"Content-Length": str(len(chunk)), "Content-Type": "application/octet-stream",
                           "Content-Range": f"bytes {offset}-{end - 1}/{size}" if size else "bytes */0"}
                # urllib regards 308 as HTTPError; it is the normal intermediate upload response.
                try:
                    token = cloud_drive_auth.capture_provider_access_token(self.generation)
                    with cloud_drive_auth.transfer_guard(self.generation):
                        request = Request(location, data=chunk, method="PUT", headers={
                            "Authorization": "Bearer " + token, **headers})
                        with urlopen(request, timeout=60) as response:
                            result = json.load(response)["id"]
                        return result
                except HTTPError as exc:
                    if exc.code != 308:
                        raise ValueError(f"Google Driveへの転送に失敗しました（{exc.code}）。再試行してください。") from exc
                    acknowledged = exc.headers.get("Range", "")
                    if acknowledged != f"bytes=0-{end - 1}" or end >= size:
                        raise ValueError("Google Driveがファイル全体を受信できませんでした。再試行してください。") from exc
                except (URLError, TimeoutError) as exc:
                    raise ValueError("Google Driveへの通信が中断しました。再試行してください。") from exc
                offset = end
