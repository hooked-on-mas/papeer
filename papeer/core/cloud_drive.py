"""Private Drive publication with a commit-last manifest and additive browser-ink import."""
from __future__ import annotations

from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import mimetypes
from pathlib import Path
import shutil
import sqlite3
import tempfile
import uuid

from papeer.core import cloud_drive_auth, drive_sync, cloud_annotations, cloud_notes
from papeer.core.backup import DATABASE_FILES
from papeer.core.fileio import atomic_write_bytes, atomic_write_text, ensure_free_space, is_temporary
from papeer.core.paths import device_directory, library_key, PaperFiles
from papeer.core.device_authority import device_writer
from papeer.core.drive_client import API, Drive
from papeer.core.reading_state import reading_state
from papeer.core.storage import Library
from papeer.pdf.pdf_ink import annotated_pdf
from papeer.providers import check_cancel

def _state_path(root: Path) -> Path:
    return device_directory() / (library_key(root) + ".cloud-drive.json")


def state(root: Path) -> dict:
    path = _state_path(root)
    return json.loads(path.read_text("utf-8")) if path.is_file() else {}


@device_writer
def save_state(root: Path, value: dict):
    path = _state_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(path, json.dumps(value, ensure_ascii=False))


def status(root: Path) -> dict:
    saved = state(root)
    return cloud_drive_auth.status() | {key: saved.get(key) for key in
                                       ("auto_upload", "last_upload", "error", "folder_id")}


def snapshot(lib: Library, target: Path, cancel) -> dict:
    """Caller holds the sidecar snapshot guard. Retain all library data and a browser-readable DB view."""
    # Match the desktop's original-page -> translated-artifact mapping, including partial runs.
    # Resolve before copying: reading_state may populate the local extraction cache.
    reading = {}
    with lib.connection() as connection:
        paper_ids = [row[0] for row in connection.execute("SELECT id FROM papers")]
    for paper_id in paper_ids:
        check_cancel(cancel)
        try:
            state = reading_state(lib, paper_id)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue  # A damaged old document remains downloadable; don't invent a page mapping.
        reading[paper_id] = {"pageCount": state["page_count"], "translatedPages": {
            number: {"artifactPath": f"papers/{paper_id}/{page['file']}", "page": page["index"] + 1} if page else None
            for number, page in state["translated_pages"].items()}}
    for paper_id in paper_ids:
        if lib.paper(paper_id)['kind'] == 'markdown':
            cloud_notes.notes.read(lib, paper_id)
    files = []
    for path in lib.root.rglob("*"):
        check_cancel(cancel)
        if path.is_symlink() or path.is_junction():
            raise ValueError("ライブラリにリンクがあります。実体のファイルを保存してからアップロードしてください。")
        if path.is_file() and path.name not in DATABASE_FILES and not is_temporary(path):
            files.append(path)
    ensure_free_space({target: sum(p.stat().st_size for p in files) * 2 +
                       (lib.root / "library.sqlite3").stat().st_size * 2})
    for path in files:
        check_cancel(cancel)
        dest = target / path.relative_to(lib.root)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, dest)
    with lib.connection() as source, closing(sqlite3.connect(target / "library.sqlite3")) as db:
        source.backup(db)
        db.row_factory = sqlite3.Row
        tables = {}
        for row in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"):
            name = row[0]
            quoted = '"' + name.replace('"', '""') + '"'
            tables[name] = [dict(record) for record in db.execute("SELECT * FROM " + quoted)]
    # SQLite remains the lossless copy, including any binary columns; JSON is for browsing.
    atomic_write_text(target / "library-data.json", json.dumps(tables, ensure_ascii=False,
        default=lambda value: {"binary_hex": value.hex()}))
    papers = tables.get("papers", [])
    operations = [json.loads(row["operation"]) for row in tables.get("web_annotation_ops", [])]
    web_origins = {op["stroke"]["id"]: op["source_sha256"] for op in operations if op["action"] == "add"}
    browser_ink = {"version": 1, "pages": {}, "applied": [op["id"] for op in operations]}
    for paper in papers:
        check_cancel(cancel)
        paper_id = paper["id"]
        fileset = PaperFiles(lib.folder(paper_id))
        for side, source_pdf in (("original", fileset.original_pdf), ("translated", fileset.translated_pdf)):
            if not source_pdf.is_file():
                continue
            strokes, highlights = lib.ink_by_page(paper_id, side), lib.highlights_by_page(paper_id, side)
            if web_origins:
                with source_pdf.open("rb") as stream:
                    source_sha = hashlib.file_digest(stream, "sha256").hexdigest()
                # Even previously imported Web strokes must not drift onto a regenerated PDF.
                # Keep the PC database and ledger intact; only this browser snapshot is filtered.
                strokes = {page: [s for s in items if web_origins.get(s["id"], source_sha) == source_sha]
                           for page, items in strokes.items()}
            for page in strokes.keys() | highlights.keys():
                browser_ink["pages"][f"{paper_id}/{side}/{page}"] = {
                    "strokes": strokes.get(page, []), "highlights": highlights.get(page, [])}
            if strokes or highlights:
                dest = target / "web" / paper_id / f"{side}-annotated.pdf"
                dest.parent.mkdir(parents=True, exist_ok=True)
                atomic_write_bytes(dest, annotated_pdf(source_pdf, strokes, highlights, stable_id=True))
    # The editable browser reader uses the original PDF with the same vector strokes as the PC.
    # Baked PDFs remain available as downloads and for older browser releases.
    atomic_write_text(target / "web-annotations.json", json.dumps(browser_ink, ensure_ascii=False))
    atomic_write_text(target / "web-reading.json", json.dumps({"version": 1, "items": reading}, ensure_ascii=False))
    browser_notes = [cloud_notes.record(lib, row['id']) for row in papers if row.get('kind') in ('markdown', 'notebook')]
    imported_note_ops = [json.loads(row['operation']) for row in tables.get('note_operations', [])]
    for browser_note in browser_notes:
        for operation in imported_note_ops:
            if operation.get('note_id') == browser_note['id'] and operation.get('result_revision') == browser_note['revision']:
                browser_note['revision'] = operation['id']
                break
    atomic_write_text(target / 'web-notes.json', json.dumps({'version': 1, 'notes': browser_notes, 'applied': [row['id'] for row in tables.get('note_operations', [])]}, ensure_ascii=False))
    return {"version": 1, "items": papers, "attachments": tables.get("attachments", [])}


def publish(lib: Library, cancel, progress, *, force: bool = False) -> dict:
    saved = state(lib.root)
    try:
        drive = Drive()
        if cloud_drive_auth.status()["connecting"]:
            raise ValueError("Googleへの接続を完了してからアップロードしてください。")
        if saved.get("manifest_id"):
            progress("Webの書き込みを取り込んでいます…")
            cloud_annotations.import_operations(lib, drive, saved["manifest_id"], cancel)
            cloud_notes.import_operations(lib, drive, saved["manifest_id"], cancel)
        fingerprint = drive_sync.fingerprint(lib, cancel)
        # Navigation alone does not trigger another upload. Verify the previous manifest still exists.
        if (not force and saved.get("web_ink_version") == 1 and saved.get("web_reading_version") == 1
                and saved.get("fingerprint") == fingerprint and saved.get("manifest_id")):
            drive.json(API + "/" + saved["manifest_id"] + "?fields=id")
            saved["error"] = None
            save_state(lib.root, saved)
            return {"uploaded": 0, "files": saved.get("files", 0)}
        # Each Windows library owns its own folder; other PCs cannot silently replace its manifest.
        if not saved.get("folder_id"):
            saved["folder_id"] = drive.json(API, method="POST", value={"name": "Papeer Library",
                "mimeType": "application/vnd.google-apps.folder"})["id"]
            save_state(lib.root, saved)
        folder = saved["folder_id"]
        existing = {item["name"]: item for item in drive.list(f"'{folder}' in parents")}
        with tempfile.TemporaryDirectory(prefix="papeer-cloud-") as directory:
            target = Path(directory)
            progress("Web閲覧用のデータを準備しています…")
            manifest = snapshot(lib, target, cancel)
            paths = sorted(path for path in target.rglob("*") if path.is_file())
            entries = {}
            uploaded = 0
            for index, path in enumerate(paths):
                check_cancel(cancel)
                progress(f"Google Driveへアップロード {index + 1}/{len(paths)}")
                with path.open("rb") as stream:
                    digest = hashlib.file_digest(stream, "sha256").hexdigest()
                name = "blob-" + digest
                remote = existing.get(name)
                if (remote is None or int(remote.get("size", -1)) != path.stat().st_size
                        or remote.get("sha256Checksum") != digest):
                    file_id = drive.upload(path, {"name": name, "parents": [folder]}, cancel)
                    existing[name] = {"id": file_id, "size": path.stat().st_size, "sha256Checksum": digest}
                    uploaded += 1
                else:
                    file_id = remote["id"]
                entries[path.relative_to(target).as_posix()] = {"id": file_id, "sha256": digest,
                    "size": path.stat().st_size, "mime": mimetypes.guess_type(path.name)[0] or "application/octet-stream"}
            check_cancel(cancel)
            timestamp = datetime.now(timezone.utc).isoformat()
            manifest.update({"files": entries, "updated_at": timestamp, "revision": uuid.uuid4().hex, "folder_id": folder})
            manifest_path = target / "manifest.json"
            atomic_write_text(manifest_path, json.dumps(manifest, ensure_ascii=False))
            previous = existing.get("papeer-library.json")
            metadata = {"name": "papeer-library.json", "properties": {"papeer": "library-v1"}}
            if not previous:
                metadata["parents"] = [folder]
            manifest_id = drive.upload(manifest_path, metadata, cancel, previous["id"] if previous else None)
        saved.update({"last_upload": timestamp, "error": None, "fingerprint": fingerprint,
                      "manifest_id": manifest_id, "files": len(entries), "web_ink_version": 1, "web_reading_version": 1})
        save_state(lib.root, saved)
        return {"uploaded": uploaded, "files": len(entries)}
    except Exception:  # Preserve the old published manifest; surface the original safe job error.
        saved["error"] = "アップロードが完了していません。前回のWeb閲覧データはそのままです。再試行してください。"
        save_state(lib.root, saved)
        raise
