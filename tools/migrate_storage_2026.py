"""Migrate legacy Papeer v1 storage (.Papeer-shared-app/content.sqlite3 + PapeerSync) to PAPEER_HOME v2.

Usage:
    uv run python tools/migrate_storage_2026.py --from-root DIR --to-home DIR [--with-credentials] [--dry-run]

In PowerShell write the folders with $env:LOCALAPPDATA (an argument that still holds "%" is refused).

Safety guarantees:
- Never opens or modifies real user data unless explicitly passed as --from-root.
- Opens the legacy database strictly read-only (`?mode=ro`, never `immutable=1`) after checking WAL is clean.
- Creates no locks or files inside `--from-root`.
- Deletes `--to-home` if copy or verification fails.
"""
from __future__ import annotations

import argparse
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from papeer.ai.settings import DEVICE_OPTION_KEYS, _normalized  # noqa: E402
from papeer.infra import paths  # noqa: E402
from papeer.infra.device_authority import LOCK_NAME as DEVICE_LOCK_NAME  # noqa: E402
from papeer.infra.device_authority import DeviceWriterBusy, DeviceWriterUnavailable  # noqa: E402
from papeer.infra.fileio import atomic_write_json  # noqa: E402
from papeer.infra.instance import LibraryLock  # noqa: E402
from papeer.store.model import EditGraph, canonical_json, deleted_item_ids  # noqa: E402
from papeer.store.repository import STORAGE_SCHEMA_VERSION  # noqa: E402
from papeer.store.resource_files import ResourceFiles  # noqa: E402

_SHA256 = re.compile(r"[0-9a-f]{64}")
_MARGIN_BYTES = 1024 * 1024 * 1024  # 1 GiB safety margin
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
_V2_PROVIDER_RESOURCES_SQL = (
    "CREATE TABLE IF NOT EXISTS canonical_provider_resource_bytes "
    "(owner TEXT NOT NULL, request_id TEXT NOT NULL, resource_id TEXT NOT NULL, sha256 TEXT NOT NULL, "
    "PRIMARY KEY(owner,request_id,resource_id))"
)


class MigrationError(RuntimeError):
    """Expected migration pre-flight or verification failure."""


@dataclass(frozen=True)
class LegacyLocations:
    from_root: Path
    legacy_data: Path
    legacy_shared: Path
    legacy_db: Path
    legacy_device: Path
    is_live_platform: bool


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _table_exists(db: sqlite3.Connection, name: str) -> bool:
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def _table_columns(db: sqlite3.Connection, name: str) -> list[str]:
    return [row[1] for row in db.execute(f"PRAGMA table_info({_quote_ident(name)})").fetchall()]


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return ctypes.GetLastError() == 5  # ACCESS_DENIED -> process exists
        try:
            code = ctypes.c_ulong()
            if not ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == STILL_ACTIVE
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _discover_legacy(from_root: Path) -> LegacyLocations:
    root = from_root.expanduser().resolve()
    if not root.is_dir():
        raise MigrationError(f"--from-root が存在しません: {root}")
    legacy_device = root / "PapeerSync"
    legacy_data = root / "Papeer"
    location_file = legacy_device / "storage-location.json"
    if location_file.is_file():
        with location_file.open("rb") as stream:
            raw = stream.read(65_537)
        if len(raw) > 65_536:
            raise MigrationError(f"storage-location.json が大きすぎます: {location_file}")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise MigrationError(f"storage-location.json を読み込めません: {exc}") from exc
        if not isinstance(parsed, dict) or not isinstance(parsed.get("path"), str) or not Path(parsed["path"]).is_absolute():
            raise MigrationError(f"storage-location.json の形式が不正です: {location_file}")
        legacy_data = Path(parsed["path"])

    resolved_data = legacy_data.resolve()
    if not resolved_data.name:
        raise MigrationError(f"旧データフォルダーを特定できません: {resolved_data}")
    legacy_shared = resolved_data.with_name("." + resolved_data.name + "-shared-app")
    legacy_db = legacy_shared / "content.sqlite3"
    if not legacy_db.is_file():
        raise MigrationError(f"旧形式のデータベースが見つかりません: {legacy_db}")
    is_live = root == paths._platform_data_base().resolve()
    return LegacyLocations(
        from_root=root,
        legacy_data=resolved_data,
        legacy_shared=legacy_shared,
        legacy_db=legacy_db,
        legacy_device=legacy_device,
        is_live_platform=is_live,
    )


def _check_no_running_legacy_sidecar(loc: LegacyLocations) -> None:
    if not loc.is_live_platform:
        return
    instances_dir = loc.legacy_device / "instances"
    if instances_dir.is_dir():
        for info_file in instances_dir.glob("*.json"):
            try:
                data = json.loads(info_file.read_text("utf-8"))
            except (OSError, ValueError):
                continue
            pid = data.get("pid") if isinstance(data, dict) else None
            if isinstance(pid, int) and not isinstance(pid, bool) and _pid_alive(pid):
                raise MigrationError(
                    f"旧バージョンの sidecar（PID {pid}）が起動中です。Papeer アプリを終了してから再実行してください。"
                )
    if os.name == "nt":
        try:
            done = subprocess.run(
                ["tasklist", "/FI", "IMAGENAME eq papeer-sidecar.exe", "/FO", "CSV", "/NH"],
                capture_output=True, text=False, timeout=10,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except OSError:
            done = None
        if done and b"papeer-sidecar.exe" in (done.stdout or b"").lower():
            raise MigrationError("papeer-sidecar.exe が起動中です。Papeer アプリを終了してから再実行してください。")


def _check_wal_clean(legacy_db: Path) -> None:
    wal = legacy_db.with_name(legacy_db.name + "-wal")
    if wal.exists() and wal.stat().st_size > 0:
        raise MigrationError(
            f"未反映の WAL（{wal.name}: {wal.stat().st_size} bytes）が残っています。"
            "旧版の Papeer アプリを一度起動してから閉じて、再実行してください。"
        )


def _open_readonly(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0)
    conn.execute("PRAGMA query_only=ON")
    return conn


def _check_to_home_boundary(to_home: Path, loc: LegacyLocations) -> None:
    if to_home.is_symlink() or to_home.is_junction():
        raise MigrationError(f"移行先フォルダーにリンクは使えません: {to_home}")
    resolved = to_home.resolve()
    # Allow sibling folders inside from_root (e.g. %LOCALAPPDATA%\PapeerData), but never from_root itself or its parent.
    if resolved == loc.from_root or loc.from_root.is_relative_to(resolved):
        raise MigrationError(f"--to-home と --from-root の領域が重なっています: {resolved}")
    for forbidden in (loc.legacy_data, loc.legacy_shared, loc.legacy_device):
        if resolved == forbidden or resolved.is_relative_to(forbidden) or forbidden.is_relative_to(resolved):
            raise MigrationError(f"--to-home と旧フォルダーの領域が重なっています: {resolved}")


def _validate_to_home_target(to_home: Path, loc: LegacyLocations) -> None:
    _check_to_home_boundary(to_home, loc)
    if not to_home.exists():
        return
    if not to_home.is_dir():
        raise MigrationError(f"移行先はフォルダーである必要があります: {to_home}")
    for entry in to_home.iterdir():
        if entry.name == "logs" and entry.is_dir():
            continue
        if entry.name == "device" and entry.is_dir():
            for child in entry.iterdir():
                if (child.name == "instances" and child.is_dir()) or (child.name == DEVICE_LOCK_NAME and child.is_file()):
                    continue
                raise MigrationError(f"移行先フォルダー（{to_home}）が空ではありません: device/{child.name}")
            continue
        raise MigrationError(f"移行先フォルダー（{to_home}）が空ではありません: {entry.name}")


def _nearest_existing(path: Path) -> Path:
    current = path.resolve()
    while not current.exists() and current != current.parent:
        current = current.parent
    return current


def _ai_cache_extra_bytes(path: Path, resource_digests: set[str]) -> int:
    if not path.is_dir():
        return 0
    total = 0
    for item in path.rglob("*"):
        if item.is_file() and not item.is_symlink():
            if item.name == "original.pdf" and item.parent.parent == path and item.parent.name in resource_digests:
                continue  # Will be hardlinked from resources/ when on the same volume.
            try:
                total += item.stat().st_size
            except OSError:
                pass
    return total


def _required_bytes(old_db: sqlite3.Connection, loc: LegacyLocations) -> int:
    blobs = int(old_db.execute("SELECT COALESCE(SUM(length(payload)), 0) FROM edit_resource_bytes").fetchone()[0])
    provider_blobs = 0
    if _table_exists(old_db, "canonical_provider_resource_bytes"):
        cols = _table_columns(old_db, "canonical_provider_resource_bytes")
        if "payload" in cols:
            provider_blobs = int(old_db.execute(
                "SELECT COALESCE(SUM(length(payload)), 0) FROM canonical_provider_resource_bytes"
            ).fetchone()[0])
    digests = {
        json.loads(payload)["sha256"]
        for (payload,) in old_db.execute("SELECT payload FROM edit_resources")
    }
    ai_cache = _ai_cache_extra_bytes(loc.legacy_shared / "ai-cache", digests)
    db_size = loc.legacy_db.stat().st_size
    # legacy_db already includes the BLOB bytes; keep max(total_blobs, db_size) so we don't double-count BLOBs.
    return max(blobs + provider_blobs, db_size) + ai_cache + _MARGIN_BYTES


@contextmanager
def _home_library_lock(to_home: Path):
    """Acquire instances lock inside `to_home/device/instances` for `to_home/library`."""
    previous = os.environ.get("PAPEER_HOME")
    os.environ["PAPEER_HOME"] = str(to_home)
    lock = LibraryLock()
    try:
        try:
            acquired = lock.try_acquire(to_home / "library")
        except (DeviceWriterBusy, DeviceWriterUnavailable, OSError) as exc:
            raise MigrationError(f"移行先（{to_home}）のロックを取得できませんでした: {exc}") from exc
        if not acquired:
            raise MigrationError(f"移行先（{to_home}）で別の Papeer プロセスが起動中のため実行できません。")
        yield
    finally:
        lock.release()
        if previous is None:
            os.environ.pop("PAPEER_HOME", None)
        else:
            os.environ["PAPEER_HOME"] = previous


def _target_graph(db: sqlite3.Connection, scope: str, library_id: str, target_id: str) -> EditGraph | None:
    row = db.execute("SELECT payload FROM edit_roots WHERE scope=? AND target=?", (scope, target_id)).fetchone()
    if row is None:
        return None
    root = json.loads(row[0])
    batches = [
        json.loads(payload)
        for (payload,) in db.execute(
            "SELECT payload FROM edit_batches WHERE scope=? AND target=? ORDER BY id",
            (scope, target_id),
        )
    ]
    return EditGraph({"version": 1, "libraryId": library_id, "root": root, "batches": batches})


def _plain(value: Any) -> Any:
    return json.loads(canonical_json(value))


def summarize_legacy(old_db: sqlite3.Connection) -> list[dict[str, Any]]:
    """Build per-library dry-run summary from the legacy database."""
    rows = old_db.execute("SELECT account, library, payload FROM canonical_profiles ORDER BY library").fetchall()
    summaries: list[dict[str, Any]] = []
    for account, library_id, profile_payload in rows:
        profile = json.loads(profile_payload)
        identity_key = canonical_json([account, library_id])
        control_row = old_db.execute(
            "SELECT active_epoch FROM edit_dataset_controls WHERE identity=?",
            (identity_key,),
        ).fetchone()
        epoch = control_row[0] if control_row and control_row[0] else (
            profile.get("origin", {}).get("installedScope", {}).get("epoch")
        )
        scope = canonical_json([account, library_id, epoch])
        storage = "local" if profile.get("remote") is None else "google-drive"

        item_count = 0
        folder_count = 0
        catalog_graph = _target_graph(old_db, scope, library_id, library_id)
        if catalog_graph is not None and catalog_graph.view.get("heads"):
            live_items: set[str] = set()
            live_folders: set[str] = set()
            for head in catalog_graph.view["heads"]:
                state = catalog_graph.states[head]
                deleted = deleted_item_ids(state)
                for item in state["items"]:
                    if item["id"] not in deleted:
                        live_items.add(item["id"])
                for folder in state["folders"]:
                    live_folders.add(folder["id"])
            item_count = len(live_items)
            folder_count = len(live_folders)

        conflicts = 0
        for (target_id,) in old_db.execute("SELECT target FROM edit_roots WHERE scope=?", (scope,)):
            graph = _target_graph(old_db, scope, library_id, target_id)
            if graph is not None and len(graph.view.get("heads", [])) > 1:
                conflicts += 1

        pending_uploads = 0
        # The only time the old data records is when an annotation was made (batches and receipts carry none).
        latest_annotation: str | None = None

        def scan_annotations(value: Any) -> None:
            """Every annotation anywhere in a stored batch or root (page, document and resolution batches)."""
            nonlocal latest_annotation
            if isinstance(value, dict):
                metadata = value.get("metadata")
                if value.get("kind") in ("sticky", "highlight") and isinstance(metadata, dict):
                    created = metadata.get("createdAt")
                    if isinstance(created, str) and (latest_annotation is None or created > latest_annotation):
                        latest_annotation = created
                value = list(value.values())
            if isinstance(value, list):
                for child in value:
                    scan_annotations(child)

        for (payload, receipt_payload) in old_db.execute(
            "SELECT payload, receipt FROM edit_batches WHERE scope=?",
            (scope,),
        ):
            receipt = json.loads(receipt_payload)
            if storage == "google-drive" and receipt.get("upload") != "accepted":
                pending_uploads += 1
            scan_annotations(json.loads(payload))
        for (root_payload,) in old_db.execute("SELECT payload FROM edit_roots WHERE scope=?", (scope,)):
            scan_annotations(json.loads(root_payload))

        res_count = 0
        res_bytes = 0
        for (res_payload,) in old_db.execute("SELECT payload FROM edit_resources WHERE scope=?", (scope,)):
            meta = json.loads(res_payload)
            res_count += 1
            res_bytes += int(meta.get("byteLength") or 0)

        summaries.append({
            "libraryId": library_id,
            "accountId": account,
            "epoch": epoch,
            "title": profile.get("title", ""),
            "storage": storage,
            "items": item_count,
            "folders": folder_count,
            "pendingUploads": pending_uploads,
            "conflicts": conflicts,
            "resourceCount": res_count,
            "resourceBytes": res_bytes,
            "latestAnnotationCreatedAt": latest_annotation,
        })
    summaries.sort(key=lambda s: (s["title"], s["libraryId"]))
    return summaries


def _export_resources(old_db: sqlite3.Connection, to_library: Path) -> tuple[dict[str, Any], list[tuple[str, str, str, str]]]:
    files = ResourceFiles(to_library)
    exported_blobs = 0
    written_files = 0
    dedup_reused = 0
    seen_digests: set[str] = set()

    cur = old_db.execute("SELECT scope, sha256, payload FROM edit_resource_bytes")
    while True:
        row = cur.fetchone()
        if row is None:
            break
        scope, sha256, blob = row
        raw = bytes(blob)
        digest = hashlib.sha256(raw).hexdigest()
        if digest != sha256:
            raise MigrationError(f"リソースの整合性エラー ({scope}): expected={sha256}, got={digest}")
        outcome = files.write(digest, raw)
        if outcome == "exists":
            dedup_reused += 1
        else:
            written_files += 1
        seen_digests.add(digest)
        exported_blobs += 1

    provider_rows: list[tuple[str, str, str, str]] = []
    if _table_exists(old_db, "canonical_provider_resource_bytes"):
        cols = _table_columns(old_db, "canonical_provider_resource_bytes")
        if "payload" in cols:
            pcur = old_db.execute("SELECT owner, request_id, resource_id, payload FROM canonical_provider_resource_bytes")
            while True:
                row = pcur.fetchone()
                if row is None:
                    break
                owner, request_id, resource_id, blob = row
                raw = bytes(blob)
                digest = hashlib.sha256(raw).hexdigest()
                outcome = files.write(digest, raw)
                if outcome == "exists":
                    dedup_reused += 1
                else:
                    written_files += 1
                seen_digests.add(digest)
                provider_rows.append((owner, request_id, resource_id, digest))
                exported_blobs += 1
        else:
            for owner, request_id, resource_id, digest in old_db.execute(
                "SELECT owner, request_id, resource_id, sha256 FROM canonical_provider_resource_bytes"
            ):
                provider_rows.append((owner, request_id, resource_id, digest))

    stats = {
        "exportedBlobRows": exported_blobs,
        "uniqueResourceFiles": len(seen_digests),
        "writtenFiles": written_files,
        "deduplicatedRows": dedup_reused,
    }
    return stats, provider_rows


def _copy_database(old_db: sqlite3.Connection, to_library: Path, provider_rows: list[tuple[str, str, str, str]]) -> Path:
    new_db_path = to_library / "library.sqlite3"
    master_rows = old_db.execute(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid"
    ).fetchall()

    table_defs: list[tuple[str, str]] = []
    index_defs: list[str] = []
    for obj_type, name, tbl_name, sql in master_rows:
        if name.startswith("sqlite_"):
            continue
        if tbl_name == "edit_resource_bytes":
            continue
        if obj_type == "table":
            if name == "canonical_provider_resource_bytes":
                table_defs.append((name, _V2_PROVIDER_RESOURCES_SQL))
            else:
                table_defs.append((name, sql))
        elif obj_type == "index":
            if tbl_name == "canonical_provider_resource_bytes":
                continue
            index_defs.append(sql)

    with closing(sqlite3.connect(new_db_path, timeout=30)) as new_db:
        new_db.execute("PRAGMA journal_mode=WAL")
        new_db.execute("PRAGMA foreign_keys=OFF")
        for _, sql in table_defs:
            new_db.execute(sql)

        for name, _ in table_defs:
            quoted = _quote_ident(name)
            if name == "canonical_provider_resource_bytes":
                if provider_rows:
                    new_db.executemany(
                        "INSERT INTO canonical_provider_resource_bytes VALUES(?,?,?,?)",
                        provider_rows,
                    )
                continue
            cols = _table_columns(old_db, name)
            placeholders = ",".join("?" for _ in cols)
            insert_sql = f"INSERT INTO {quoted} VALUES({placeholders})"
            cur = old_db.execute(f"SELECT * FROM {quoted}")
            while True:
                chunk = cur.fetchmany(500)
                if not chunk:
                    break
                new_db.executemany(insert_sql, chunk)

        for sql in index_defs:
            new_db.execute(sql)

        new_db.execute(f"PRAGMA user_version = {STORAGE_SCHEMA_VERSION}")
        new_db.execute("PRAGMA foreign_keys=ON")
        new_db.commit()
        new_db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    return new_db_path


def _merge_and_copy_device(loc: LegacyLocations, to_home: Path, *, with_credentials: bool) -> dict[str, Any]:
    to_device = to_home / "device"
    to_device.mkdir(parents=True, exist_ok=True)
    copied: list[str] = []

    lib_settings_path = loc.legacy_data / "settings.json"
    dev_settings_path = loc.legacy_device / "device-settings.json"
    if lib_settings_path.is_file() or dev_settings_path.is_file():
        try:
            lib_raw = json.loads(lib_settings_path.read_text("utf-8")) if lib_settings_path.is_file() else {}
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            raise MigrationError(f"旧設定を読み込めません（{lib_settings_path}）: {exc}") from exc
        if not isinstance(lib_raw, dict):
            raise MigrationError(f"旧設定の形式が不正です: {lib_settings_path}")
        merged = _normalized(lib_raw)
        merged.pop("api_key", None)
        merged.pop("migrated", None)
        merged.pop("version", None)

        if dev_settings_path.is_file():
            try:
                dev_raw = json.loads(dev_settings_path.read_text("utf-8"))
            except (OSError, UnicodeDecodeError, ValueError) as exc:
                raise MigrationError(f"旧端末設定を読み込めません（{dev_settings_path}）: {exc}") from exc
            if not isinstance(dev_raw, dict):
                raise MigrationError(f"旧端末設定の形式が不正です: {dev_settings_path}")
            dev_opts = dev_raw.get("provider_options")
            if isinstance(dev_opts, dict):
                merged_opts = dict(merged.get("provider_options") or {})
                for provider, values in dev_opts.items():
                    if isinstance(values, dict):
                        cleaned = {k: v for k, v in values.items() if k in DEVICE_OPTION_KEYS and isinstance(v, str)}
                        if cleaned:
                            merged_opts[provider] = {**merged_opts.get(provider, {}), **cleaned}
                merged["provider_options"] = merged_opts
        atomic_write_json(to_device / "settings.json", merged)
        copied.append("device/settings.json")

    for src, rel in (
        (loc.legacy_data / "prompts", "device/prompts"),
        (loc.legacy_device / "tessdata", "device/tessdata"),
    ):
        if src.is_dir():
            shutil.copytree(src, to_home / rel, dirs_exist_ok=True)
            copied.append(rel)

    if with_credentials and loc.legacy_device.is_dir():
        for cred in loc.legacy_device.iterdir():
            if cred.is_file() and cred.name.startswith("google-drive-credentials"):
                shutil.copy2(cred, to_device / cred.name)
                copied.append(f"device/{cred.name}")

    return {"deviceItems": copied, "withCredentials": with_credentials}


def _copy_ai_work(loc: LegacyLocations, to_home: Path) -> dict[str, int]:
    legacy_ai = loc.legacy_shared / "ai-cache"
    if not legacy_ai.is_dir():
        return {"folders": 0, "hardlinkedOriginals": 0, "copiedOriginals": 0}
    to_ai = to_home / "ai-work"
    to_ai.mkdir(parents=True, exist_ok=True)
    resources = ResourceFiles(to_home / "library")
    folders = 0
    hardlinked = 0
    copied_orig = 0
    for entry in sorted(legacy_ai.iterdir()):
        if not entry.is_dir() or entry.is_symlink() or not _SHA256.fullmatch(entry.name):
            continue
        dest = to_ai / entry.name
        has_linkable_orig = (entry / "original.pdf").is_file() and resources.exists(entry.name)
        ignore = shutil.ignore_patterns("original.pdf") if has_linkable_orig else None
        shutil.copytree(entry, dest, symlinks=False, ignore=ignore, dirs_exist_ok=True)
        folders += 1
        if has_linkable_orig:
            mode = resources.link_or_copy(entry.name, dest / "original.pdf")
            if mode == "linked":
                hardlinked += 1
            else:
                copied_orig += 1
    return {"folders": folders, "hardlinkedOriginals": hardlinked, "copiedOriginals": copied_orig}


def _verify_migration(old_db: sqlite3.Connection, new_db_path: Path, to_library: Path) -> dict[str, Any]:
    files = ResourceFiles(to_library)
    with closing(_open_readonly(new_db_path)) as new_db:
        integrity = new_db.execute("PRAGMA integrity_check").fetchall()
        if integrity != [("ok",)]:
            raise MigrationError(f"新 DB の integrity_check が失敗しました: {integrity}")
        version = new_db.execute("PRAGMA user_version").fetchone()[0]
        if version != STORAGE_SCHEMA_VERSION:
            raise MigrationError(f"新 DB の user_version が不正です: {version}")

        old_tables = sorted(
            row[0]
            for row in old_db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            )
            if row[0] != "edit_resource_bytes"
        )
        new_tables = sorted(
            row[0]
            for row in new_db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            )
        )
        if old_tables != new_tables:
            raise MigrationError(f"表の一覧が一致しません: old={old_tables}, new={new_tables}")

        table_counts: dict[str, int] = {}
        for table in new_tables:
            qt = _quote_ident(table)
            oc = old_db.execute(f"SELECT COUNT(*) FROM {qt}").fetchone()[0]
            nc = new_db.execute(f"SELECT COUNT(*) FROM {qt}").fetchone()[0]
            if oc != nc:
                raise MigrationError(f"表 {table} の行数が一致しません: old={oc}, new={nc}")
            table_counts[table] = int(nc)

        scope_counts: dict[str, dict[str, int]] = {}
        for table in _SCOPE_TABLES:
            if table not in new_tables:
                continue
            qt = _quote_ident(table)
            old_map = dict(old_db.execute(f"SELECT scope, COUNT(*) FROM {qt} GROUP BY scope").fetchall())
            new_map = dict(new_db.execute(f"SELECT scope, COUNT(*) FROM {qt} GROUP BY scope").fetchall())
            if old_map != new_map:
                raise MigrationError(f"表 {table} のスコープ別行数が一致しません: old={old_map}, new={new_map}")
            scope_counts[table] = {k: int(v) for k, v in new_map.items()}

        verified_resources = 0
        for scope, res_id, payload in new_db.execute("SELECT scope, id, payload FROM edit_resources"):
            meta = json.loads(payload)
            try:
                files.verify(meta["sha256"], int(meta["byteLength"]))
            except Exception as exc:
                raise MigrationError(f"リソース検証失敗 ({scope}, {res_id}): {exc}") from exc
            verified_resources += 1

        verified_provider_resources = 0
        if "canonical_provider_resource_bytes" in new_tables:
            for owner, request_id, res_id, digest in new_db.execute(
                "SELECT owner, request_id, resource_id, sha256 FROM canonical_provider_resource_bytes"
            ):
                try:
                    files.verify(digest)
                except Exception as exc:
                    raise MigrationError(
                        f"準備中リソース検証失敗 ({owner}, {request_id}, {res_id}): {exc}"
                    ) from exc
                verified_provider_resources += 1

        # Compare EditGraph current snapshots for every scope and target in edit_roots.
        scopes = sorted(
            r[0]
            for r in new_db.execute("SELECT DISTINCT scope FROM edit_roots ORDER BY scope")
        )
        scopes_checked = 0
        targets_checked = 0
        for scope in scopes:
            library_id = json.loads(scope)[1]
            old_targets = [r[0] for r in old_db.execute("SELECT target FROM edit_roots WHERE scope=? ORDER BY target", (scope,))]
            new_targets = [r[0] for r in new_db.execute("SELECT target FROM edit_roots WHERE scope=? ORDER BY target", (scope,))]
            if old_targets != new_targets:
                raise MigrationError(f"対象一覧が一致しません ({scope})")
            for target_id in old_targets:
                old_g = _target_graph(old_db, scope, library_id, target_id)
                new_g = _target_graph(new_db, scope, library_id, target_id)
                assert old_g is not None and new_g is not None
                old_heads = old_g.view.get("heads", [])
                new_heads = new_g.view.get("heads", [])
                if old_heads != new_heads:
                    raise MigrationError(f"版の一覧が一致しません ({scope}, {target_id})")
                for head in old_heads:
                    if _plain(old_g.states[head]) != _plain(new_g.states[head]):
                        raise MigrationError(f"スナップショットが一致しません ({scope}, {target_id}, {head})")
                targets_checked += 1
            scopes_checked += 1

    return {
        "integrityCheck": "ok",
        "userVersion": version,
        "tableCounts": table_counts,
        "scopeCounts": scope_counts,
        "verifiedResources": verified_resources,
        "verifiedProviderResources": verified_provider_resources,
        "scopesChecked": scopes_checked,
        "targetsChecked": targets_checked,
    }


def _cleanup_failed_target(to_home: Path) -> None:
    if to_home.exists():
        shutil.rmtree(to_home, ignore_errors=False)


def migrate(*, from_root: Path, to_home: Path, with_credentials: bool = False, dry_run: bool = False) -> dict[str, Any]:
    started = time.monotonic()
    for option, folder in (("--from-root", from_root), ("--to-home", to_home)):
        if "%" in str(folder):
            raise MigrationError(
                f"{option} に % が残っています: {folder}（PowerShell は %LOCALAPPDATA% を展開しません。"
                "$env:LOCALAPPDATA と書いてください）"
            )
    loc = _discover_legacy(from_root)
    _check_no_running_legacy_sidecar(loc)
    _check_wal_clean(loc.legacy_db)

    to_home_resolved = to_home.expanduser().resolve()
    _check_to_home_boundary(to_home_resolved, loc)
    if not dry_run:
        _validate_to_home_target(to_home_resolved, loc)
    with closing(_open_readonly(loc.legacy_db)) as old_db:
        if not _table_exists(old_db, "edit_resource_bytes"):
            raise MigrationError("旧データベースに edit_resource_bytes 表がありません（既に新形式の可能性があります）。")
        user_version = old_db.execute("PRAGMA user_version").fetchone()[0]
        if user_version >= STORAGE_SCHEMA_VERSION:
            raise MigrationError(f"旧データベースではありません（PRAGMA user_version={user_version}）。")

        summaries = summarize_legacy(old_db)
        if dry_run:
            return {
                "dryRun": True,
                "fromRoot": str(loc.from_root),
                "legacyData": str(loc.legacy_data),
                "legacyShared": str(loc.legacy_shared),
                "toHome": str(to_home_resolved),
                "libraries": summaries,
                "requiredBytes": _required_bytes(old_db, loc),
            }

        needed = _required_bytes(old_db, loc)
        free = shutil.disk_usage(_nearest_existing(to_home_resolved)).free
        if free < needed:
            raise MigrationError(f"空き容量が不足しています（必要: {needed:,} bytes, 空き: {free:,} bytes）。")

        copy_started = False
        failed = False
        try:
            with _home_library_lock(to_home_resolved):
                copy_started = True
                to_library = to_home_resolved / "library"
                to_library.mkdir(parents=True, exist_ok=True)
                resource_stats, provider_rows = _export_resources(old_db, to_library)
                new_db_path = _copy_database(old_db, to_library, provider_rows)
                device_stats = _merge_and_copy_device(loc, to_home_resolved, with_credentials=with_credentials)
                ai_stats = _copy_ai_work(loc, to_home_resolved)
                verification = _verify_migration(old_db, new_db_path, to_library)
                report = {
                    "version": 1,
                    "migratedAt": datetime.now(timezone.utc).isoformat(),
                    "durationSeconds": round(time.monotonic() - started, 3),
                    "fromRoot": str(loc.from_root),
                    "legacyData": str(loc.legacy_data),
                    "legacyShared": str(loc.legacy_shared),
                    "toHome": str(to_home_resolved),
                    "libraries": summaries,
                    "resources": resource_stats,
                    "device": device_stats,
                    "aiWork": ai_stats,
                    "verification": verification,
                }
                atomic_write_json(to_home_resolved / "migration-report.json", report)
                return report
        except Exception:
            failed = True
            raise
        finally:
            if failed and copy_started:
                # Lock is released and new_db is closed; delete the partial target home.
                try:
                    _cleanup_failed_target(to_home_resolved)
                except OSError:
                    pass


def run_cli(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Migrate legacy Papeer storage to PAPEER_HOME v2.")
    parser.add_argument("--from-root", type=Path, required=True, help="旧データ親フォルダー（PowerShell の例: $env:LOCALAPPDATA）")
    parser.add_argument("--to-home", type=Path, required=True, help="新しい PAPEER_HOME フォルダー")
    parser.add_argument("--with-credentials", action="store_true", help="Google 認証ファイルも移行する")
    parser.add_argument("--dry-run", action="store_true", help="書き込まず旧ライブラリの一覧と見積もりだけ表示")
    args = parser.parse_args(argv)

    try:
        result = migrate(
            from_root=args.from_root,
            to_home=args.to_home,
            with_credentials=args.with_credentials,
            dry_run=args.dry_run,
        )
    except (MigrationError, DeviceWriterBusy, DeviceWriterUnavailable, OSError, sqlite3.Error, ValueError) as exc:
        print(f"エラー: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(run_cli())
