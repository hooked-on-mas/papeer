"""Tests for `maint forget-library` (`papeer/commands/maintenance.py:forget_library`)
and `/api/commands/maint/forget-library` (docs/restructure-cli.md §4.8).
"""
from copy import deepcopy
import json
import sqlite3
from uuid import uuid4

from _native_owner_api import AUTH, F, owner_api
from papeer.commands import maintenance
from papeer.infra import paths
from papeer.store import resource_files
from papeer.store.edits.datasets import checkpoint_hash
from papeer.store.model import canonical_json
from papeer.store.provider.activation import upgrade_provider_metadata
from sidecar import deps
from sidecar.host import commands_host
from sidecar.host.canonical_host import authority
from sidecar.lifecycle import instance
from sidecar.lifecycle.job_types import JobInfo, JobKind
from sidecar.routes import provider_owner
from test_commands_read import LIBRARY as SOURCE_LIB, seed as seed_source_library, uid

TARGET_LIB = uid("90000000")
TARGET_REV = uid("91000000")
DEFAULT_TITLE = "Source Library"
TARGET_TITLE = "Target Library"


def _add_target(api):
    account, epoch = api.scope["accountId"], "tgt-epoch"
    scope = {"accountId": account, "libraryId": TARGET_LIB, "epoch": epoch}
    identity = {"accountId": account, "libraryId": TARGET_LIB}
    profile = deepcopy(F["profile"])
    profile["identity"] = identity
    profile["origin"]["installedScope"] = scope
    checkpoint = {
        "version": 1, "libraryId": TARGET_LIB,
        "roots": [{"kind": "library", "id": TARGET_LIB, "version": TARGET_REV,
                   "items": [], "folders": [], "links": [], "deletions": []}],
        "edits": [],
    }
    manifest_id, request_id = str(uuid4()), str(uuid4())
    manifest = {"version": 1, "id": manifest_id, "scope": scope, "checkpointSha256": checkpoint_hash(checkpoint), "resources": []}
    control = {
        "version": 1, "id": request_id, "identity": identity, "epochs": [epoch], "active": manifest,
        "transition": {"id": request_id, "mode": "initialize", "source": None, "phase": "activated",
                       "publication": {"manifest": manifest, "checkpoint": checkpoint, "checkpointObjectId": str(uuid4())}},
    }
    key = canonical_json([account, TARGET_LIB])
    with api.connection() as db:
        db.execute("INSERT INTO canonical_profiles VALUES (?,?,?,?,?)", (key, account, TARGET_LIB, None, canonical_json(profile)))
        db.execute("INSERT INTO edit_dataset_controls VALUES (?,?,?,?,?,?)",
                   (key, canonical_json(control), epoch, None, 0, canonical_json([epoch])))
        db.execute("INSERT INTO edit_datasets VALUES (?,?,?)",
                   (canonical_json([account, TARGET_LIB, epoch]), manifest_id, canonical_json(manifest)))
        for library, title in ((SOURCE_LIB, DEFAULT_TITLE), (TARGET_LIB, TARGET_TITLE)):
            row = db.execute("SELECT identity,payload FROM canonical_profiles WHERE library=?", (library,)).fetchone()
            if row is not None:
                db.execute("UPDATE canonical_profiles SET payload=? WHERE identity=?",
                           (canonical_json({**json.loads(row[1]), "title": title}), row[0]))
    api.core(scope).initialize({
        "kind": "library", "id": TARGET_LIB, "version": TARGET_REV,
        "items": [], "folders": [], "links": [], "deletions": [],
    })
    return scope


def _resources_dir() -> set[str]:
    files, _ = resource_files.ResourceFiles(paths.library_directory()).scan()
    return set(files.keys())


def test_forget_library_clears_db_scopes_provider_rows_and_default_without_touching_sibling_or_files(tmp_path, monkeypatch):
    with owner_api(tmp_path, monkeypatch, SOURCE_LIB, "src-epoch", seed=seed_source_library) as api:
        tgt_scope = _add_target(api)
        monkeypatch.setattr(commands_host, "authority", authority)
        client = api.client

        # Configure cli.defaultLibrary in device/settings.json.
        settings_path = paths.device_directory() / commands_host.SETTINGS_FILE
        settings_path.parent.mkdir(parents=True, exist_ok=True)
        settings_path.write_text(json.dumps({"cli": {"defaultLibrary": SOURCE_LIB}}), encoding="utf-8")

        # Add synthetic provider rows for SOURCE_LIB + another request on TARGET_LIB to ensure only SOURCE_LIB is deleted.
        with sqlite3.connect(api.path) as db:
            upgrade_provider_metadata(db)
            src_scope_ns = canonical_json([api.scope["accountId"], SOURCE_LIB, api.scope["epoch"]])
            src_id_key = canonical_json([api.scope["accountId"], SOURCE_LIB])
            db.execute("INSERT INTO canonical_provider_bindings VALUES(?,?,?)", ("owner-1", src_id_key, "{}"))
            db.execute("INSERT INTO canonical_provider_received VALUES(?,?,?,?,?,?,?,?,?,?)",
                       ("owner-1", SOURCE_LIB, src_scope_ns, "fld", "fil", "batch", "{}", "0" * 64, 1, None))
            db.execute("INSERT INTO canonical_provider_intents VALUES(?,?,?)",
                       ("owner-1", "req-src", json.dumps({"scope": api.scope})))
            db.execute("INSERT INTO canonical_provider_artifacts VALUES(?,?,?)", ("owner-1", "req-src", "{}"))
            db.execute("INSERT INTO canonical_provider_acknowledgements VALUES(?,?)", ("owner-1", "req-src"))
            db.execute("INSERT INTO canonical_provider_intents VALUES(?,?,?)",
                       ("owner-1", "req-keep", json.dumps({"scope": tgt_scope})))
            db.commit()

        before_files = _resources_dir()
        assert len(before_files) == 4

        # 1. Wrong confirmTitle is refused with 409 conflict; nothing deleted.
        bad = client.post("/api/commands/maint/forget-library",
                          json={"library": SOURCE_LIB, "confirmTitle": "Wrong Title"}, headers=AUTH)
        assert bad.status_code == 409 and bad.json()["code"] == "conflict"

        # 2. Running sync/copy job on TARGET_LIB refuses forget-library.
        running = JobInfo(job_id="j-sync", paper_id=f"sync:{TARGET_LIB}", kind=JobKind.SYNC, running=True)
        with monkeypatch.context() as mp:
            mp.setattr(deps.job_manager, "get_jobs", lambda: [running])
            busy = client.post("/api/commands/maint/forget-library",
                               json={"library": TARGET_LIB, "confirmTitle": TARGET_TITLE}, headers=AUTH)
            assert busy.status_code == 409 and busy.json()["code"] == "conflict"

        # 3. Correct title removes SOURCE_LIB cleanly, clears defaultLibrary, keeps TARGET_LIB & grants & peers.
        ok = client.post("/api/commands/maint/forget-library",
                         json={"library": DEFAULT_TITLE, "confirmTitle": DEFAULT_TITLE}, headers=AUTH)
        assert ok.status_code == 200, ok.text
        report = ok.json()["data"]
        assert report["id"] == SOURCE_LIB and report["deletedScopes"] >= 1 and report["deletedRows"] > 0

        libs = client.post("/api/commands/library/list", json={}, headers=AUTH).json()["data"]
        assert [row["id"] for row in libs] == [TARGET_LIB]
        assert json.loads(settings_path.read_text("utf-8"))["cli"] == {}
        assert _resources_dir() == before_files  # Files stay on disk until maint gc.

        with sqlite3.connect(api.path) as db:
            assert db.execute("SELECT COUNT(*) FROM canonical_local_owner_grants").fetchone()[0] == 1
            assert db.execute("SELECT COUNT(*) FROM canonical_peers").fetchone()[0] == 1
            assert db.execute("SELECT COUNT(*) FROM canonical_provider_intents WHERE request_id='req-keep'").fetchone()[0] == 1
            assert db.execute("SELECT COUNT(*) FROM canonical_provider_intents WHERE request_id='req-src'").fetchone()[0] == 0
            assert db.execute("SELECT COUNT(*) FROM canonical_provider_received WHERE library=?", (SOURCE_LIB,)).fetchone()[0] == 0
            verify_report = maintenance.verify(db)
            assert verify_report["ok"] is True
            assert verify_report["unreferencedCount"] == 4

            gc_report = maintenance.gc(db, min_age_seconds=0)
            assert gc_report["deletedFiles"] == 4
            assert maintenance.verify(db)["filesTotal"] == 0

        # 4. Guard refuses forgetting a Drive library that is currently open in a window hub.
        tgt_id_key = canonical_json([tgt_scope["accountId"], TARGET_LIB])
        with sqlite3.connect(api.path) as db:
            row = json.loads(db.execute("SELECT payload FROM canonical_profiles WHERE identity=?", (tgt_id_key,)).fetchone()[0])
            row["remote"] = {"kind": "drive", "folderId": "drive-fld"}
            db.execute("UPDATE canonical_profiles SET payload=? WHERE identity=?", (canonical_json(row), tgt_id_key))
            db.commit()

        import threading

        class StubHub:
            def __init__(self, stopped=False):
                self._lock = threading.Lock()
                self._closed = False
                self._disconnecting = False
                self._replications = {"r1": ("lease", "op", type("Rep", (), {
                    "scope": tgt_scope,
                    "_stopped": type("Ev", (), {"is_set": staticmethod(lambda: stopped)})(),
                })())}

            has_open_replication = __import__("sidecar.provider.hub", fromlist=["NativeProviderHub"]).NativeProviderHub.has_open_replication

        monkeypatch.setattr(instance, "launcher", lambda: "app")
        monkeypatch.setattr(provider_owner, "current_hub", lambda: StubHub(stopped=False))
        blocked = client.post("/api/commands/maint/forget-library",
                              json={"library": TARGET_LIB, "confirmTitle": TARGET_TITLE}, headers=AUTH)
        assert blocked.status_code == 409 and blocked.json()["code"] == "conflict"

        # 5. Once window switched away (replication suspended), forget-library succeeds even in app launcher.
        monkeypatch.setattr(provider_owner, "current_hub", lambda: StubHub(stopped=True))
        unblocked = client.post("/api/commands/maint/forget-library",
                                json={"library": TARGET_LIB, "confirmTitle": TARGET_TITLE}, headers=AUTH)
        assert unblocked.status_code == 200, unblocked.text

        # 6. Headless launcher (`cli`) disconnects idle headless Drive connection before deleting.
        _add_target(api)
        with sqlite3.connect(api.path) as db:
            row = json.loads(db.execute("SELECT payload FROM canonical_profiles WHERE identity=?", (tgt_id_key,)).fetchone()[0])
            row["remote"] = {"kind": "drive", "folderId": "drive-fld"}
            db.execute("UPDATE canonical_profiles SET payload=? WHERE identity=?", (canonical_json(row), tgt_id_key))
            db.commit()
        disconnected = []

        class StubHeadless:
            def has_library(self, lib_id):
                return lib_id == TARGET_LIB

            def disconnect(self):
                disconnected.append(TARGET_LIB)

        monkeypatch.setattr(instance, "launcher", lambda: "cli")
        monkeypatch.setattr(provider_owner, "current_hub", lambda: StubHub(stopped=False))
        monkeypatch.setattr("sidecar.routes.commands.headless.for_hub", lambda _hub: StubHeadless())
        ok_headless = client.post("/api/commands/maint/forget-library",
                                  json={"library": TARGET_LIB, "confirmTitle": TARGET_TITLE}, headers=AUTH)
        assert ok_headless.status_code == 200, ok_headless.text
        assert disconnected == [TARGET_LIB]
