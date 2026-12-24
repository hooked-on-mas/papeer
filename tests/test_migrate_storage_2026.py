"""Tests for tools/migrate_storage_2026.py (docs/restructure-cli.md §5.1)."""
from __future__ import annotations

from contextlib import closing
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
from typing import Any
import uuid

import pymupdf as fitz
import pytest

from papeer.cli.main import main as cli_main
from papeer.cli.output import Output
from papeer.store.bootstrap.canonical_initialization_sqlite import initialize_canonical_metadata
from papeer.store.bootstrap.canonical_local_grant_sqlite import provision_local_grant
from papeer.store.edits.datasets import checkpoint_hash
from papeer.store.model import canonical_json
from tools import migrate_storage_2026 as migrator


def _make_pdf_bytes(text: str) -> bytes:
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((72, 72), text)
    data = doc.tobytes()
    doc.close()
    return data


def _create_legacy_v1_schema(db: sqlite3.Connection) -> None:
    """The tables and indexes of the old version (21d9684c), with its BLOB columns."""
    initialize_canonical_metadata(db)
    db.execute("CREATE TABLE IF NOT EXISTS edit_roots (scope TEXT NOT NULL,target TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,target))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_batches (scope TEXT NOT NULL,id TEXT NOT NULL,target TEXT NOT NULL,payload TEXT NOT NULL,receipt TEXT NOT NULL,history TEXT,PRIMARY KEY(scope,id))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_projections (scope TEXT NOT NULL,target TEXT NOT NULL,version TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,target,version))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_projection_pages (scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id))")
    db.execute("CREATE INDEX IF NOT EXISTS edit_batch_target ON edit_batches(scope,target)")
    db.execute("CREATE TABLE IF NOT EXISTS edit_publications (scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_resources (scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_resource_bytes (scope TEXT NOT NULL,sha256 TEXT NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(scope,sha256))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_checkpoints (scope TEXT NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(scope,sha256))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_intents (scope TEXT NOT NULL,target TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,target))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_datasets (scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id))")
    db.execute("CREATE TABLE IF NOT EXISTS edit_dataset_controls (identity TEXT PRIMARY KEY,payload TEXT NOT NULL,active_epoch TEXT,staging_epoch TEXT,frozen INTEGER NOT NULL,epochs TEXT NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS canonical_provider_bindings (owner TEXT NOT NULL, identity TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(owner,identity))")
    db.execute("CREATE TABLE IF NOT EXISTS canonical_provider_intents (owner TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(owner,request_id))")
    db.execute("CREATE TABLE IF NOT EXISTS canonical_provider_artifacts (owner TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(owner,request_id))")
    db.execute("CREATE TABLE IF NOT EXISTS canonical_provider_resource_bytes (owner TEXT NOT NULL, request_id TEXT NOT NULL, resource_id TEXT NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(owner,request_id,resource_id))")
    db.execute("CREATE TABLE IF NOT EXISTS canonical_provider_acknowledgements (owner TEXT NOT NULL, request_id TEXT NOT NULL, PRIMARY KEY(owner,request_id))")


def _seed_library(
    db: sqlite3.Connection,
    account: str,
    library_id: str,
    epoch: str,
    title: str,
    remote: dict | None,
    pdf_bytes: bytes,
    upload_state: str = "accepted",
    note_text: str | None = None,
) -> dict[str, str]:
    scope = canonical_json([account, library_id, epoch])
    scope_obj = {"accountId": account, "libraryId": library_id, "epoch": epoch}
    identity = {"accountId": account, "libraryId": library_id}
    identity_key = canonical_json([account, library_id])

    folder_id = str(uuid.uuid4())
    doc_id = str(uuid.uuid4())
    page_id = str(uuid.uuid4())
    res_id = str(uuid.uuid4())
    pdf_sha = hashlib.sha256(pdf_bytes).hexdigest()
    root_ver = str(uuid.uuid4())
    doc_ver = str(uuid.uuid4())

    lib_root = {"kind": "library", "id": library_id, "version": root_ver,
                "items": [], "folders": [], "links": [], "deletions": []}
    ann_id = str(uuid.uuid4())
    doc_root = {"kind": "document", "id": doc_id, "version": doc_ver,
                "pages": [{"id": page_id, "backgroundRevision": str(uuid.uuid4()),
                           "lifecycleVersion": str(uuid.uuid4()), "annotationVersion": str(uuid.uuid4()),
                           "widthPt": 612, "heightPt": 792,
                           "background": {"kind": "pdf", "resourceId": res_id, "sourceRevision": pdf_sha, "pdfPage": 1},
                           "annotations": [{
                               "id": ann_id, "kind": "sticky",
                               "text": "memo",
                               "anchor": {"x": 100, "y": 100}, "color": None,
                               "metadata": {"label": "", "createdAt": "2026-12-11T09:30:00Z"},
                           }]}],
                "deletedPages": []}

    lib_batch_id = str(uuid.uuid4())
    lib_batch = {
        "kind": "library", "id": lib_batch_id, "libraryId": library_id, "targetId": library_id,
        "parents": [root_ver],
        "changes": [
            {"type": "put-folder", "folder": {"id": folder_id, "title": "Papers", "parentId": None, "position": 0}},
            {"type": "put-item", "item": {
                "id": doc_id, "kind": "pdf", "title": f"{title} PDF",
                "folderId": folder_id, "ownerId": None, "resourceId": res_id, "position": 0,
                "tags": ["ml"], "read": False, "metadata": {"author": "Alice"},
            }},
        ],
    }

    items_for_cp = [lib_batch["changes"][1]["item"]]
    folders_for_cp = [lib_batch["changes"][0]["folder"]]
    batches_extra: list[dict] = []
    note_id = ""
    if note_text is not None:
        note_id = str(uuid.uuid4())
        note_ver = str(uuid.uuid4())
        note_root = {"kind": "markdown", "id": note_id, "version": note_ver,
                     "content": note_text, "imageResources": [], "appendIds": []}
        db.execute("INSERT INTO edit_roots VALUES(?,?,?)", (scope, note_id, canonical_json(note_root)))
        note_batch_id = str(uuid.uuid4())
        note_item = {
            "id": note_id, "kind": "markdown", "title": "Summary Note",
            "folderId": None, "ownerId": doc_id, "position": 0,
            "tags": [], "read": False,
            "metadata": {"papeer.summary": "v1"},
        }
        items_for_cp.append(note_item)
        batches_extra.append({
            "kind": "library", "id": note_batch_id, "libraryId": library_id, "targetId": library_id,
            "parents": [lib_batch_id],
            "changes": [{"type": "put-item", "item": note_item}],
        })

    checkpoint = {
        "version": 1, "libraryId": library_id,
        "roots": [lib_root, doc_root],
        "edits": [],
    }
    manifest_id = str(uuid.uuid4())
    req_id = str(uuid.uuid4())
    cp_obj_id = str(uuid.uuid4())
    manifest = {"version": 1, "id": manifest_id, "scope": scope_obj,
                "checkpointSha256": checkpoint_hash(checkpoint), "resources": []}
    profile = {
        "version": 1, "revision": str(uuid.uuid4()),
        "identity": identity, "title": title, "remote": remote,
        "initialization": None,
        "origin": {"kind": "activated-installation", "source": "import",
                   "controlId": req_id, "manifestId": manifest_id, "installedScope": scope_obj},
    }
    control = {
        "version": 1, "id": req_id, "identity": identity, "epochs": [epoch], "active": manifest,
        "transition": {"id": req_id, "mode": "initialize", "source": None, "phase": "activated",
                       "publication": {"manifest": manifest, "checkpoint": checkpoint, "checkpointObjectId": cp_obj_id}},
    }

    db.execute("INSERT INTO canonical_profiles VALUES(?,?,?,?,?)",
               (identity_key, account, library_id, None if remote is None else req_id, canonical_json(profile)))
    db.execute("INSERT INTO edit_dataset_controls VALUES(?,?,?,?,?,?)",
               (identity_key, canonical_json(control), epoch, None, 0, canonical_json([epoch])))
    db.execute("INSERT INTO edit_datasets VALUES(?,?,?)", (scope, manifest_id, canonical_json(manifest)))
    db.execute("INSERT INTO edit_roots VALUES(?,?,?)", (scope, library_id, canonical_json(lib_root)))
    db.execute("INSERT INTO edit_roots VALUES(?,?,?)", (scope, doc_id, canonical_json(doc_root)))

    for b in [lib_batch, *batches_extra]:
        receipt = {"id": b["id"], "targetId": b["targetId"], "durable": True, "upload": upload_state, "importedBy": []}
        db.execute("INSERT INTO edit_batches VALUES(?,?,?,?,?,?)",
                   (scope, b["id"], b["targetId"], canonical_json(b), canonical_json(receipt), None))

    res_meta = {"id": res_id, "sha256": pdf_sha, "mediaType": "application/pdf",
                "byteLength": len(pdf_bytes), "pdfPages": [{"widthPt": 612, "heightPt": 792}]}
    db.execute("INSERT INTO edit_resources VALUES(?,?,?)", (scope, res_id, canonical_json(res_meta)))
    db.execute("INSERT INTO edit_resource_bytes VALUES(?,?,?)", (scope, pdf_sha, pdf_bytes))
    _ = folders_for_cp
    return {"scope": scope, "libraryId": library_id, "docId": doc_id, "noteId": note_id, "sha256": pdf_sha, "resId": res_id}


def _build_legacy_fixture(from_root: Path, *, use_storage_location: bool = False) -> dict[str, Any]:
    legacy_device = from_root / "PapeerSync"
    legacy_device.mkdir(parents=True)
    if use_storage_location:
        legacy_data = from_root / "Moved" / "MyPapers"
        legacy_data.mkdir(parents=True)
        (legacy_device / "storage-location.json").write_text(json.dumps({"path": str(legacy_data)}), "utf-8")
    else:
        legacy_data = from_root / "Papeer"
        legacy_data.mkdir(parents=True)

    legacy_shared = legacy_data.with_name("." + legacy_data.name + "-shared-app")
    legacy_shared.mkdir(parents=True)
    legacy_db = legacy_shared / "content.sqlite3"

    account = provision_local_grant(legacy_db)["namespaceId"]
    shared_pdf = _make_pdf_bytes("Shared Paper Page 1")
    shared_sha = hashlib.sha256(shared_pdf).hexdigest()
    prov_blob = _make_pdf_bytes("Prepared Provider PDF")
    prov_sha = hashlib.sha256(prov_blob).hexdigest()

    lib1_id = str(uuid.uuid4())
    lib2_id = str(uuid.uuid4())
    with closing(sqlite3.connect(legacy_db)) as db:
        _create_legacy_v1_schema(db)
        db.execute("INSERT INTO canonical_peers VALUES(?,?)",
                   (account, canonical_json({"version": 1, "accountId": account, "peerId": str(uuid.uuid4())})))
        lib1 = _seed_library(db, account, lib1_id, "ep-1", "ローカル本棚", None, shared_pdf, upload_state="pending", note_text="# 要約\n本文")
        lib2 = _seed_library(db, account, lib2_id, "ep-2", "開発 Drive本棚", {"kind": "drive", "folderId": "folder-1"}, shared_pdf, upload_state="pending")
        prov_req = str(uuid.uuid4())
        prov_res = str(uuid.uuid4())
        db.execute("INSERT INTO canonical_provider_resource_bytes VALUES(?,?,?,?)", (account, prov_req, prov_res, prov_blob))
        db.execute("PRAGMA user_version = 0")
        db.commit()

    # Legacy settings split across Papeer/settings.json and PapeerSync/device-settings.json.
    (legacy_data / "settings.json").write_text(json.dumps({
        "provider": "claude", "model": "claude-x", "codex_path": "C:/old/codex.exe", "api_key": "never-copy",
    }), "utf-8")
    (legacy_device / "device-settings.json").write_text(json.dumps({
        "version": 1, "migrated": True,
        "provider_options": {"codex": {"cli_path": "C:/new/codex.exe"}, "api": {"base_url": "http://localhost:11434/v1"}},
    }), "utf-8")
    (legacy_data / "prompts").mkdir()
    (legacy_data / "prompts" / "translate.txt").write_text("custom prompt", "utf-8")
    (legacy_device / "tessdata" / "fast").mkdir(parents=True)
    (legacy_device / "tessdata" / "fast" / "eng.traineddata").write_bytes(b"tess")
    (legacy_device / "google-drive-credentials.dpapi").write_bytes(b"dpapi-secret")
    (legacy_device / "instances").mkdir()
    (legacy_device / "instances" / "old.json").write_text(json.dumps({"pid": 999999}), "utf-8")
    (legacy_device / "logs").mkdir()
    (legacy_device / "logs" / "sidecar.log").write_text("old log", "utf-8")
    (legacy_device / ("a" * 64 + ".opened.json")).write_text("{}", "utf-8")

    # ai-cache directory
    ai_dir = legacy_shared / "ai-cache" / shared_sha
    ai_dir.mkdir(parents=True)
    (ai_dir / "original.pdf").write_bytes(shared_pdf)
    (ai_dir / "translated.pdf").write_bytes(_make_pdf_bytes("Translated Paper"))

    return {
        "from_root": from_root, "legacy_data": legacy_data, "legacy_shared": legacy_shared,
        "legacy_db": legacy_db, "legacy_device": legacy_device,
        "shared_sha": shared_sha, "prov_sha": prov_sha, "lib1": lib1, "lib2": lib2,
    }


def test_dry_run_reports_libraries_without_writing_to_home(tmp_path):
    fix = _build_legacy_fixture(tmp_path / "legacy")
    to_home = tmp_path / "target-home"
    report = migrator.migrate(from_root=fix["from_root"], to_home=to_home, dry_run=True)
    assert report["dryRun"] is True
    assert not to_home.exists()
    libs = {entry["title"]: entry for entry in report["libraries"]}
    assert libs["ローカル本棚"]["storage"] == "local"
    assert libs["ローカル本棚"]["items"] == 2
    assert libs["ローカル本棚"]["pendingUploads"] == 0
    assert libs["ローカル本棚"]["latestAnnotationCreatedAt"] == "2026-12-11T09:30:00Z"
    assert libs["開発 Drive本棚"]["storage"] == "google-drive"
    assert libs["開発 Drive本棚"]["pendingUploads"] == 1
    assert libs["開発 Drive本棚"]["latestAnnotationCreatedAt"] == "2026-12-11T09:30:00Z"


@pytest.mark.parametrize("option", ["--from-root", "--to-home"])
def test_unexpanded_percent_variable_is_refused_before_anything_is_made(tmp_path, monkeypatch, capsys, option):
    fix = _build_legacy_fixture(tmp_path / "legacy")
    monkeypatch.chdir(tmp_path)  # PowerShell hands "%LOCALAPPDATA%\\PapeerData" over as a relative folder name.
    folders = {"--from-root": str(fix["from_root"]), "--to-home": str(tmp_path / "home")}
    folders[option] = "%LOCALAPPDATA%\\PapeerData"
    args = [value for pair in folders.items() for value in pair]
    before = sorted(tmp_path.rglob("*"))
    assert migrator.run_cli(args) == 1
    assert migrator.run_cli([*args, "--dry-run"]) == 1
    assert f"{option} に % が残っています" in capsys.readouterr().err
    assert sorted(tmp_path.rglob("*")) == before


def test_cutover_sibling_target_inside_from_root_and_boundary_rejections(tmp_path):
    fix = _build_legacy_fixture(tmp_path / "legacy")
    # Cutover layout: --from-root %LOCALAPPDATA% --to-home %LOCALAPPDATA%\PapeerData
    sibling_home = fix["from_root"] / "PapeerData"
    report = migrator.migrate(from_root=fix["from_root"], to_home=sibling_home, with_credentials=True)
    assert report["verification"]["integrityCheck"] == "ok"
    assert (sibling_home / "library" / "library.sqlite3").is_file()

    # Forbidden targets (from_root itself, parent, or legacy dirs), checked even in --dry-run.
    for bad in (fix["from_root"], tmp_path, fix["legacy_data"], fix["legacy_shared"], fix["legacy_device"]):
        with pytest.raises(migrator.MigrationError, match="領域が重なっています"):
            migrator.migrate(from_root=fix["from_root"], to_home=bad, dry_run=True)


def test_migration_safety_guards_wal_target_live_sidecar_and_rollback(tmp_path, monkeypatch):
    fix = _build_legacy_fixture(tmp_path / "legacy")
    to_home = tmp_path / "target-home"

    # 1. Dirty non-empty WAL refuses.
    wal = fix["legacy_db"].with_name("content.sqlite3-wal")
    wal.write_bytes(b"uncheckpointed-wal")
    with pytest.raises(migrator.MigrationError, match="WAL"):
        migrator.migrate(from_root=fix["from_root"], to_home=to_home)
    assert not to_home.exists()
    wal.unlink()

    # 2. Non-empty target home refuses and is NOT deleted.
    bad_home = tmp_path / "occupied"
    (bad_home / "library").mkdir(parents=True)
    (bad_home / "library" / "keep.txt").write_text("keep", "utf-8")
    with pytest.raises(migrator.MigrationError, match="空ではありません"):
        migrator.migrate(from_root=fix["from_root"], to_home=bad_home)
    assert (bad_home / "library" / "keep.txt").read_text("utf-8") == "keep"

    # 3. Live platform check detects active sidecar PID read-only without creating files in from_root.
    monkeypatch.setenv("LOCALAPPDATA", str(fix["from_root"]))
    (fix["legacy_device"] / "instances" / "live.json").write_text(json.dumps({"pid": os.getpid()}), "utf-8")
    before_files = sorted(p.relative_to(fix["from_root"]) for p in fix["from_root"].rglob("*"))
    with monkeypatch.context() as windows, pytest.raises(migrator.MigrationError, match="sidecar"):
        windows.setattr("sys.platform", "win32")  # Only here: the locks taken below are the real platform's.
        migrator.migrate(from_root=fix["from_root"], to_home=to_home)
    after_files = sorted(p.relative_to(fix["from_root"]) for p in fix["from_root"].rglob("*"))
    assert before_files == after_files
    (fix["legacy_device"] / "instances" / "live.json").unlink()

    # 4. Pre-existing allowed target (device/instances + logs) is deleted if verification fails.
    pre_home = tmp_path / "pre-home"
    (pre_home / "device" / "instances").mkdir(parents=True)
    (pre_home / "logs").mkdir(parents=True)
    (pre_home / "logs" / "sidecar.log").write_text("boot", "utf-8")
    monkeypatch.setattr(migrator, "_verify_migration", lambda *_args, **_kwargs: (_ for _ in ()).throw(
        migrator.MigrationError("synthetic-verify-failure")
    ))
    with pytest.raises(migrator.MigrationError, match="synthetic-verify-failure"):
        migrator.migrate(from_root=fix["from_root"], to_home=pre_home)
    assert not pre_home.exists()

    # 5. Live LibraryLock on to_home refuses without deleting to_home; corrupt settings JSON returns clean CLI error 1.
    locked_home = tmp_path / "locked-home"
    (locked_home / "device" / "instances").mkdir(parents=True)
    with migrator._home_library_lock(locked_home):
        # Simulate another lock holder via run_cli in same/locked state using monkeypatch on try_acquire.
        pass
    monkeypatch.setattr(migrator.LibraryLock, "try_acquire", lambda self, _root: False)
    with pytest.raises(migrator.MigrationError, match="起動中のため実行できません"):
        migrator.migrate(from_root=fix["from_root"], to_home=locked_home)
    assert locked_home.is_dir()

    # Restore try_acquire and test corrupt settings.json clean error exit 1.
    monkeypatch.undo()
    (fix["legacy_data"] / "settings.json").write_text("{broken", "utf-8")
    assert migrator.run_cli(["--from-root", str(fix["from_root"]), "--to-home", str(tmp_path / "bad-json")]) == 1


def test_full_migration_dedups_hardlinks_ai_work_and_opens_with_cli(tmp_path, monkeypatch):
    fix = _build_legacy_fixture(tmp_path / "legacy", use_storage_location=True)

    # First run without --with-credentials on a to_home that already has installer's device/instances + logs.
    home_no_cred = tmp_path / "home-no-cred"
    (home_no_cred / "device" / "instances").mkdir(parents=True)
    (home_no_cred / "logs").mkdir(parents=True)
    report1 = migrator.migrate(from_root=fix["from_root"], to_home=home_no_cred, with_credentials=False)
    assert report1["resources"]["exportedBlobRows"] == 3  # 2 shared PDFs + 1 provider resource
    assert report1["resources"]["uniqueResourceFiles"] == 2
    assert report1["resources"]["deduplicatedRows"] == 1
    assert not (home_no_cred / "device" / "google-drive-credentials.dpapi").exists()

    # Second run with --with-credentials.
    home = tmp_path / "home-with-cred"
    report = migrator.migrate(from_root=fix["from_root"], to_home=home, with_credentials=True)
    assert report["verification"]["integrityCheck"] == "ok"
    assert report["verification"]["userVersion"] == 2
    assert (home / "migration-report.json").is_file()
    assert (home / "device" / "google-drive-credentials.dpapi").read_bytes() == b"dpapi-secret"
    assert (home / "device" / "prompts" / "translate.txt").read_text("utf-8") == "custom prompt"
    assert (home / "device" / "tessdata" / "fast" / "eng.traineddata").read_bytes() == b"tess"
    assert not (home / "device" / "instances" / "old.json").exists()
    assert not (home / "device" / "logs").exists()
    assert not (home / "device" / ("a" * 64 + ".opened.json")).exists()

    # Merged settings.json keeps device-settings.json's cli_path/base_url and drops legacy flags/api_key.
    merged = json.loads((home / "device" / "settings.json").read_text("utf-8"))
    assert merged["provider"] == "claude"
    assert merged["provider_options"]["codex"]["cli_path"] == "C:/new/codex.exe"
    assert merged["provider_options"]["api"]["base_url"] == "http://localhost:11434/v1"
    assert "api_key" not in merged and "migrated" not in merged

    # New DB has v2 schema, no edit_resource_bytes, and sha256 provider table.
    with closing(sqlite3.connect(home / "library" / "library.sqlite3")) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 2
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert "edit_resource_bytes" not in tables
        assert db.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name='edit_batch_target'").fetchone()
        prov_cols = [r[1] for r in db.execute("PRAGMA table_info(canonical_provider_resource_bytes)")]
        assert prov_cols == ["owner", "request_id", "resource_id", "sha256"]

    # ai-work original.pdf is hardlinked to library/resources when possible.
    ai_orig = home / "ai-work" / fix["shared_sha"] / "original.pdf"
    res_path = home / "library" / "resources" / fix["shared_sha"][:2] / fix["shared_sha"]
    assert ai_orig.is_file() and res_path.is_file()
    assert ai_orig.stat().st_ino == res_path.stat().st_ino
    assert (home / "ai-work" / fix["shared_sha"] / "translated.pdf").is_file()

    # Verify CLI + real headless sidecar can open migrated PAPEER_HOME and run read + maint verify.
    for var in ("PAPEER_CLI_URL", "PAPEER_TOKEN", "PAPEER_DEV_NO_AUTH"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("PAPEER_HOME", str(home))

    def run_cli_json(*args: str) -> Any:
        out_buf, err_buf = io.StringIO(), io.StringIO()
        code = cli_main(["--json", "--idle", "60", *args], out=Output(out_buf, err_buf, io.StringIO("")))
        assert code == 0, (args, out_buf.getvalue(), err_buf.getvalue())
        return json.loads(out_buf.getvalue())["data"]

    try:
        listed = run_cli_json("library", "list")
        assert {row["title"] for row in listed} == {"ローカル本棚", "開発 Drive本棚"}
        items = run_cli_json("--library", "ローカル本棚", "ls", "--all")
        assert len(items) == 1
        children = run_cli_json("--library", "ローカル本棚", "ls", "--owner", fix["lib1"]["docId"])
        assert len(children) == 1 and children[0]["id"] == fix["lib1"]["noteId"]
        shown = run_cli_json("--library", "ローカル本棚", "show", fix["lib1"]["docId"])
        assert shown["bibliography"]["author"] == "Alice"
        text_out = run_cli_json("--library", "ローカル本棚", "text", fix["lib1"]["docId"])
        assert "Shared Paper Page 1" in text_out["pages"][0]["text"]
        summary_out = run_cli_json("--library", "ローカル本棚", "summary", fix["lib1"]["docId"])
        assert "# 要約" in summary_out["content"]
        verified = run_cli_json("maint", "verify")
        assert verified["ok"] is True and verified["integrity"] == "ok" and verified["userVersion"] == 2
        assert verified["missing"] == [] and verified["corrupt"] == []
    finally:
        out_buf, err_buf = io.StringIO(), io.StringIO()
        cli_main(["--json", "--no-spawn", "server", "stop"], out=Output(out_buf, err_buf, io.StringIO("")))
