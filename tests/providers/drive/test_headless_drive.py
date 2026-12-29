"""A sidecar the CLI started writes and syncs a Drive library by itself (docs/restructure-cli.md §4.1, §4.9, §4.10).

Real authority, hub, replication and SQLite, the fixed Google host over the fake HTTP of test_provider_verifier.py,
and the sidecar's own routes (/api/commands/*) through TestClient. No call leaves the PC.
"""
from pathlib import Path
import threading
from urllib.error import URLError
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from test_provider_data_plane import context, google_http  # noqa: F401 - pytest fixtures
from test_provider_received_state import _chain, _writes
from papeer.drive import auth, data_plane, transport
from sidecar import deps
from sidecar.app import app
from sidecar.host import commands_host
from sidecar.lifecycle import instance
from sidecar.provider import headless, sync_jobs
from sidecar.provider.hub import NativeProviderHub
from sidecar.routes import provider_owner

SAMPLE_PDF = Path(__file__).resolve().parents[2] / "fixtures" / "sample.pdf"
BEARER = "Bearer synthetic-owner-token"
HEADERS = {"Authorization": BEARER}


class Drive:
    """What a test works with: the client of the sidecar's routes, the fake Drive, and the hub."""

    def __init__(self, client, hub, owner, plan, put, http, reconnects):
        self.client, self.hub, self.owner, self.plan, self.put, self.http = client, hub, owner, plan, put, http
        self.reconnects = reconnects
        self.scope = plan["binding"]["scope"]
        self.library = self.scope["libraryId"]
        self.earlier = {job.job_id for job in deps.job_manager.get_jobs()}  # the process-wide manager keeps old jobs

    def post(self, route, **body):
        return self.client.post("/api/commands/" + route, json=body, headers=HEADERS)

    def state(self):
        """(heads, folder titles, number of records still to send) as the library is now (read offline)."""
        with commands_host.reading(BEARER, None) as (library, repository):
            heads, states = repository.read_current([library["id"]])[library["id"]]
            return heads, {folder["title"] for folder in states[0]["folders"]}, len(repository.pending_records())

    def wait_jobs(self):
        assert deps.job_manager.wait_idle(60)
        return [job for job in deps.job_manager.get_jobs() if job.kind == "sync" and job.job_id not in self.earlier]

    def other_device(self, count=1):
        """`count` edits made by another device (they are on Drive; this PC does not have them)."""
        head = self.state()[0][0]
        batches = _chain(self.plan, head, count)
        for index, batch in enumerate(batches):
            self.put("their-%d-%s" % (index, batch["id"][:8]), {"kind": "edit-record", "record": {"batch": batch}})
        return batches

    def open_in_window(self):
        """What a window does: the owner's replication of the library, in the hub."""
        registry, authorization, lease = self.owner._registry, self.owner._authorization, self.owner._lease_id
        token = self.hub._operations.capture_owner(authorization, lease)
        admission, _ = registry.admit_provider(authorization, lease, self.owner, self.scope)
        opened = self.hub.open_replication(authorization, lease, token, admission)
        return lease, token, opened["replicationId"]


@pytest.fixture
def drive(context, monkeypatch):  # noqa: F811 - pytest fixture injection
    host, owner, plan, admit, put, http = context
    admit()
    registry = owner._registry
    monkeypatch.setattr(commands_host, "authority", registry)
    hub = NativeProviderHub(registry, host)
    reconnects = []
    original = hub.reconnect_saved
    monkeypatch.setattr(hub, "reconnect_saved", lambda authorization: reconnects.append(1) or original(authorization))
    with TestClient(app) as client:
        monkeypatch.setattr(provider_owner, "_hub", hub)
        monkeypatch.setattr(headless, "_instances", {})
        monkeypatch.setattr(instance, "launcher", lambda: "cli")
        try:
            yield Drive(client, hub, owner, plan, put, http, reconnects)
        finally:
            deps.job_manager.wait_idle(30)


def test_a_headless_write_receives_first_builds_on_it_and_a_background_job_sends_it(drive):
    theirs = drive.other_device(1)[0]
    answered = drive.post("add", paths=[str(SAMPLE_PDF)])
    assert answered.status_code == 200, answered.text
    body = answered.json()
    assert body["data"][0]["status"] == "added"
    assert body["sync"] == {"state": "pending", "pending": 1, "library": drive.library}  # one publication, its PDF beside it
    heads, folders, pending = drive.state()
    assert len(heads) == 1 and heads != [theirs["id"]] and pending == 1  # their edit came in first: one head, built on it
    jobs = drive.wait_jobs()
    assert [job.status for job in jobs] == ["succeeded"] and jobs[0].result.complete and jobs[0].result.uploaded == 2  # the PDF and the item
    assert drive.state()[2] == 0 and drive.reconnects == [1]
    assert any(entry[0] in ("POST", "PUT") for entry in drive.http["requests"])  # sent only after the write


def test_a_write_after_the_list_was_changed_elsewhere_does_not_fork_it(drive):
    first = drive.post("folder/create", path="一つ目")
    assert first.status_code == 200
    drive.wait_jobs()
    drive.other_device(2)  # another device changed the list in the meantime
    second = drive.post("folder/create", path="二つ目")
    assert second.status_code == 200, second.text
    drive.wait_jobs()
    heads, folders, pending = drive.state()
    assert len(heads) == 1 and {"一つ目", "二つ目"} <= folders and pending == 0
    assert len(folders) == 4  # their two edits are in it too


def test_the_connection_is_made_once_and_a_lost_login_is_made_again(drive):
    for title in ("a", "b"):
        assert drive.post("folder/create", path=title).status_code == 200
    drive.wait_jobs()
    assert drive.reconnects == [1]  # one reconnect_saved for the sidecar
    assert len(drive.hub._replications) == 1
    drive.hub._host._invalidate()  # the login changed under it
    assert drive.post("folder/create", path="c").status_code == 200
    drive.wait_jobs()
    assert drive.reconnects == [1, 1] and drive.state()[1] >= {"a", "b", "c"} and drive.state()[2] == 0


def test_no_saved_login_or_no_network_writes_nothing(drive, monkeypatch):
    before = drive.state()
    monkeypatch.setattr(auth, "status", lambda: {"connected": False, "connecting": False, "auth_error": None})
    refused = drive.post("folder/create", path="x")
    assert refused.status_code == 409 and refused.json()["code"] == "drive-login-required" and refused.json()["hint"]
    assert drive.state() == before and drive.reconnects == [1]
    monkeypatch.setattr(auth, "status", lambda: {"connected": True, "connecting": False, "auth_error": None})

    def offline(request, timeout):
        raise URLError("no network")
    monkeypatch.setattr(transport, "_open", offline)
    refused = drive.post("add", paths=[str(SAMPLE_PDF)])
    assert refused.status_code == 409 and refused.json()["code"] == "drive-unavailable"
    assert drive.state() == before


def test_a_receive_that_fails_or_does_not_finish_writes_nothing(drive, monkeypatch):
    drive.other_device(3)
    before = drive.state()
    open_http = transport._open

    def no_listing(request, timeout):
        if request.method == "GET" and request.full_url.split("?")[0].endswith("/files"):
            raise URLError("the listing is lost")
        return open_http(request, timeout)
    monkeypatch.setattr(transport, "_open", no_listing)
    refused = drive.post("folder/create", path="x")
    assert refused.status_code == 409 and refused.json()["code"] == "drive-unavailable"
    assert drive.state() == before
    monkeypatch.setattr(transport, "_open", open_http)
    monkeypatch.setattr(commands_host, "RECEIVE_TIMEOUT", 0)  # the receive does not get to the end
    refused = drive.post("folder/create", path="x")
    assert refused.status_code == 409 and refused.json()["code"] == "drive-unavailable"
    assert "sync --pull-only" in refused.json()["hint"] and drive.state() == before
    monkeypatch.setattr(commands_host, "RECEIVE_TIMEOUT", 300.0)
    assert drive.post("folder/create", path="x").status_code == 200  # the next run gets there
    assert len(drive.state()[0]) == 1


def test_with_a_window_the_command_borrows_its_replication_and_never_connects(drive, monkeypatch):
    monkeypatch.setattr(instance, "launcher", lambda: "app")
    # The window has not opened the library: no connection of our own, and nothing written.
    refused = drive.post("folder/create", path="x")
    assert refused.status_code == 409 and refused.json()["code"] == "drive-unavailable"
    assert drive.reconnects == [] and drive.state()[2] == 0
    drive.open_in_window()
    theirs = drive.other_device(1)[0]
    created = drive.post("folder/create", path="from the CLI")
    assert created.status_code == 200 and created.json()["sync"]["pending"] == 1
    heads, folders, pending = drive.state()
    assert len(heads) == 1 and heads != [theirs["id"]] and pending == 1  # received first; sent by the window, not here
    assert drive.reconnects == [] and drive.wait_jobs() == [] and _writes(drive.http) == []


def test_sync_sends_and_pull_only_sends_nothing(drive, monkeypatch):
    monkeypatch.setattr(instance, "launcher", lambda: "app")
    drive.open_in_window()
    assert drive.post("folder/create", path="x").status_code == 200  # the window would send it within seconds
    drive.other_device(2)
    started = drive.post("sync", library=None, pullOnly=True).json()["data"]
    assert started["jobId"] and started["joined"] is False and started["title"].startswith("開発")
    job = drive.wait_jobs()[0]
    assert job.status == "succeeded" and job.result.complete and job.result.read == 2 and job.result.uploaded == 0
    assert job.result.pending == 1 and _writes(drive.http) == [] and drive.state()[2] == 1
    drive.post("sync", library=drive.library)
    job = [job for job in drive.wait_jobs() if job.job_id != started["jobId"]][0]
    assert job.result.complete and job.result.pending == 0 and job.result.uploaded == 1 and drive.state()[2] == 0


def test_sync_in_a_headless_sidecar_connects_and_a_local_or_unreachable_library_is_told(drive, monkeypatch):
    started = drive.post("sync", library=None).json()["data"]
    assert started["jobId"] and drive.reconnects == [1]
    assert drive.wait_jobs()[0].result.complete
    monkeypatch.setattr(commands_host, "drive_replication", lambda *args, **kwargs: (
        {"id": "L", "title": "ローカル", "storage": "local"}, None))
    answered = drive.post("sync", library=None).json()
    assert answered["data"]["jobId"] is None and "ローカル" in answered["warnings"][0]


def test_a_sync_job_is_one_per_library_follows_a_cancel_and_keeps_the_sidecar_awake():
    gate, started = threading.Event(), threading.Event()
    calls = []

    class Slow:
        def sync(self, *, send, timeout, should_stop, on_pass):
            calls.append((send, timeout))
            started.set()
            on_pass({"read": 1, "uploaded": 2, "pending": 3})
            while not should_stop() and not gate.wait(0.01):
                pass
            return {"passes": 1, "read": 1, "applied": 1, "uploaded": 2, "pending": 0, "more": False, "complete": True,
                    "timedOut": False, "stopped": should_stop()}

    first, joined = sync_jobs.start(Slow(), "L1", send=True, timeout=600)
    assert not joined and started.wait(5)
    assert sync_jobs.start(Slow(), "L1", send=False, timeout=5) == (first, True)  # joined, not a second pass
    other, other_joined = sync_jobs.start(Slow(), "L2", send=True, timeout=600)
    assert other != first and not other_joined  # another library has its own
    job = deps.job_manager.get_job(first)
    assert job is not None and "送信 2 件" in job.message and instance._jobs_running()  # counts for the idle exit
    assert calls[0] == (True, 600) and deps.job_manager.cancel_job(other)
    gate.set()
    assert deps.job_manager.wait_idle(10)
    assert [deps.job_manager.get_job(job_id).status for job_id in (first, other)] == ["succeeded", "cancelled"]
    result = deps.job_manager.get_job(first).result
    assert result.library == "L1" and result.uploaded == 2 and result.complete
    assert sync_jobs.running_job("L1") is None


def test_the_window_can_exchange_reading_positions_with_its_library(drive, monkeypatch):
    monkeypatch.setattr(instance, "launcher", lambda: "app")
    lease, operation, replication = drive.open_in_window()
    headers = {**HEADERS, "X-Papeer-Host-Lease": lease, "X-Papeer-Provider-Operation": operation}
    path = "/api/edits/provider-owner/replication/reading"
    position = '[{"number":4}]'
    saved = drive.client.post(path, json={"replicationId": replication, "device": str(uuid4()), "payload": position}, headers=headers)
    assert saved.status_code == 200 and saved.json() == []
    read = drive.client.post(path, json={"replicationId": replication, "device": str(uuid4())}, headers=headers)
    assert read.status_code == 200 and read.json() == [position]


def test_the_windows_flush_goes_on_while_a_pass_has_more_to_receive(drive, monkeypatch):
    monkeypatch.setattr(instance, "launcher", lambda: "app")
    lease, operation, replication = drive.open_in_window()
    theirs = drive.other_device(23)
    monkeypatch.setattr(data_plane, "MAX_PULL_FILES", 7)
    headers = {**HEADERS, "X-Papeer-Host-Lease": lease, "X-Papeer-Provider-Operation": operation}
    flushed = drive.client.post("/api/edits/provider-owner/replication/flush", json={"replicationId": replication},
                                headers=headers)
    assert flushed.status_code == 200 and flushed.json()["error"] == ""
    heads, folders, _ = drive.state()
    assert heads == [theirs[-1]["id"]] and len(folders) == 23  # one request took all four passes


def test_opening_a_second_drive_library_reuses_the_connection_without_cutting_the_first(drive):
    assert drive.post("folder/create", path="one").status_code == 200
    drive.wait_jobs()
    first_rep = headless.for_hub(drive.hub).replication(drive.library)
    assert first_rep is not None and drive.reconnects == [1]

    class TwoLibrariesHub:
        def __init__(self, inner):
            self._inner = inner
            self.opened = []
            self.released = []
            self.authority = self

        def provider_request_id(self, authorization, lease, scope):
            if scope["libraryId"] == "L2":
                return "req-L2"
            return self._inner.authority.provider_request_id(authorization, lease, scope)

        def release(self, authorization, lease):
            self.released.append(lease)

        def live_admission(self, scope):
            if scope["libraryId"] == "L2" and "L2" in self.opened:
                return ("lease-1", "adm-2", "rep-2")
            return self._inner.live_admission(scope)

        def reconnect_saved(self, authorization):
            raise AssertionError("reconnect_saved must not run when opening a second library")

        def open_library(self, authorization, lease, operation, request_id):
            self.opened.append("L2")

    proxy = TwoLibrariesHub(drive.hub)
    drive_two = headless.HeadlessDrive(proxy)
    drive_two._connection = headless.for_hub(drive.hub)._connection
    drive_two._replications[drive.library] = first_rep
    assert drive_two.connect(BEARER, {"accountId": drive.scope["accountId"], "libraryId": "L2", "epoch": "e1"}) == (
        "lease-1", "adm-2", "rep-2")
    assert proxy.opened == ["L2"] and proxy.released == []
    # The first library's replication is still live and not suspended.
    assert first_rep.borrow() is not None and not first_rep._stopped.is_set()


def test_sync_job_does_not_join_pull_only_and_handles_concurrent_or_tail_writes():
    pass_one_started, allow_finish = threading.Event(), threading.Event()
    calls = []

    class Controlled:
        def sync(self, *, send, timeout, should_stop, on_pass):
            calls.append(send)
            pass_one_started.set()
            allow_finish.wait(5)
            return {"passes": 1, "read": 0, "applied": 0, "uploaded": 1 if send else 0, "pending": 0,
                    "more": False, "complete": True, "timedOut": False, "stopped": False}

    # A send=True request must never join a running send=False (--pull-only) job.
    pull_id, pull_joined = sync_jobs.start(Controlled(), "L-mode", send=False, timeout=60)
    assert not pull_joined and pass_one_started.wait(5)
    send_id, send_joined = sync_jobs.start(Controlled(), "L-mode", send=True, timeout=60)
    assert not send_joined and send_id != pull_id
    allow_finish.set()
    assert deps.job_manager.wait_idle(10)
    assert sorted(calls) == [False, True]

    # A send=True join while send=True is running triggers one more pass, and once done a caller starts fresh.
    calls.clear()
    pass_one_started.clear()
    allow_finish.clear()
    tail_ready, tail_release = threading.Event(), threading.Event()

    class TailSync:
        def sync(self, *, send, timeout, should_stop, on_pass):
            calls.append(send)
            if len(calls) == 1:
                pass_one_started.set()
                allow_finish.wait(5)
            else:
                tail_ready.set()
                tail_release.wait(5)
            return {"passes": 1, "read": 0, "applied": 0, "uploaded": 1, "pending": 0,
                    "more": False, "complete": True, "timedOut": False, "stopped": False}

    j1, joined1 = sync_jobs.start(TailSync(), "L-rerun", send=True, timeout=60)
    assert not joined1 and pass_one_started.wait(5)
    j2, joined2 = sync_jobs.start(TailSync(), "L-rerun", send=True, timeout=60)
    assert (j2, joined2) == (j1, True)
    allow_finish.set()
    assert tail_ready.wait(5)  # second pass ran inside j1 because of the concurrent send=True join
    tail_release.set()
    assert deps.job_manager.wait_idle(10)
    assert len(calls) == 2
    j3, joined3 = sync_jobs.start(TailSync(), "L-rerun", send=True, timeout=60)
    assert not joined3 and j3 != j1
    assert deps.job_manager.wait_idle(10)


def test_a_small_write_asks_drive_a_few_times_only(drive):
    """One small edit took 253 requests, 230 of them about the library file. A bound, so that they do not come back."""
    assert drive.post("folder/create", path="a").status_code == 200
    drive.wait_jobs()
    drive.http["requests"].clear()
    assert drive.post("folder/create", path="b").status_code == 200
    drive.wait_jobs()
    assert drive.state()[1] >= {"a", "b"} and drive.state()[2] == 0
    assert len(drive.http["requests"]) <= 40
