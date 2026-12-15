"""papeer-cli against a real headless sidecar, for tests/test_cli.py.

The CLI runs in this process (main(), its output captured), starts a headless `python -m sidecar` as it does
for a user, in a temporary PAPEER_HOME. The library is made over the sidecar's own bootstrap routes, and its AI
connection is the stand-in server of tools/e2e_stub_ai.py, so nothing leaves the PC.
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
import io
import json
import os
from pathlib import Path
import signal
import threading
from http.server import ThreadingHTTPServer
from typing import Any
import urllib.request

from _isolation import point_pc_folders
from papeer.cli.main import main
from papeer.cli.output import Output
from papeer.infra import instance as discovery
from papeer.store.edits.datasets import checkpoint_hash
from tools.e2e_stub_ai import StubState, make_handler

FIXTURE = json.loads((Path(__file__).parent / "fixtures/canonical-bootstrap.json").read_text(encoding="utf-8"))
LIBRARY_TITLE = "テスト用"
STUB_MODEL = "papeer-cli-stub"
# Variables that would send the CLI to another sidecar, or the sidecar to a real AI.
FOREIGN = ("PAPEER_CLI_URL", "PAPERDESK_CLI_URL", "PAPEER_TOKEN", "PAPERDESK_TOKEN", "PAPEER_CLI_JSON",
           "PAPERDESK_CLI_JSON", "PAPEER_API_KEY", "PAPERDESK_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY",
           "PAPEER_DATA_DIR", "PAPERDESK_DATA_DIR")


@dataclass
class Result:
    code: int
    stdout: str
    stderr: str

    @property
    def json(self) -> Any:
        return json.loads(self.stdout)

    @property
    def data(self) -> Any:
        body = self.json
        assert body["ok"] is True, body
        return body["data"]

    @property
    def error(self) -> dict[str, Any]:
        body = self.json
        assert body["ok"] is False, body
        return body["error"]


class Harness:
    def __init__(self, tmp_path: Path, monkeypatch) -> None:
        self.home = tmp_path / "home"
        point_pc_folders(monkeypatch.setenv, self.home)
        for name in FOREIGN:
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")  # The sidecar's requests to the stand-in AI.
        self.state = StubState()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.state))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.ai_url = f"http://127.0.0.1:{self.server.server_address[1]}/v1"
        self.library = ""

    @property
    def data_dir(self) -> Path:
        return self.home / "library"

    def run(self, *args: str, stdin: str | bytes | None = None, json_mode: bool = True, idle: float = 120.0) -> Result:
        """One command, as `papeer-cli --json <args>` (the sidecar it needs is started on the first one)."""
        if isinstance(stdin, str):
            stdin = stdin.encode("utf-8")
        stdout, stderr = io.StringIO(), io.StringIO()
        out = Output(stdout, stderr, io.TextIOWrapper(io.BytesIO(stdin or b""), encoding="utf-8"))
        code = main([*(["--json"] if json_mode else []), "--idle", str(idle), *args], out=out)
        return Result(code, stdout.getvalue(), stderr.getvalue())

    def ok(self, *args: str, **kwargs: Any) -> Any:
        """The data of a command that must succeed."""
        result = self.run(*args, **kwargs)
        assert result.code == 0, (args, result.stdout, result.stderr)
        return result.data

    # --- the sidecar ---

    def sidecar(self) -> tuple[str, str]:
        """(base URL, token) of the sidecar the CLI started."""
        info = discovery.read_instance(self.data_dir.resolve())
        assert info is not None, "no sidecar is running"
        return f"http://127.0.0.1:{info.port}", info.token

    def call(self, method: str, path: str, body: Any = None, headers: dict[str, str] | None = None) -> Any:
        base, token = self.sidecar()
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = urllib.request.Request(base + path, data=data, method=method, headers={
            "Authorization": "Bearer " + token, "Content-Type": "application/json", **(headers or {})})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=60) as response:
            return json.loads(response.read())

    def start(self) -> "Harness":
        """Start the sidecar, make the local library, and point its AI connection at the stand-in server."""
        assert self.run("status").code == 0
        self.create_library()
        self.call("PUT", "/api/settings", {
            "provider": "api", "model": STUB_MODEL, "translation_concurrency": 1,
            "provider_options": {"api": {"base_url": self.ai_url, "model": STUB_MODEL}}})
        self.library = self.ok("library", "list")[0]["id"]
        return self

    def create_library(self) -> None:
        """What the app does on first start: provision, a peer, and the initialization of an empty library."""
        root = "/api/edits/bootstrap"
        lease = self.call("POST", root + "/local-context/provision", {})["leaseId"]
        headers = {"X-Papeer-Host-Lease": lease}
        peer = self.call("POST", root + "/peer", {}, headers)
        profile = deepcopy(FIXTURE["profile"])
        profile.pop("origin")
        profile.pop("initialization")
        profile["identity"]["accountId"] = peer["accountId"]
        profile["title"] = LIBRARY_TITLE
        library = profile["identity"]["libraryId"]
        scope = {**profile["identity"], "epoch": FIXTURE["epoch"]}
        checkpoint = {"version": 1, "libraryId": library, "roots": [{
            "kind": "library", "id": library, "version": FIXTURE["rootVersion"], "items": [], "folders": [],
            "links": [], "deletions": []}], "edits": []}
        manifest = {"version": 1, "id": FIXTURE["manifestId"], "scope": scope,
                    "checkpointSha256": checkpoint_hash(checkpoint), "resources": []}
        control = {"version": 1, "id": FIXTURE["requestId"], "identity": profile["identity"], "epochs": [FIXTURE["epoch"]],
                   "active": manifest, "transition": {
                       "id": FIXTURE["requestId"], "mode": "initialize", "source": None, "phase": "activated",
                       "publication": {"manifest": manifest, "checkpoint": checkpoint,
                                       "checkpointObjectId": FIXTURE["checkpointObjectId"]}}}
        request = {"expectedPeerId": peer["peerId"], "profile": profile, "control": control}
        assert self.call("POST", root + "/initialization/prepare", {"request": request}, headers)["status"] == "pending"
        done = self.call("POST", root + "/initialization/execute", {"requestId": control["id"]}, headers)
        assert done["status"] == "accepted", done

    def stop(self) -> None:
        """End the sidecar the CLI started (`server stop`; its process, found by the discovery file, if that fails)."""
        try:
            stopped = self.run("--no-spawn", "server", "stop")
            info = discovery.read_instance(self.data_dir.resolve())
            if stopped.code != 0 and info is not None and discovery.holder_alive_hint(info):
                try:
                    os.kill(info.pid, signal.SIGTERM)  # Windows: TerminateProcess.
                except OSError:
                    pass
        finally:
            self.server.shutdown()
            self.server.server_close()
