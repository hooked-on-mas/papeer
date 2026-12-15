"""Stage 4a tests: user_version=2 enforcement, ai-work hardlinking, maint verify and maint gc."""
from __future__ import annotations

from contextlib import closing
import hashlib
import os
from pathlib import Path
import sqlite3
import time

from fastapi.testclient import TestClient
import pytest

from papeer.commands import ai_results, publications
from papeer.store import resource_files
from papeer.store.bootstrap.canonical_local_grant_sqlite import (
    STORAGE_SCHEMA_VERSION,
    discover_local_grant,
)
from sidecar import deps
from sidecar.app import app
from sidecar.host import commands_host
from sidecar.host.canonical_host import AuthorityError, NativeAuthority
from test_native_authority_hooks import initial_request, owner  # noqa: F401

SAMPLE_PDF = Path(__file__).resolve().parents[1] / "fixtures" / "sample.pdf"
TOKEN = "stage4a-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


def test_provision_sets_user_version_2_and_old_databases_require_migration(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    monkeypatch.setenv("PAPEER_DATA_DIR", str(data_dir))
    monkeypatch.setattr(deps, "get_auth_token", lambda: TOKEN)
    authority = NativeAuthority()
    lease = authority.provision("Bearer " + TOKEN)
    path = deps.get_canonical_storage_path()
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == STORAGE_SCHEMA_VERSION == 2
        assert not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='edit_resource_bytes'"
        ).fetchone()
    authority.release("Bearer " + TOKEN, lease)

    # Simulate an unmigrated database (user_version=0 with edit_resource_bytes / occupied data).
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE edit_resource_bytes (scope TEXT, sha256 TEXT, payload BLOB)")
        db.execute("PRAGMA user_version = 0")
    assert discover_local_grant(path) == {"status": "recovery-required", "reason": "migration-required"}
    with pytest.raises(AuthorityError, match="migration-required"):
        authority.issue("Bearer " + TOKEN)
    with TestClient(app) as client:
        read_reply = client.post("/api/edits/bootstrap/local-context/read", json={}, headers=AUTH)
        assert read_reply.status_code == 200
        assert read_reply.json() == {"status": "recovery-required", "reason": "migration-required"}
        monkeypatch.setattr(commands_host, "authority", authority)
        cmd_reply = client.post("/api/commands/library/list", json={}, headers=AUTH)
        assert cmd_reply.status_code == 500 or cmd_reply.json()["detail"]
        assert "tools/migrate_storage_2026.py" in cmd_reply.json()["detail"]


def test_prepare_source_hardlinks_resource_into_ai_work(owner, tmp_path, monkeypatch):  # noqa: F811
    authority, auth, lease, path = owner
    from papeer.store.bootstrap.canonical_initialization_sqlite import SqliteCanonicalInitialization
    from papeer.store.repository import SqliteEditRepository

    bootstrap = authority.bind_initialization(auth, lease)
    store = SqliteCanonicalInitialization()
    req = initial_request(bootstrap.account_id)
    store.get_or_create_peer(bootstrap, req["expectedPeerId"])
    store.prepare(bootstrap, req)
    store.execute(bootstrap, req["control"]["id"])
    admission, scope = authority.admit(auth, lease, req["profile"]["identity"]["libraryId"])
    repo = SqliteEditRepository(authority.bind_repository(auth, lease, admission), scope)

    # Set up library root so CachedPaper finds ai-cache under data_dir.
    data_dir = tmp_path / "ai-data"
    added = publications.add_pdfs(repo, [str(SAMPLE_PDF)])[0]
    # Fail if read_resource is called instead of resource_path (avoid reading whole PDF into memory).
    monkeypatch.setattr(repo, "read_resource", lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("read_resource")))
    prepared = ai_results.prepare_source(repo, data_dir, added["id"], kind="translate")
    assert prepared["action"] == "generate"
    digest = prepared["sha256"]
    ai_original = data_dir.with_name("." + data_dir.name + "-shared-app") / "ai-cache" / digest / "original.pdf"
    stored_file = resource_files.ResourceFiles(path.parent).path(digest)
    assert ai_original.is_file() and stored_file.is_file()
    assert os.path.samefile(ai_original, stored_file)


def test_maint_verify_and_gc_check_files_and_remove_only_old_unreferenced_files(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    monkeypatch.setenv("PAPEER_DATA_DIR", str(data_dir))
    monkeypatch.setattr(deps, "get_auth_token", lambda: TOKEN)
    authority = NativeAuthority()
    monkeypatch.setattr(commands_host, "authority", authority)

    with TestClient(app) as client:
        # Empty DB (before provision): verify and gc succeed cleanly.
        empty_verify = client.post("/api/commands/maint/verify", json={}, headers=AUTH)
        assert empty_verify.status_code == 200 and empty_verify.json()["data"]["ok"] is True
        assert empty_verify.json()["data"]["empty"] is True
        empty_gc = client.post("/api/commands/maint/gc", json={"dryRun": True}, headers=AUTH)
        assert empty_gc.status_code == 200 and empty_gc.json()["data"]["deletedFiles"] == 0

        # Provision and seed one referenced PDF + one staged provider file + orphans + tmp scratch.
        lease = authority.provision("Bearer " + TOKEN)
        db_path = deps.get_canonical_storage_path()
        files = resource_files.ResourceFiles(db_path.parent)

        pdf_bytes = SAMPLE_PDF.read_bytes()
        pdf_sha = hashlib.sha256(pdf_bytes).hexdigest()
        staged_bytes = b"staged-provider-resource"
        staged_sha = hashlib.sha256(staged_bytes).hexdigest()
        old_orphan_bytes = b"old-orphan"
        old_orphan_sha = hashlib.sha256(old_orphan_bytes).hexdigest()
        fresh_orphan_bytes = b"fresh-orphan"
        fresh_orphan_sha = hashlib.sha256(fresh_orphan_bytes).hexdigest()

        files.write(pdf_sha, pdf_bytes)
        files.write(staged_sha, staged_bytes)
        files.write(old_orphan_sha, old_orphan_bytes)
        files.write(fresh_orphan_sha, fresh_orphan_bytes)
        old_mtime = time.time() - 90000
        os.utime(files.path(old_orphan_sha), (old_mtime, old_mtime))

        files.tmp.mkdir(parents=True, exist_ok=True)
        old_tmp = files.tmp / "old.tmp"
        old_tmp.write_bytes(b"123")
        os.utime(old_tmp, (old_mtime, old_mtime))
        fresh_tmp = files.tmp / "fresh.tmp"
        fresh_tmp.write_bytes(b"456")

        with closing(sqlite3.connect(db_path)) as db, db:
            db.execute(
                "INSERT INTO edit_resources VALUES (?,?,?)",
                ('["a","b","e"]', "res-1", f'{{"id":"res-1","sha256":"{pdf_sha}","mediaType":"application/pdf","byteLength":{len(pdf_bytes)}}}'),
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS canonical_provider_resource_bytes "
                "(owner TEXT NOT NULL, request_id TEXT NOT NULL, resource_id TEXT NOT NULL, sha256 TEXT NOT NULL, "
                "PRIMARY KEY(owner,request_id,resource_id))"
            )
            db.execute(
                "INSERT INTO canonical_provider_resource_bytes VALUES (?,?,?,?)",
                ("owner-1", "req-1", "staged-1", staged_sha),
            )

        verified = client.post("/api/commands/maint/verify", json={}, headers=AUTH).json()["data"]
        assert verified["ok"] is True
        assert verified["resourcesChecked"] == 1 and verified["stagedChecked"] == 1
        assert verified["unreferencedCount"] == 2 and verified["scratchCount"] == 2

        # Dry-run gc removes nothing.
        dry = client.post("/api/commands/maint/gc", json={"dryRun": True, "minAgeSeconds": 86400}, headers=AUTH).json()["data"]
        assert dry["deletedFiles"] == 1 and dry["deletedScratch"] == 1 and dry["keptUnreferenced"] == 1
        assert files.exists(old_orphan_sha) and old_tmp.exists()

        # Real gc removes only old orphan and old tmp; keeps referenced, staged, fresh orphan and fresh tmp.
        ran = client.post("/api/commands/maint/gc", json={"dryRun": False, "minAgeSeconds": 86400}, headers=AUTH).json()["data"]
        assert ran["deletedFiles"] == 1 and ran["freedBytes"] == len(old_orphan_bytes)
        assert ran["deletedScratch"] == 1 and ran["keptUnreferenced"] == 1
        assert not files.exists(old_orphan_sha) and not old_tmp.exists()
        assert files.exists(pdf_sha) and files.exists(staged_sha) and files.exists(fresh_orphan_sha) and fresh_tmp.exists()

        # Corrupting the referenced file makes verify report ok=False and details.
        files.path(pdf_sha).write_bytes(b"corrupted")
        bad = client.post("/api/commands/maint/verify", json={}, headers=AUTH).json()["data"]
        assert bad["ok"] is False and len(bad["corrupt"]) == 1 and bad["corrupt"][0]["sha256"] == pdf_sha
        files.delete(pdf_sha)
        missing = client.post("/api/commands/maint/verify", json={}, headers=AUTH).json()["data"]
        assert missing["ok"] is False and len(missing["missing"]) == 1 and missing["missing"][0]["sha256"] == pdf_sha
        authority.release("Bearer " + TOKEN, lease)
