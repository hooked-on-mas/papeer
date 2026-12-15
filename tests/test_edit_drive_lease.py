"""Account/generation boundaries use fake HTTP and disposable credentials only."""
import io
import json
import threading
import time
from urllib.error import HTTPError

import pytest

from papeer.core import cloud_drive_auth as auth, drive_client
from papeer.core.edit_drive import DriveEditStorage


def _credentials(tmp_path, token):
    """Saved credentials the way capture_provider_access_token reads them (fresh, so no refresh request)."""
    (tmp_path / "credentials").write_bytes(json.dumps({
        "access_token": token, "refresh_token": "fixture-refresh", "client_id": "fixture-client",
        "expires_at": time.time() + 3600}).encode())


@pytest.fixture
def remote(monkeypatch, tmp_path):
    # Drive takes its token from capture_provider_access_token(generation), which reads the saved credentials
    # under the generation guard (a disconnect deletes them). Only the Windows DPAPI wrapper is replaced.
    monkeypatch.setattr(auth, "_path", lambda: tmp_path / "credentials")
    monkeypatch.setattr(auth, "_protect", lambda data, *, decrypt=False: data)
    monkeypatch.setattr(auth, "_credential_cache", None)
    monkeypatch.setattr(auth, "_attempt", None)
    monkeypatch.setattr(auth, "_generation", "fixture-generation")
    _credentials(tmp_path, "fixture-A")
    calls = []

    def request(request, timeout):
        calls.append(request)
        return io.BytesIO(json.dumps({"user": {"permissionId": "A"}}).encode())

    monkeypatch.setattr(drive_client, "urlopen", request)
    return calls


def test_account_mismatch_and_forged_or_stale_lease_never_send_payload(remote):
    scope = {"accountId": "B", "libraryId": "library", "epoch": "epoch"}
    with pytest.raises(ValueError, match="account-mismatch"):
        DriveEditStorage(scope, "shared-folder")
    assert len(remote) == 1 and remote[0].data is None
    bound = drive_client.Drive().bind_account("A")
    with pytest.raises(ValueError, match="auth-lease"):
        drive_client.Drive(account_id="B", lease_id=bound.lease_id)
    auth.disconnect()
    with pytest.raises(ValueError, match="auth-changed"):
        drive_client.Drive(account_id="A", lease_id=bound.lease_id)
    with pytest.raises(ValueError, match="auth-changed"):
        bound.json(drive_client.API, method="POST", value={"private": "A"})
    assert len(remote) == 2


def test_change_between_resumable_chunks_does_not_use_new_token(remote, monkeypatch, tmp_path):
    drive = drive_client.Drive().bind_account("A")
    path = tmp_path / "payload"
    path.write_bytes(b"x" * (8 * 1024 * 1024 + 1))

    class Response(io.BytesIO):
        headers = {"Location": "https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture"}

    monkeypatch.setattr(drive, "request", lambda *a, **kw: Response())
    sent = []

    def chunk(request, timeout):
        sent.append(request.get_header("Authorization"))
        auth.disconnect()
        _credentials(tmp_path, "fixture-B")  # Another account connects between chunks.
        raise HTTPError(request.full_url, 308, "continue", {"Range": f"bytes=0-{len(request.data)-1}"}, None)

    monkeypatch.setattr(drive_client, "urlopen", chunk)
    with pytest.raises(ValueError, match="auth-changed"):
        drive.upload(path, {}, threading.Event())
    assert sent == ["Bearer fixture-A"]


def test_response_after_auth_invalidation_is_not_accepted(remote, monkeypatch):
    drive = drive_client.Drive().bind_account("A")

    def response(request, timeout):
        auth.disconnect()
        return io.BytesIO(b'{"private":"old"}')

    monkeypatch.setattr(drive_client, "urlopen", response)
    with pytest.raises(ValueError, match="auth-changed"):
        drive.json(drive_client.API)


def test_disconnect_drains_request_body_before_changing_credentials(remote, monkeypatch):
    drive = drive_client.Drive().bind_account("A")
    started, release, changed = threading.Event(), threading.Event(), threading.Event()

    class Response(io.BytesIO):
        def read(self, *args):
            started.set()
            assert release.wait(3)
            assert not changed.is_set()
            return super().read(*args)

    monkeypatch.setattr(drive_client, "urlopen", lambda *a, **kw: Response(b'{}'))
    failures = []
    def read():
        try:
            drive.json(drive_client.API)
        except ValueError as exc:
            failures.append(str(exc))
    reader = threading.Thread(target=read)
    switch = threading.Thread(target=lambda: (auth.disconnect(), changed.set()))
    reader.start()
    assert started.wait(3)
    switch.start()
    assert not changed.wait(.05)
    release.set()
    reader.join(3)
    switch.join(3)
    assert changed.is_set() and not reader.is_alive() and not switch.is_alive()
    assert failures == ["drive-auth-changed"]


def test_drive_list_paginates(monkeypatch):
    drive = drive_client.Drive()
    urls = []
    def response(url):
        urls.append(url)
        return {"files": [{"id": "b"}]} if "pageToken=next" in url else {"files": [{"id": "a"}], "nextPageToken": "next"}
    monkeypatch.setattr(drive, "json", response)
    assert drive.list("'folder' in parents") == [{"id": "a"}, {"id": "b"}]
    assert len(urls) == 2


@pytest.mark.parametrize("size", [0, 20, 8 * 1024 * 1024 + 1])
def test_resumable_upload_accepts_308_and_sends_all_bytes(tmp_path, monkeypatch, size):
    path = tmp_path / "payload"
    path.write_bytes(b"x" * size)
    drive = drive_client.Drive()
    class Response(io.BytesIO):
        headers = {"Location": "https://www.googleapis.com/upload/drive/v3/files?upload_id=test"}
    monkeypatch.setattr(drive, "request", lambda *_a, **_kw: Response())
    def capture(expected):
        assert expected == drive.generation
        from papeer.core import device_authority
        with pytest.raises(device_authority.DeviceWriterUnavailable):
            device_authority.assert_writer()
        # The capture seam must run before the credential guard too: a second
        # thread can take the actual same-generation guard while capture runs.
        entered = threading.Event()
        def check_guard():
            with auth.transfer_guard(expected):
                entered.set()
        worker = threading.Thread(target=check_guard)
        worker.start(); worker.join(2)
        assert not worker.is_alive() and entered.is_set()
        return 'test'
    monkeypatch.setattr(auth, 'capture_provider_access_token', capture)
    chunks = []
    def upload(request, timeout):
        chunks.append(request.data)
        if sum(map(len, chunks)) < size:
            raise HTTPError(request.full_url, 308, "Resume Incomplete", {"Range": f"bytes=0-{len(request.data) - 1}"}, None)
        return Response(b'{"id":"complete"}')
    monkeypatch.setattr(drive_client, "urlopen", upload)
    assert drive.upload(path, {"name": "payload"}, threading.Event()) == "complete"
    assert b"".join(chunks) == path.read_bytes()
