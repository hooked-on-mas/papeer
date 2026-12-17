"""Library-wide maintenance: verify resource files and DB integrity, garbage-collect unreferenced files
(docs/restructure-cli.md §3.2, §4.3).
"""
from __future__ import annotations

import json
import math
import sqlite3
import time
from typing import Any

from papeer.commands.errors import CommandError
from papeer.store import resource_files
from papeer.store.bootstrap.canonical_local_grant_sqlite import STORAGE_SCHEMA_VERSION
from papeer.store.model import canonical_json
from papeer.store.resource_files import ResourceFileCorrupt, ResourceFileMissing

DEFAULT_GC_MIN_AGE = 86400.0
_SCOPE_TABLES = (
    "edit_roots",
    "edit_batches",
    "edit_projections",
    "edit_projection_pages",
    "edit_publications",
    "edit_resources",
    "edit_checkpoints",
    "edit_intents",
    "edit_datasets",
)
_PROVIDER_REQUEST_TABLES = (
    "canonical_provider_intents",
    "canonical_provider_artifacts",
    "canonical_provider_resource_bytes",
    "canonical_provider_acknowledgements",
)


def _table_exists(db: sqlite3.Connection, name: str) -> bool:
    return bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())


def _referenced_hashes(db: sqlite3.Connection) -> set[str]:
    hashes: set[str] = set()
    for (payload,) in db.execute("SELECT payload FROM edit_resources").fetchall():
        metadata = json.loads(payload)
        sha = metadata.get("sha256")
        if isinstance(sha, str) and sha:
            hashes.add(sha)
    if _table_exists(db, "canonical_provider_resource_bytes"):
        for (sha,) in db.execute("SELECT sha256 FROM canonical_provider_resource_bytes").fetchall():
            if isinstance(sha, str) and sha:
                hashes.add(sha)
    return hashes


def empty_verify_report() -> dict[str, Any]:
    return {
        "ok": True,
        "empty": True,
        "integrity": "ok",
        "userVersion": None,
        "resourcesChecked": 0,
        "stagedChecked": 0,
        "filesTotal": 0,
        "filesBytes": 0,
        "missing": [],
        "corrupt": [],
        "unreferencedCount": 0,
        "unreferencedBytes": 0,
        "stray": [],
        "scratchCount": 0,
    }


def verify(db: sqlite3.Connection) -> dict[str, Any]:
    """Verify PRAGMA integrity_check, PRAGMA user_version, and every resource file named in the DB."""
    integrity_rows = [str(row[0]) for row in db.execute("PRAGMA integrity_check").fetchall()]
    integrity = "ok" if integrity_rows == ["ok"] else "; ".join(integrity_rows)
    user_version = int(db.execute("PRAGMA user_version").fetchone()[0])
    files = resource_files.for_connection(db)

    missing: list[dict[str, Any]] = []
    corrupt: list[dict[str, Any]] = []
    referenced: set[str] = set()
    resources_checked = 0
    staged_checked = 0

    for scope, res_id, payload in db.execute(
        "SELECT scope, id, payload FROM edit_resources ORDER BY scope, id"
    ).fetchall():
        resources_checked += 1
        try:
            metadata = json.loads(payload)
            sha = str(metadata["sha256"])
            byte_length = int(metadata["byteLength"])
        except (ValueError, TypeError, KeyError):
            corrupt.append({"table": "edit_resources", "scope": scope, "id": res_id, "error": "invalid-metadata"})
            continue
        referenced.add(sha)
        try:
            files.verify(sha, byte_length)
        except ResourceFileMissing:
            missing.append({"table": "edit_resources", "scope": scope, "id": res_id, "sha256": sha, "byteLength": byte_length})
        except (ResourceFileCorrupt, ValueError):
            corrupt.append({"table": "edit_resources", "scope": scope, "id": res_id, "sha256": sha, "byteLength": byte_length})

    if _table_exists(db, "canonical_provider_resource_bytes"):
        for owner, request_id, res_id, sha in db.execute(
            "SELECT owner, request_id, resource_id, sha256 FROM canonical_provider_resource_bytes "
            "ORDER BY owner, request_id, resource_id"
        ).fetchall():
            staged_checked += 1
            referenced.add(sha)
            try:
                files.verify(sha)
            except ResourceFileMissing:
                missing.append({"table": "canonical_provider_resource_bytes", "owner": owner, "requestId": request_id,
                                "id": res_id, "sha256": sha})
            except (ResourceFileCorrupt, ValueError):
                corrupt.append({"table": "canonical_provider_resource_bytes", "owner": owner, "requestId": request_id,
                                "id": res_id, "sha256": sha})

    found, stray = files.scan()
    scratch = list(files.scratch_files())
    unreferenced = [info for sha, info in found.items() if sha not in referenced]
    ok = integrity == "ok" and user_version == STORAGE_SCHEMA_VERSION and not missing and not corrupt
    return {
        "ok": ok,
        "empty": False,
        "integrity": integrity,
        "userVersion": user_version,
        "resourcesChecked": resources_checked,
        "stagedChecked": staged_checked,
        "filesTotal": len(found),
        "filesBytes": sum(info.size for info in found.values()),
        "missing": missing,
        "corrupt": corrupt,
        "unreferencedCount": len(unreferenced),
        "unreferencedBytes": sum(info.size for info in unreferenced),
        "stray": [str(path) for path in stray],
        "scratchCount": len(scratch),
    }


def gc(db: sqlite3.Connection, *, dry_run: bool = False, min_age_seconds: float = DEFAULT_GC_MIN_AGE) -> dict[str, Any]:
    """Delete unreferenced resource files and tmp/ scratch files older than `min_age_seconds`."""
    if not math.isfinite(min_age_seconds) or min_age_seconds < 0:
        raise CommandError("usage", "--min-age-seconds には 0 以上の有限の秒数を指定してください。")
    files = resource_files.for_connection(db)
    referenced = _referenced_hashes(db)
    found, stray = files.scan()
    cutoff = time.time() - min_age_seconds

    deleted_files = 0
    freed_bytes = 0
    kept_unreferenced = 0
    for sha, info in found.items():
        if sha in referenced:
            continue
        if info.mtime <= cutoff:
            if dry_run or files.delete(sha):
                deleted_files += 1
                freed_bytes += info.size
        else:
            kept_unreferenced += 1

    deleted_scratch = 0
    for path, _size, mtime in files.scratch_files():
        if mtime <= cutoff:
            if not dry_run:
                path.unlink(missing_ok=True)
            deleted_scratch += 1

    return {
        "dryRun": dry_run,
        "minAgeSeconds": min_age_seconds,
        "deletedFiles": deleted_files,
        "freedBytes": freed_bytes,
        "deletedScratch": deleted_scratch,
        "keptUnreferenced": kept_unreferenced,
        "strayCount": len(stray),
    }


def _collect_library_scopes(db: sqlite3.Connection, identity_key: str, account: str, library_id: str) -> set[str]:
    scopes: set[str] = set()
    row = db.execute(
        "SELECT active_epoch, staging_epoch, epochs FROM edit_dataset_controls WHERE identity=?",
        (identity_key,),
    ).fetchone()
    if row is not None:
        active_epoch, staging_epoch, epochs_json = row
        for epoch in (active_epoch, staging_epoch, *json.loads(epochs_json)):
            if isinstance(epoch, str) and epoch:
                scopes.add(canonical_json([account, library_id, epoch]))
    for table in ("edit_datasets", "edit_roots", "edit_batches", "canonical_provider_received"):
        if not _table_exists(db, table):
            continue
        for (scope_str,) in db.execute(f"SELECT DISTINCT scope FROM {table}").fetchall():
            try:
                parsed = json.loads(scope_str)
            except ValueError:
                continue
            if isinstance(parsed, list) and len(parsed) >= 2 and parsed[0] == account and parsed[1] == library_id:
                scopes.add(scope_str)
    return scopes


def forget_library(db: sqlite3.Connection, library_id: str, *, confirm_title: str) -> dict[str, Any]:
    """Remove a library's local metadata and edit scopes from the DB, leaving resource files to `maint gc`."""
    rows = db.execute(
        "SELECT identity, account, library, request_id, payload FROM canonical_profiles WHERE library=?",
        (library_id,),
    ).fetchall()
    if not rows:
        raise CommandError("not-found", f"ライブラリが見つかりません: {library_id}")
    if len(rows) > 1:
        raise CommandError(
            "ambiguous-id",
            f"同じ ID のライブラリが複数あるため外せません: {library_id}",
            details={"matches": [r[0] for r in rows]},
        )

    identity_key, account, _lib, profile_request_id, payload = rows[0]
    profile = json.loads(payload)
    title = str(profile["title"])
    if confirm_title != title:
        raise CommandError(
            "conflict",
            f"題名が一致しません（登録されている題名: 「{title}」）。",
            hint=f"--confirm-title \"{title}\" を指定してください。",
            details={"id": library_id, "title": title},
        )

    scopes = _collect_library_scopes(db, identity_key, account, library_id)
    deleted_rows = 0

    for scope_str in sorted(scopes):
        for table in _SCOPE_TABLES:
            if _table_exists(db, table):
                deleted_rows += db.execute(f"DELETE FROM {table} WHERE scope=?", (scope_str,)).rowcount

    deleted_rows += db.execute("DELETE FROM edit_dataset_controls WHERE identity=?", (identity_key,)).rowcount
    deleted_rows += db.execute("DELETE FROM canonical_initial_artifacts WHERE identity=?", (identity_key,)).rowcount
    deleted_rows += db.execute(
        "DELETE FROM canonical_initial_intents WHERE account=? AND library=?",
        (account, library_id),
    ).rowcount
    deleted_rows += db.execute("DELETE FROM canonical_profiles WHERE identity=?", (identity_key,)).rowcount

    if _table_exists(db, "canonical_provider_bindings"):
        deleted_rows += db.execute(
            "DELETE FROM canonical_provider_bindings WHERE identity=?",
            (identity_key,),
        ).rowcount

    if _table_exists(db, "canonical_provider_received"):
        for scope_str in sorted(scopes):
            deleted_rows += db.execute(
                "DELETE FROM canonical_provider_received WHERE library=? AND scope=?",
                (library_id, scope_str),
            ).rowcount

    request_pairs: set[tuple[str, str]] = set()
    if _table_exists(db, "canonical_provider_intents"):
        for owner, req_id, intent_payload in db.execute(
            "SELECT owner, request_id, payload FROM canonical_provider_intents"
        ).fetchall():
            try:
                intent = json.loads(intent_payload)
                scope = intent.get("scope") or {}
            except ValueError:
                continue
            if scope.get("accountId") == account and scope.get("libraryId") == library_id:
                request_pairs.add((owner, req_id))

    for owner, req_id in sorted(request_pairs):
        for table in _PROVIDER_REQUEST_TABLES:
            if _table_exists(db, table):
                deleted_rows += db.execute(
                    f"DELETE FROM {table} WHERE owner=? AND request_id=?",
                    (owner, req_id),
                ).rowcount

    if profile_request_id:
        for table in _PROVIDER_REQUEST_TABLES:
            if _table_exists(db, table):
                deleted_rows += db.execute(
                    f"DELETE FROM {table} WHERE request_id=?",
                    (profile_request_id,),
                ).rowcount

    return {
        "id": library_id,
        "title": title,
        "storage": "google-drive" if profile.get("remote") is not None else "local",
        "deletedScopes": len(scopes),
        "deletedRows": deleted_rows,
    }
