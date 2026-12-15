"""Isolated native edit API process for restart/HTTP-loss acceptance tests."""
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import time

# Startup timing observation only (PAPEER_COMPOSITION_STARTUP_TIMING=1): one stderr line per step; never changes the startup order.
_TIMING = os.environ.get("PAPEER_COMPOSITION_STARTUP_TIMING") == "1"


def _mark(step: str) -> None:
    if _TIMING:
        print("composition-sidecar-timing: " + json.dumps({"step": step, "epochMs": round(time.time() * 1000, 1)}), file=sys.stderr, flush=True)


_mark("entry")
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
database, token = Path(sys.argv[1]).resolve(), sys.argv[2]
if sys.argv[3] != "provider-composition":
    raise ValueError("unknown-fixture-mode")
temporary = Path(tempfile.gettempdir()).resolve()
scope_root = next((parent for parent in (database.parent, *database.parent.parents)
                   if parent.parent == temporary and parent.name.startswith("papeer-intent-http-")), None)
if scope_root is None:
    raise ValueError("not-an-isolated-fixture-directory")
os.environ["PAPEER_TOKEN"] = token
os.environ["PAPEER_HOME"] = str(scope_root)
from papeer.infra import paths
_mark("papeer-paths-imported")
device_root = Path(sys.argv[5]).resolve()
if not device_root.is_relative_to(scope_root):
    raise ValueError("not-an-isolated-device-fixture")
paths.device_directory = lambda: device_root

# This selected canonical root is fresh. The legacy sentinel belongs to a
# different, unselected directory and is never offered to bootstrap.
if database.exists():
    raise ValueError("provider-composition-selected-root-must-be-fresh")
device_root.mkdir(parents=True, exist_ok=True)
config = scope_root / "synthetic-desktop-oauth.json"
config.write_text(json.dumps({"client_id": "composition-fixture.apps.googleusercontent.com"}), encoding="utf8")
os.environ["PAPEER_GOOGLE_OAUTH_CONFIG_FILE"] = str(config)
_mark("provider-install-start")
from provider.compositionGoogleBoundary import install
provider_evidence = install(sys.argv[4], token)
_mark("provider-install-done")

from fastapi import Depends, Header, HTTPException
import uvicorn
_mark("sidecar-app-import-start")
from sidecar.app import app
_mark("sidecar-app-import-done")
if os.environ.get('PAPEER_COMPOSITION_STARTUP_DIAGNOSTICS') == '1':
    from provider.compositionGoogleBoundary import install_native_timings
    install_native_timings()
from sidecar import deps


def verify_fixture(authorization: str | None = Header(default=None)):
    if authorization != "Bearer " + token:
        raise HTTPException(401, "fixture-token")


@asynccontextmanager
async def isolated_lifespan(_app):
    yield  # No startup AI/jobs or cleanup; requests use the temporary fixture library.


paths.database_path = lambda: database
paths.library_directory = lambda: database.parent
deps.get_library_dir = lambda: database.parent
deps.get_canonical_storage_path = lambda: database
app.dependency_overrides[deps.verify_token] = verify_fixture
app.router.lifespan_context = isolated_lifespan


@app.get("/composition/auth-evidence", dependencies=[Depends(verify_fixture)])
def composition_auth_evidence():
    return provider_evidence()


sock = socket.socket()
sock.bind(("127.0.0.1", 0))
_mark("before-port-line")
print(json.dumps({"port": sock.getsockname()[1]}), flush=True)
_mark("before-uvicorn-run")
uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False)).run(sockets=[sock])
