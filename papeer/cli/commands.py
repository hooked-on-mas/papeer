"""The commands: each builds its request, runs the job if there is one, and prints the result.

Every command is HTTP to the sidecar (papeer/cli/__init__.py): one request of /api/commands/* each (docs/
restructure-cli.md §4.3), and for translate and summarize also the AI job (/api/ai/sources/...). A command
returns the exit code (0 for success); a failure it wants to report is a CliError, which main() prints.
"""
from __future__ import annotations

import argparse
import base64
import glob
import hashlib
import json
import math
import os
from pathlib import Path
import time
from typing import Any, Callable
import urllib.parse

from papeer.cli import setup_path
from papeer.cli.client import ApiError, CliError, Session, Target
from papeer.cli.connect import EXIT_NO_SIDECAR, Connector
from papeer.cli.guide import GUIDE
from papeer.cli.jobs import EXIT_INTERRUPTED, JobInfo, run_job
from papeer.cli.output import Output, page_ranges, table
from papeer.infra.fileio import atomic_write_bytes

COMMANDS = "/api/commands/"
# One request does a whole command (a folder of PDFs, a search through every PDF): no short limit.
COMMAND_TIMEOUT = 1800.0
LAUNCHER_LABELS = {"app": "Papeer のウィンドウ", "dev": "開発用の sidecar", "cli": "ヘッドレス（CLI が起動）"}
STORAGE_LABELS = {"local": "このPC", "google-drive": "Google ドライブ"}
# What `sync` and `--sync` wait for at most (seconds), and the most jobs one library's wait may start in a row
# (a job that joined a shorter one is followed by another for the time that is left).
SYNC_TIMEOUT = 600.0
MAX_SYNC_ROUNDS = 50
EXIT_SYNC_INCOMPLETE = 6
BIBLIOGRAPHY_FIELDS = ("author", "year", "venue", "doi", "arxiv_id")
JOB_STATUS_LABELS = {"running": "実行中", "succeeded": "成功", "failed": "失敗", "cancelled": "中止"}
IMAGE_EXTENSIONS = {"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
                    "image/svg+xml": ".svg", "image/bmp": ".bmp", "image/avif": ".avif"}


class Context:
    """What a command works with: the output, the arguments, and (once asked for) the connection."""

    def __init__(self, out: Output, args: argparse.Namespace, connector: Connector | None = None,
                 session: Session | None = None) -> None:
        self.out = out
        self.args = args
        self.connector = connector
        self._session = session

    def session(self, spawn: bool = True) -> Session:
        """The connection (made on first use). `spawn` False: never start a headless sidecar for it."""
        if self._session is None:
            if self.connector is None:
                raise CliError("接続先がありません。", EXIT_NO_SIDECAR)
            self._session = self.connector.connect(spawn=spawn)
        return self._session

    def call(self, route: str, body: dict[str, Any] | None = None, *, library: bool = True,
             idempotent: bool = True) -> dict[str, Any]:
        """POST /api/commands/<route> (with --library); the answer {data, sync, warnings}."""
        payload = dict(body or {})
        if library:
            payload["library"] = self.args.library
        return self.session().post(COMMANDS + route, payload, timeout=COMMAND_TIMEOUT, idempotent=idempotent)

    def done(self, answer: dict[str, Any], text: str | Callable[[], str], warnings: list[str] | None = None) -> int:
        """Print the result of a command that `call` answered; the exit code.

        With --sync, a write to a Google ドライブ library waits for the library to be sent (up to SYNC_TIMEOUT
        seconds): what is not sent by then is exit code 6, the result still ok (it is saved here)."""
        sync: dict[str, Any] = dict(answer.get("sync") or {"state": "none", "pending": 0})
        library: str | None = sync.pop("library", None)
        notes = [*(warnings or []), *answer.get("warnings", [])]
        code = 0
        if getattr(self.args, "sync", False) and library is not None:
            sync, more, code = self._send(library, sync)
            notes += more
        self.out.emit(answer["data"], text, sync=sync, warnings=notes)
        return code

    def _send(self, library: str, sync: dict[str, Any], timeout: float = SYNC_TIMEOUT) -> tuple[dict[str, Any], list[str], int]:
        """--sync after a write: (the new sync state, notes, exit code). The write is saved whatever happens here."""
        try:
            outcome = sync_library(self, library, timeout, pull_only=False)
        except CliError as error:
            if error.exit_code == EXIT_INTERRUPTED:
                raise
            return {**sync, "state": "pending"}, [f"保存しましたが、送信できませんでした: {error.message}"], EXIT_SYNC_INCOMPLETE
        pending = outcome["pending"] if outcome.get("measured") else sync.get("pending", 0)
        state = {"state": "uploaded" if outcome["complete"] else "pending", "pending": pending}
        if outcome["complete"]:
            return state, [], 0
        return state, [_incomplete_note(outcome, pull_only=False, pending=pending)], EXIT_SYNC_INCOMPLETE


def _label(storage: str) -> str:
    return STORAGE_LABELS.get(storage, storage)


# --- status, libraries ---

def cmd_status(ctx: Context) -> int:
    answer = ctx.call("status", library=False)
    info = ctx.session().get("/api/instance")
    data = answer["data"]
    info = info if isinstance(info, dict) else {}
    data["sidecar"] = {**data["sidecar"], "pid": info.get("pid"), "port": info.get("port"),
                       "idleExit": info.get("idle_exit")}
    sidecar, libraries, jobs = data["sidecar"], data["libraries"], data["jobs"]
    warnings = [f"「{row['title']}」に競合が {row['conflicts']} 件あります。アプリで直してください。"
                for row in libraries if row.get("conflicts")]

    def text() -> str:
        label = LAUNCHER_LABELS.get(str(sidecar.get("launcher")), str(sidecar.get("launcher") or "不明"))
        lines = [f"接続先: {label}  ポート {sidecar['port']}  pid {sidecar['pid']}  版 {sidecar['version']}"]
        if sidecar.get("idleExit"):
            lines.append(f"        何も依頼がなければ {sidecar['idleExit']:g} 秒で終了します。")
        lines.append(f"保存場所: {sidecar.get('home') or '標準の場所'}")
        if libraries:
            lines.append("ライブラリ:")
            rows = [[row["id"], _label(row["storage"]), *("-" if row[key] is None else str(row[key])
                                                           for key in ("items", "pendingUploads", "conflicts")), row["title"]]
                    for row in libraries]
            lines.append(_indent(table(rows, ["ID", "保存先", "資料", "未送信", "競合", "題名"])))
        else:
            lines.append("ライブラリ: まだありません（アプリで作成してください）。")
        if jobs:
            lines.append(f"実行中のジョブ: {len(jobs)} 件")
            lines.append(_indent(jobs_table(jobs)))
        else:
            lines.append("実行中のジョブ: なし")
        return "\n".join(lines)

    return ctx.done(answer, text, warnings)


def _indent(text: str, prefix: str = "  ") -> str:
    return "\n".join(prefix + line for line in text.splitlines())


def cmd_library_list(ctx: Context) -> int:
    answer = ctx.call("library/list", library=False)
    rows = [[row["id"], _label(row["storage"]), "既定" if row["default"] else "", row["title"]] for row in answer["data"]]
    return ctx.done(answer, table(rows, ["ID", "保存先", "", "題名"]) if rows else "ライブラリがありません。")


# --- reading ---

def _items_text(rows: list[dict[str, Any]], with_folder: bool) -> str:
    if not rows:
        return "資料がありません。"
    headers = ["ID", "種類", "ページ", "訳", "要約", "既読", *(["フォルダー"] if with_folder else []), "タグ", "題名"]
    body = [[row["id"], row["kind"], "" if row["pageCount"] is None else str(row["pageCount"]),
             "" if row["translatedPages"] is None else str(row["translatedPages"]),
             "あり" if row["summaryId"] else "", "既読" if row["read"] else "",
             *([row["folder"]["path"] or "/"] if with_folder else []), ", ".join(row["tags"]), row["title"]] for row in rows]
    return table(body, headers)


def cmd_ls(ctx: Context) -> int:
    args = ctx.args
    answer = ctx.call("ls", {"folder": args.folder, "kind": args.kind, "all": args.all, "owner": args.owner,
                             "tags": args.tag, "untagged": args.untagged})
    with_folder = args.all or args.owner is not None or bool(args.tag) or args.untagged
    return ctx.done(answer, _items_text(answer["data"], with_folder=with_folder))


def cmd_folders(ctx: Context) -> int:
    answer = ctx.call("folders")
    rows = [[row["id"], str(row["items"]), row["path"]] for row in answer["data"]]
    return ctx.done(answer, table(rows, ["ID", "資料", "パス"]) if rows else "フォルダーがありません。")


def _show_text(data: dict[str, Any]) -> str:
    folder = data["folder"]
    lines = [f"題名: {data['title']}", f"ID: {data['id']}", f"種類: {data['kind']}",
             f"フォルダー: {folder['path'] or '（一番上）'}" + (f"  {folder['id']}" if folder["id"] else "")]
    if data["ownerId"]:
        lines.append(f"付属先: {data['ownerId']}")
    lines.append(f"タグ: {', '.join(data['tags']) or 'なし'}")
    lines.append("既読: " + ("はい" if data["read"] else "いいえ"))
    if data["pageCount"] is not None:
        translated = data["translatedPageNumbers"]
        lines.append(f"ページ: {data['pageCount']}" + (f"  訳文あり: p.{page_ranges(translated)}" if translated else ""))
    if data["summaryId"]:
        lines.append(f"要約: {data['summaryId']}")
    bibliography = {key: value for key, value in data["bibliography"].items() if value}
    if bibliography:
        lines.append("書誌: " + "  ".join(f"{key}={value}" for key, value in bibliography.items()))
    if data["annotationCounts"]:
        lines.append("書き込み: " + "  ".join(f"{key} {count}" for key, count in data["annotationCounts"].items()))
    for child in data["children"]:
        lines.append(f"付属: {child['id']}  {child['kind']}{'（要約）' if child['summary'] else ''}  {child['title']}")
    for link in data["links"]:
        lines.append(f"リンク: {link['id']}  {link['kind']}  {link['title']}")
    return "\n".join(lines)


def cmd_show(ctx: Context) -> int:
    answer = ctx.call("show", {"id": ctx.args.id})
    return ctx.done(answer, lambda: _show_text(answer["data"]))


def cmd_text(ctx: Context) -> int:
    answer = ctx.call("text", {"id": ctx.args.id, "pages": ctx.args.pages, "side": ctx.args.side})
    blocks = [f"--- p.{row['page']} ---\n" + ("（訳文なし）" if row["text"] is None else row["text"].rstrip("\n"))
              for row in answer["data"]["pages"]]
    return ctx.done(answer, "\n\n".join(blocks))


def cmd_annotations(ctx: Context) -> int:
    answer = ctx.call("annotations", {"id": ctx.args.id, "pages": ctx.args.pages, "kind": ctx.args.kind})
    rows = [[row["id"], row["kind"], "訳" if row["side"] == "translation" else "原", "" if row["page"] is None else str(row["page"]),
             row["color"] or "", row["quote"] or "", row["text"] or ""] for row in answer["data"]]
    return ctx.done(answer, table(rows, ["ID", "種類", "面", "p", "色", "引用", "本文"]) if rows else "書き込みがありません。")


def _export_images(directory: Path, images: list[dict[str, Any]]) -> None:
    """Write the images' bytes into `directory` and replace them in `images` by the file's path."""
    try:
        directory.mkdir(parents=True, exist_ok=True)
        for image in images:
            data = image.pop("dataBase64", None)
            if data is None:
                continue  # Not on this PC: the sidecar said so in the warnings.
            path = directory.absolute() / (image["resourceId"] + IMAGE_EXTENSIONS.get(image.get("mediaType") or "", ".bin"))
            atomic_write_bytes(path, base64.b64decode(data))
            image["file"] = str(path)
    except OSError as error:
        raise CliError(f"画像を書き出せません: {directory}（{error.strerror or error}）", code="usage") from None


def _note_text(data: dict[str, Any]) -> str:
    lines = [f"題名: {data['title']}", f"ID: {data['id']}", f"版: {data['version']}"]
    if data["content"] is None:
        lines.append(f"手書きノート: {data['pageCount']} ページ")
        if data["annotationCounts"]:
            lines.append("書き込み: " + "  ".join(f"{key} {count}" for key, count in data["annotationCounts"].items()))
        return "\n".join(lines)
    for image in data["images"]:
        lines.append(f"画像: {image['uri']}" + (f"  {image['file']}" if image.get("file") else ""))
    return "\n".join([*lines, "", data["content"].rstrip("\n")])


def _read_note(ctx: Context, route: str) -> int:
    export = ctx.args.export_images
    answer = ctx.call(route, {"id": ctx.args.id, "imageData": export is not None})
    if export is not None:
        _export_images(Path(export), answer["data"].get("images", []))
    return ctx.done(answer, lambda: _note_text(answer["data"]))


def cmd_note_show(ctx: Context) -> int:
    return _read_note(ctx, "note/show")


def cmd_summary(ctx: Context) -> int:
    return _read_note(ctx, "summary")


def cmd_search(ctx: Context) -> int:
    args = ctx.args
    body = {"query": " ".join(args.query), "fulltext": args.fulltext, "kind": args.kind}
    if args.limit is not None:
        body["limit"] = args.limit
    answer = ctx.call("search", body)
    rows = [[row["id"], row["where"], "" if row["page"] is None else str(row["page"]), row["title"], row["snippet"]]
            for row in answer["data"]]
    return ctx.done(answer, table(rows, ["ID", "場所", "p", "題名", "抜粋"]) if rows else "見つかりませんでした。")


# --- writing ---

def _pdf_files(values: list[str], recursive: bool) -> list[str]:
    """The PDFs the arguments name, as absolute paths: files, patterns (cmd and PowerShell do not expand
    them), and with -r the PDFs below a folder. A file that does not exist is left for the sidecar to report."""
    found: list[Path] = []
    for value in values:
        path = Path(value).expanduser()
        if not path.exists() and any(char in value for char in "*?["):
            matches = sorted(glob.glob(str(path), recursive=True))
            if not matches:
                raise CliError(f"一致するファイルがありません: {value}", code="not-found")
            found += [Path(match) for match in matches]
        else:
            found.append(path)
    pdfs: list[Path] = []
    for path in found:
        if not path.is_dir():
            pdfs.append(path)
        elif not recursive:
            raise CliError(f"フォルダーです: {path}", code="usage", hint="中の PDF をすべて追加するには -r を付けてください。")
        else:
            inside = sorted(child for child in path.rglob("*") if child.suffix.lower() == ".pdf" and child.is_file())
            if not inside:
                raise CliError(f"PDF がありません: {path}", code="not-found")
            pdfs += inside
    return list(dict.fromkeys(os.path.abspath(path) for path in pdfs))


def cmd_add(ctx: Context) -> int:
    args = ctx.args
    answer = ctx.call("add", {"paths": _pdf_files(args.paths, args.recursive), "folder": args.folder, "title": args.title})
    rows = [[{"added": "追加", "exists": "既存"}.get(row["status"], row["status"]), row["id"], row["title"], row["path"]]
            for row in answer["data"]]
    return ctx.done(answer, table(rows, ["状態", "ID", "題名", "ファイル"]))


def _note_input(ctx: Context) -> dict[str, Any]:
    """--file (the sidecar reads it) or --stdin (read here; its relative images are from the folder we are in)."""
    if ctx.args.file is not None:
        return {"file": os.path.abspath(os.path.expanduser(ctx.args.file))}
    try:
        return {"content": ctx.out.read_input(), "baseDir": os.getcwd()}
    except UnicodeDecodeError:
        raise CliError("標準入力は UTF-8 のテキストにしてください。", code="usage") from None


def cmd_note_create(ctx: Context) -> int:
    args = ctx.args
    answer = ctx.call("note/create", {"title": args.title, "owner": args.owner, "folder": args.folder, **_note_input(ctx)},
                      idempotent=False)
    return ctx.done(answer, f"作成しました: {answer['data']['id']}  版 {answer['data']['version']}")


def cmd_note_edit(ctx: Context) -> int:
    args = ctx.args
    body = {"id": args.id, "expectVersion": args.expect_version, "allowEmpty": args.allow_empty, **_note_input(ctx)}
    answer = ctx.call("note/edit", body, idempotent=False)
    return ctx.done(answer, f"更新しました: {answer['data']['id']}  版 {answer['data']['version']}")


def cmd_note_append(ctx: Context) -> int:
    answer = ctx.call("note/append", {"id": ctx.args.id, **_note_input(ctx)}, idempotent=False)
    return ctx.done(answer, f"書き足しました: {answer['data']['id']}  版 {answer['data']['version']}")


def cmd_rename(ctx: Context) -> int:
    answer = ctx.call("rename", {"id": ctx.args.id, "title": ctx.args.title})
    return ctx.done(answer, f"改名しました: {answer['data']['title']}  {answer['data']['id']}")


def cmd_move(ctx: Context) -> int:
    answer = ctx.call("mv", {"ids": ctx.args.ids, "to": ctx.args.to})
    moved = answer["data"]["moved"]
    return ctx.done(answer, f"移動しました: {len(moved)} 件" if moved else "移動する資料はありません（すでにそこにあります）。")


def _edited_text(data: dict[str, Any], dry_run: bool) -> str:
    """What tag, biblio and apply changed (or would): a line per item, and one per tag list, field or folder."""
    if not data["changes"]:
        return "変わる資料はありません（すでにその内容です）。"
    lines = [f"変更すると: {len(data['changes'])} 件（何も変えていません）" if dry_run else f"変更しました: {len(data['changes'])} 件"]
    for row in data["changes"]:
        lines.append(f"{row['id']}  {row['title']}")
        before, after = row["before"], row["after"]
        if "tags" in after:
            lines.append(f"  タグ: {', '.join(before['tags']) or 'なし'} → {', '.join(after['tags']) or 'なし'}")
        for field, value in after.get("bibliography", {}).items():
            lines.append(f"  {field}: {before['bibliography'][field] or 'なし'} → {value or 'なし'}")
        if "folder" in after:
            lines.append(f"  フォルダー: {before['folder']['path'] or '/'} → {after['folder']['path'] or '/'}")
    return "\n".join(lines)


def _edited(ctx: Context, route: str, body: dict[str, Any]) -> int:
    dry_run = ctx.args.dry_run
    # Sent again after it was saved, it would change nothing and answer an empty `revert`.
    answer = ctx.call(route, {**body, "dryRun": dry_run}, idempotent=dry_run)
    return ctx.done(answer, lambda: _edited_text(answer["data"], dry_run))


def cmd_tag_list(ctx: Context) -> int:
    answer = ctx.call("tag/list")
    rows = [[str(row["items"]), row["tag"]] for row in answer["data"]]
    return ctx.done(answer, table(rows, ["資料", "タグ"]) if rows else "タグはまだありません。")


def cmd_tag_edit(ctx: Context) -> int:
    return _edited(ctx, "tag/edit", {"mode": ctx.args.tag_command, "ids": ctx.args.ids, "tags": ctx.args.tag})


def cmd_tag_rename(ctx: Context) -> int:
    return _edited(ctx, "tag/rename", {"old": ctx.args.old, "new": ctx.args.new})


def cmd_biblio_set(ctx: Context) -> int:
    values = {field: value for field in BIBLIOGRAPHY_FIELDS if (value := getattr(ctx.args, field)) is not None}
    if not values:
        raise CliError("書誌の項目を 1 つ以上指定してください。", code="usage",
                       hint="--author --year --venue --doi --arxiv のどれか。\"\" を渡すとその項目を消します。")
    return _edited(ctx, "biblio/set", {"id": ctx.args.id, "values": values})


def _entries(ctx: Context) -> list[Any]:
    """The changes `apply` was given: a JSON list, from --file or --stdin."""
    try:
        text = ctx.out.read_input() if ctx.args.file is None else Path(ctx.args.file).expanduser().read_text("utf-8-sig")
        entries = json.loads(text)
    except FileNotFoundError:
        raise CliError(f"ファイルが見つかりません: {ctx.args.file}", code="not-found") from None
    except OSError as error:
        raise CliError(f"ファイルを読めません: {ctx.args.file}（{error.strerror or error}）", code="usage") from None
    except UnicodeDecodeError:
        raise CliError("変更の JSON は UTF-8 にしてください。", code="usage") from None
    except ValueError as error:
        raise CliError(f"変更の JSON を読めません: {error}", code="usage") from None
    if not isinstance(entries, list):
        raise CliError("変更は JSON の配列にしてください。", code="usage",
                       hint='例: [{"id": "…", "addTags": ["強化学習"], "bibliography": {"year": "2024"}, "folder": "A/B"}]')
    return entries


def cmd_apply(ctx: Context) -> int:
    return _edited(ctx, "apply", {"entries": _entries(ctx)})


def cmd_folder_create(ctx: Context) -> int:
    answer = ctx.call("folder/create", {"path": ctx.args.path})
    return ctx.done(answer, f"フォルダー: {answer['data']['path']}  {answer['data']['id']}")


def cmd_folder_move(ctx: Context) -> int:
    args = ctx.args
    answer = ctx.call("folder/move", {"id": args.id, "parent": args.to, "dryRun": args.dry_run})
    return ctx.done(answer, ("移動すると: " if args.dry_run else "移動しました: ") + answer["data"]["path"]
                    + ("（何も変えていません）" if args.dry_run else ""))


def cmd_folder_delete(ctx: Context) -> int:
    args = ctx.args
    answer = ctx.call("folder/delete", {"id": args.id, "dryRun": args.dry_run}, idempotent=args.dry_run)
    data = answer["data"]
    lines = [("削除すると: " if args.dry_run else "削除しました: ") + data["path"] + ("（何も変えていません）" if args.dry_run else ""),
             f"中身は {data['parent']['path'] or '一番上'} へ移ります: フォルダー {len(data['folders'])} 件、資料 {len(data['items'])} 件"]
    return ctx.done(answer, "\n".join(lines))


def _deleted_text(data: dict[str, Any], dry_run: bool) -> str:
    rows = [[item["id"], item["kind"], item["title"]] for item in data["items"]]
    head = ("削除の対象（何も削除していません）:" if dry_run else
            f"削除しました: {len(rows)} 件。戻すには restore {data['deletionId']}")
    return head + "\n" + table(rows, ["ID", "種類", "題名"])


def cmd_delete(ctx: Context) -> int:
    args = ctx.args
    answer = ctx.call("delete", {"ids": args.ids, "dryRun": args.dry_run, "force": args.force}, idempotent=args.dry_run)
    return ctx.done(answer, _deleted_text(answer["data"], args.dry_run))


def cmd_restore(ctx: Context) -> int:
    answer = ctx.call("restore", {"deletionId": ctx.args.deletion_id}, idempotent=False)
    return ctx.done(answer, f"戻しました: {len(answer['data']['restored'])} 件")


# --- translate, summarize ---

def _prepare(ctx: Context, kind: str, **body: Any) -> dict[str, Any]:
    """prepare-source: what the command has to do (nothing, register what the AI work holds, or run the job)."""
    args = ctx.args
    answer = ctx.call("ai/prepare-source", {"id": args.id, "kind": kind, "model": args.model, "effort": args.effort, **body})
    return answer["data"]


def _start_job(session: Session, sha256: str, kind: str, body: dict[str, Any]) -> str:
    try:
        return str(session.post(f"/api/ai/sources/{sha256}/{kind}", body, timeout=COMMAND_TIMEOUT)["job_id"])
    except ApiError as error:
        if error.status != 409:
            raise
        running = [job for job in session.get("/api/jobs") if job.get("paper_id") == sha256[:32]]
        raise CliError("この PDF の AI ジョブがすでに実行中です。", code="conflict",
                       hint="job wait で終わるのを待ってから、もう一度実行してください。",
                       details={"jobId": running[0]["job_id"]} if running else None) from None


def _run_ai_job(ctx: Context, sha256: str, kind: str, body: dict[str, Any]) -> JobInfo:
    """Start the job and wait for it (Ctrl+C cancels it); a job that did not succeed is an `ai-failed` exit."""
    job = run_job(ctx.session(), lambda session: _start_job(session, sha256, kind, body), out=ctx.out,
                  reconnects=0 if ctx.args.no_resume else 2)
    if not job.succeeded:
        cancelled = job.status == "cancelled"
        raise CliError(job.error or ("AI のジョブが中止されました。" if cancelled else "AI のジョブが失敗しました。"),
                       code="internal" if cancelled else "ai-failed", details={"jobId": job.job_id})
    return job


def _translation_warnings(result: Any) -> list[str]:
    """What the job did not translate (its report: skipped_pages, page_errors, skipped_block_pages)."""
    if not isinstance(result, dict):
        return []
    warnings = []
    skipped = result.get("skipped_pages") or []
    errors = result.get("page_errors") or {}
    if not result.get("translated_pages"):
        reason = next(iter(errors.values()), "")
        raise CliError("翻訳できたページがありません。" + (f"（{reason}）" if reason else ""), code="ai-failed",
                       details={"skippedPages": skipped})
    if skipped:
        reason = next(iter(errors.values()), "")
        warnings.append(f"PDF の p.{page_ranges(skipped)} は翻訳できず、原文のままです。" + (f"（{reason}）" if reason else ""))
    if result.get("skipped_block_pages"):
        warnings.append(f"PDF の p.{page_ranges(result['skipped_block_pages'])} に、翻訳できず原文のままの段落があります。")
    return warnings


def cmd_translate_file(ctx: Context) -> int:
    """Use the reader's AI endpoints directly, without creating or replacing a library entry."""
    args = ctx.args
    source, output = args.source, args.output
    if not source.is_file():
        raise CliError(f"原文 PDF が見つかりません: {source}", code="not-found")
    if output.exists() or output.is_symlink():
        raise CliError(f"保存先は既に存在します。新しいファイル名を指定してください: {output}", code="conflict")
    if not output.parent.is_dir() or output.suffix.lower() != ".pdf":
        raise CliError("保存先には既存のフォルダー内の .pdf ファイル名を指定してください。", code="usage")
    if not 0 < source.stat().st_size <= 128 * 1024 * 1024:
        raise CliError("PDF が空か、大きすぎます（128 MB まで）。", code="usage")
    original = source.read_bytes()
    digest = hashlib.sha256(original).hexdigest()
    route = f"/api/ai/sources/{digest}"
    session = ctx.session()
    session.request("PUT", route, body=original, timeout=COMMAND_TIMEOUT)
    job = _run_ai_job(ctx, digest, "translate", {"pages": None, "model": args.model, "effort": args.effort})
    warnings = _translation_warnings(job.result)
    small_text_pages = sorted({item["page"] for item in job.result.get("readability_warnings", [])})
    if small_text_pages:
        warnings.append(f"PDF の p.{page_ranges(small_text_pages)} に文字の小さい箇所があります。")
    translation = session.get(route, timeout=COMMAND_TIMEOUT)["translation"]
    if not translation:
        raise CliError("完成した訳文 PDF がありません。", code="ai-failed")
    pdf = session.get(route + "/translated.pdf", timeout=COMMAND_TIMEOUT)
    if not pdf.startswith(b"%PDF-") or hashlib.sha256(pdf).hexdigest() != translation["pdf_sha256"]:
        raise CliError("訳文 PDF の内容を確認できなかったため、保存しませんでした。", code="ai-failed")
    try:
        with output.open("xb") as stream:
            stream.write(pdf)
    except FileExistsError:
        raise CliError(f"保存先は既に存在します: {output}", code="conflict") from None
    result = {"output": str(output.resolve()), "translatedPages": len(translation["translated_pages"]),
              "smallTextPages": small_text_pages}
    ctx.out.emit(result, f"訳文 PDF を保存しました: {output}", warnings=warnings)
    return 0


def cmd_translate(ctx: Context) -> int:
    args = ctx.args
    prepared = _prepare(ctx, "translate", pages=args.pages, replace=args.replace)
    notes: list[str] = []
    if prepared["action"] == "none":
        result = {"id": prepared["id"], "translatedPages": prepared["translatedPages"], "registered": False}
        ctx.out.emit(result, f"訳文はすでにあります（{prepared['translatedPages']} ページ）。AI に訳し直させるには、別の --model と --replace を付けます。")
        return 0
    if prepared["action"] == "generate":
        body = {"pages": prepared["pages"], "model": args.model, "effort": args.effort}
        if args.no_wait:
            job_id = _start_job(ctx.session(), prepared["sha256"], "translate", body)
            ctx.out.emit({"id": prepared["id"], "jobId": job_id, "translatedPages": prepared["translatedPages"],
                          "registered": False},
                         f"翻訳を始めました（ジョブ {job_id}）。終わったら、同じコマンドをもう一度実行すると反映します。")
            return 0
        notes = _translation_warnings(_run_ai_job(ctx, prepared["sha256"], "translate", body).result)
    elif args.model or args.effort:
        notes = ["翻訳済みの結果を反映しました（--model・--effort は使っていません）。"]
    answer = ctx.call("ai/register-translation", {"id": prepared["id"], "replace": args.replace}, idempotent=True)
    data = answer["data"]
    return ctx.done(answer, f"訳文を反映しました（{data['translatedPages']} ページ）。" if data["registered"]
                    else f"訳文はすでに反映されています（{data['translatedPages']} ページ）。", notes)


def cmd_summarize(ctx: Context) -> int:
    args = ctx.args
    if args.replace and args.no_wait:
        # Running the command again after `job wait` would make another summary instead of saving this one.
        raise CliError("--replace と --no-wait は一緒に指定できません。", code="usage")
    prepared = _prepare(ctx, "summary", pages=args.pages, replace=args.replace)
    notes: list[str] = []
    if prepared["action"] == "none":
        ignored = args.pages or args.full or args.model or args.effort
        ctx.out.emit({"id": prepared["id"], "noteId": prepared["noteId"], "status": "exists"},
                     f"要約はすでにあります（ノート {prepared['noteId']}）。作り直していません。作り直すには --replace を付けます。",
                     warnings=["今ある要約ノートは作り直していません（指定は使っていません）。作り直すには --replace を付けてください。"]
                     if ignored else [])
        return 0
    if prepared["action"] == "generate":
        body = {"pages": prepared["pages"], "full_document": args.full, "model": args.model, "effort": args.effort}
        if args.no_wait:
            job_id = _start_job(ctx.session(), prepared["sha256"], "summary", body)
            ctx.out.emit({"id": prepared["id"], "noteId": None, "jobId": job_id, "status": "started"},
                         f"要約を始めました（ジョブ {job_id}）。終わったら、同じコマンドをもう一度実行すると反映します。")
            return 0
        _run_ai_job(ctx, prepared["sha256"], "summary", body)
    elif args.pages or args.full or args.model or args.effort:
        notes = ["生成済みの要約を反映しました（ページ・モデルの指定は使っていません）。"]
    answer = ctx.call("ai/save-summary", {"id": prepared["id"], "replace": args.replace})
    data = answer["data"]
    text = ("要約を作りました" if data["status"] == "created" else "要約はすでにあります") + f"（ノート {data['noteId']}）。"
    if data.get("deletionId"):
        text += f"前の要約は削除しました（戻すには restore {data['deletionId']}）。"
    elif "deletionId" in data:
        notes.append("前の要約を削除できませんでした。新しい要約は保存されていて、この PDF の要約になっています。")
    return ctx.done(answer, text, notes)


# --- sync ---

def _incomplete_note(outcome: dict[str, Any], *, pull_only: bool, pending: int | None = 0) -> str:
    title = outcome.get("title") or outcome["id"]
    if outcome.get("error"):
        reason = f"（{outcome['error']}）"
    elif outcome.get("stopped"):
        reason = "（同期が止められました）"
    else:
        reason = "（時間切れです）"
    if pull_only:
        return f"「{title}」の受信が終わっていません{reason}。同じコマンドをもう一度実行すると、続きから受け取ります。"
    if pending is None:
        return (f"「{title}」の送信が終わっていません{reason}。"
                "保存されている変更は、同じコマンド（sync）をもう一度実行すると続きから送ります。")
    return (f"「{title}」の送信が終わっていません{reason}。残り {pending} 件は保存されています。"
            "同じコマンド（sync）をもう一度実行すると、続きから送ります。")


def sync_library(ctx: Context, selector: str | None, timeout: float, *, pull_only: bool) -> dict[str, Any]:
    """Run the sync of one library on the sidecar until it is complete, or `timeout` seconds are over.

    {id, title, pulled, uploaded, pending, complete, passes, measured} (+ error: why a job failed, local: it
    is a library of this PC and was not synced). A sync that is already
    running for the library is joined; a sync that ended at its own, shorter limit is followed by another for
    the time that is left. The sidecar's refusals (no login, no network: exit code 8) are raised.
    """
    deadline = time.monotonic() + timeout
    total: dict[str, Any] = {"id": selector, "title": None, "passes": 0, "pulled": 0, "uploaded": 0,
                              "pending": 0, "measured": False, "complete": False}
    for _ in range(MAX_SYNC_ROUNDS):
        left = max(deadline - time.monotonic(), 1.0)
        first: list[str | None] = []

        def start(session: Session, left: float = left) -> str | None:
            data = session.post(COMMANDS + "sync", {"library": selector, "timeout": left, "pullOnly": pull_only},
                                timeout=COMMAND_TIMEOUT)["data"]
            total["id"], total["title"] = data["id"], data["title"]
            return data["jobId"]

        first.append(start(ctx.session()))
        if first[0] is None:  # A library of this PC: nothing to sync.
            total.update(complete=True, local=True)
            return total

        def submit(session: Session, first: list[str | None] = first) -> str:
            # A sidecar that went away took the job with it: the same sync starts on the one that serves now.
            return str(first.pop() if first else start(session))

        job = run_job(ctx.session(), submit, out=ctx.out, reconnects=0 if ctx.args.no_resume else 2)
        if not job.succeeded:
            total["error"] = job.error or "同期のジョブが失敗しました"
            total["measured"] = False
            return total
        result = job.result or {}
        total["passes"] += result.get("passes", 0)
        total["pulled"] += result.get("read", 0)
        total["uploaded"] += result.get("uploaded", 0)
        total["pending"] = result.get("pending", 0)
        total["measured"] = total["passes"] > 0
        total["complete"] = bool(result.get("complete"))
        total["stopped"] = bool(result.get("stopped"))
        if total["complete"] or total["stopped"] or not result.get("timedOut") or time.monotonic() >= deadline:
            return total
    return total


def cmd_sync(ctx: Context) -> int:
    """Receive what the other devices wrote and send what this PC has not sent, for one library (--library) or
    for every Google ドライブ library; exit code 6 when it did not get to the end (what is saved stays saved)."""
    args = ctx.args
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        raise CliError("--timeout には 0 より大きい有限の秒数を指定してください。", code="usage")
    if args.library is not None:
        selectors: list[str | None] = [args.library]
    else:
        rows = ctx.session().post(COMMANDS + "library/list", {})["data"]
        selectors = [row["id"] for row in rows if row["storage"] == "google-drive"]
    deadline = time.monotonic() + args.timeout
    results: list[dict[str, Any]] = []
    warnings: list[str] = []
    refused: CliError | None = None
    for selector in selectors:
        try:
            outcome = sync_library(ctx, selector, max(deadline - time.monotonic(), 1.0), pull_only=args.pull_only)
        except CliError as error:
            if args.library is not None or error.exit_code != 8:
                raise
            refused = refused or error  # One library the window does not have open does not stop the others.
            warnings.append(f"{selector}: {error.message}")
            continue
        if outcome.get("local"):
            warnings.append(f"「{outcome['title']}」はこの PC のライブラリなので、同期しません。")
        else:
            results.append(outcome)
    if refused is not None and not results:
        raise refused
    if not selectors:
        warnings.append("Google ドライブのライブラリがありません。")
    incomplete = [row for row in results if not row["complete"]]
    for row in incomplete:
        warnings.append(_incomplete_note(row, pull_only=args.pull_only,
                                         pending=row["pending"] if row.get("measured") else None))
    data = {"libraries": [{key: row[key] for key in ("id", "title", "pulled", "uploaded", "pending", "complete")}
                          for row in results]}
    pending = sum(row["pending"] for row in results)
    sync = {"state": "pending" if (pending or incomplete) else "uploaded", "pending": pending} if results else None

    def text() -> str:
        if not results:
            return "同期するライブラリはありません。"
        rows = [[row["id"], str(row["pulled"]), str(row["uploaded"]),
                 str(row["pending"]) if row.get("measured") else "-",
                 "完了" if row["complete"] else "途中", row["title"]] for row in results]
        return table(rows, ["ID", "受信", "送信", "送信待ち", "状態", "題名"])

    ctx.out.emit(data, text, sync=sync, warnings=warnings)
    return EXIT_SYNC_INCOMPLETE if incomplete else 0


# --- jobs ---

def jobs_table(jobs: list[dict[str, Any]]) -> str:
    rows = []
    for job in jobs:
        progress = f"{job['done']}/{job['total']}" if job.get("done") is not None and job.get("total") else ""
        rows.append([str(job.get("job_id", "")), str(job.get("kind", "")), str(job.get("paper_id") or "")[:8],
                     progress, str(job.get("message", ""))])
    return table(rows, ["ジョブ", "種類", "論文", "進捗", "内容"])


def job_text(job: dict[str, Any]) -> str:
    status = str(job.get("status", ""))
    lines = [f"ジョブ: {job.get('job_id')}", f"種類: {job.get('kind')}",
             f"状態: {JOB_STATUS_LABELS.get(status, status)}"]
    if job.get("paper_id"):
        lines.append(f"論文: {job['paper_id']}")
    if job.get("done") is not None and job.get("total"):
        lines.append(f"進捗: {job['done']}/{job['total']}")
    if job.get("message"):
        lines.append(f"内容: {job['message']}")
    if job.get("error"):
        lines.append(f"エラー: {job['error']}")
    if job.get("result") is not None:
        lines.append("結果: " + json.dumps(job["result"], ensure_ascii=False, indent=2))
    return "\n".join(lines)


def cmd_job_list(ctx: Context) -> int:
    jobs = ctx.session(spawn=False).get("/api/jobs")
    ctx.out.emit(jobs, jobs_table(jobs) if jobs else "実行中のジョブはありません。")
    return 0


JOB_GONE_HINT = ("ジョブはもう終わっています（実行中のジョブがある間、ウィンドウなしの sidecar は終了しません）。"
                 "同じ translate／summarize コマンドをもう一度実行すると、結果を反映します。")


def _job_session(ctx: Context) -> Session:
    """The sidecar that may hold a job (none is started for it); without one, what to do instead."""
    try:
        return ctx.session(spawn=False)
    except CliError as error:
        if error.exit_code == EXIT_NO_SIDECAR and not getattr(ctx.connector, "explicit_url", None):
            error.hint = JOB_GONE_HINT
        raise


def find_job(session: Session, spec: str) -> dict[str, Any]:
    """The job `spec` names: its ID, or the start of a running job's ID."""
    try:
        return session.get("/api/jobs/" + urllib.parse.quote(spec, safe=""))
    except ApiError as error:
        if error.status != 404:
            raise
        running = [job for job in session.get("/api/jobs") if str(job.get("job_id", "")).startswith(spec)]
        if len(running) != 1:
            raise CliError("ジョブが見つかりません: " + spec, code="not-found",
                           hint="終わったジョブの記録は sidecar が終了すると消えます。"
                                "同じ translate／summarize コマンドをもう一度実行すると、結果を反映します。") from None
        return running[0]


def cmd_job_show(ctx: Context) -> int:
    job = find_job(_job_session(ctx), ctx.args.job_id)
    ctx.out.emit(job, job_text(job))
    return 0


def cmd_job_wait(ctx: Context) -> int:
    """Wait for a job somebody else started (Ctrl+C stops the waiting, never the job); exit 0 when it succeeded.
    For a translation or summary job, run the same translate or summarize command after it to register."""
    session = _job_session(ctx)
    job = find_job(session, ctx.args.job_id)
    if job.get("running"):
        job = run_job(session, lambda _session: str(job["job_id"]), out=ctx.out, reconnects=0,
                      cancel_on_interrupt=False).raw
    if job.get("status") != "succeeded":
        ctx.out.text(job_text(job))
        cancelled = job.get("status") == "cancelled"
        raise CliError(str(job.get("error") or ("ジョブが中止されました。" if cancelled else "ジョブが失敗しました。")),
                       code="internal" if cancelled else "ai-failed", details={"job": job})
    ctx.out.emit(job, job_text(job))
    return 0


def cmd_job_cancel(ctx: Context) -> int:
    session = ctx.session(spawn=False)
    job = find_job(session, ctx.args.job_id)
    session.post(f"/api/jobs/{urllib.parse.quote(str(job['job_id']), safe='')}/cancel")
    ctx.out.emit({"job_id": job["job_id"], "status": "cancelling"}, f"ジョブ {job['job_id']} の中止を依頼しました。")
    return 0


# --- server, setup-path, guide ---

STOP_WAIT = 15.0
STOP_TIMEOUT = 40.0  # /shutdown answers once the jobs have stopped (up to 20 s) and the requests finished.


def cmd_server_stop(ctx: Context) -> int:
    out = ctx.out
    try:
        session = ctx.session(spawn=False)
    except CliError as error:
        if error.exit_code != EXIT_NO_SIDECAR:
            raise
        out.emit({"running": False, "stopped": False}, "起動している sidecar はありません。")
        return 0
    target: Target = session.target
    if target.launcher != "cli":
        label = LAUNCHER_LABELS.get(target.launcher or "", target.launcher or "不明")
        raise CliError(f"この sidecar は {label} のものなので止められません。Papeer のウィンドウを閉じてください。")
    session.post("/shutdown", timeout=STOP_TIMEOUT, reconnect=False)
    gone = True
    if ctx.connector is not None:
        gone = ctx.connector.wait_gone(target, STOP_WAIT)
    out.emit({"running": True, "stopped": gone, "pid": target.pid},
             "ヘッドレスの Papeer を停止しました。" if gone else "停止を依頼しました（まだ終了処理中です）。")
    return 0 if gone else 1


def cmd_setup_path(ctx: Context) -> int:
    """Needs no sidecar: it edits the user's PATH (Windows) or says how to link the exe (macOS, Linux)."""
    return setup_path.run(ctx.out, remove=bool(ctx.args.remove), executable=setup_path.installed_executable())


def cmd_guide(ctx: Context) -> int:
    ctx.out.emit({"guide": GUIDE}, GUIDE.rstrip("\n"))
    return 0


# --- maint ---

def cmd_maint_verify(ctx: Context) -> int:
    answer = ctx.call("maint/verify", library=False)
    data = answer["data"]
    if not data["ok"]:
        raise CliError("ライブラリのファイル検証で問題が見つかりました。", exit_code=1, code="internal", details=data)

    def text() -> str:
        if data.get("empty"):
            return "ライブラリはまだ作られていません（確認対象なし）。"
        lines = [
            f"検証: 正常（schema v{data['userVersion']}, DB {data['integrity']}）",
            f"資料: {data['resourcesChecked']} 件 / 準備中: {data['stagedChecked']} 件",
            f"ファイル: {data['filesTotal']} 件（{data['filesBytes']} バイト）",
        ]
        if data["unreferencedCount"]:
            lines.append(f"未参照ファイル: {data['unreferencedCount']} 件（{data['unreferencedBytes']} バイト）")
        if data["stray"] or data["scratchCount"]:
            lines.append(f"その他: 配置外 {len(data['stray'])} 件 / 一時ファイル {data['scratchCount']} 件")
        return "\n".join(lines)

    return ctx.done(answer, text)


def cmd_maint_gc(ctx: Context) -> int:
    args = ctx.args
    if not math.isfinite(args.min_age_seconds) or args.min_age_seconds < 0:
        raise CliError("--min-age-seconds には 0 以上の有限の秒数を指定してください。", code="usage")
    answer = ctx.call("maint/gc", {"dryRun": args.dry_run, "minAgeSeconds": args.min_age_seconds}, library=False)
    data = answer["data"]

    def text() -> str:
        head = "削除対象（確認のみ）" if data["dryRun"] else "不要ファイルを削除しました"
        lines = [
            f"{head}: {data['deletedFiles']} 件（{data['freedBytes']} バイト）・一時ファイル {data['deletedScratch']} 件"
        ]
        if data["keptUnreferenced"]:
            lines.append(f"保留（猶予期間内）: {data['keptUnreferenced']} 件")
        return "\n".join(lines)

    return ctx.done(answer, text)


def cmd_maint_copy_library(ctx: Context) -> int:
    args = ctx.args
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        raise CliError("--timeout には 0 より大きい有限の秒数を指定してください。", code="usage")

    started: list[dict[str, Any]] = []

    def submit(session: Session) -> str:
        data = session.post(
            COMMANDS + "maint/copy-library",
            {"source": args.source, "target": args.target,
             **({"takePcVersion": True} if args.take_pc_version else {})},
            timeout=COMMAND_TIMEOUT,
            idempotent=True,
        )["data"]
        started.append(data)
        return str(data["jobId"])

    job = run_job(ctx.session(), submit, out=ctx.out, reconnects=0 if args.no_resume else 2)
    if not job.succeeded:
        cancelled = job.status == "cancelled"
        raise CliError(
            job.error or ("ライブラリの複製が中止されました。" if cancelled else "ライブラリの複製に失敗しました。"),
            code="internal",
            details={"jobId": job.job_id},
        )

    data = dict(job.result or {})
    storage = started[-1]["storage"] if started else "local"
    pending = int(data.get("pending", 0))
    sync: dict[str, Any] = (
        {"state": "pending" if pending else "uploaded", "pending": pending}
        if storage == "google-drive"
        else {"state": "none", "pending": 0}
    )
    warnings: list[str] = []
    code = 0
    if args.sync and storage == "google-drive":
        sync, warnings, code = ctx._send(data["target"]["id"], sync, timeout=args.timeout)

    def text() -> str:
        copied, skipped = data["copied"], data["skipped"]
        taken = data.get("pcVersionDocuments") or []
        return "\n".join([
            f"複製元: {data['source']['title']} ({data['source']['id']})",
            f"複製先: {data['target']['title']} ({data['target']['id']})",
            f"件数: フォルダー {data['folders']} / 資料 {data['items']} / リンク {data['links']}",
            f"今回複製: フォルダー {copied['folders']} / 資料 {copied['items']} / リンク {copied['links']} "
            f"（スキップ: {skipped['folders']}/{skipped['items']}/{skipped['links']}）",
            f"検証: {'正常' if data.get('verified') else '未確認'}",
            *([f"PC で未送信の版を写した資料: {len(taken)} 件（使わなかった版は複製元に残ります）"] if taken else []),
            *(f"  - {doc['title']}（{doc['id']}）" for doc in taken),
        ])

    ctx.out.emit(data, text, sync=sync, warnings=warnings)
    return code


def cmd_maint_forget_library(ctx: Context) -> int:
    args = ctx.args
    answer = ctx.call(
        "maint/forget-library",
        {"library": args.target_library, "confirmTitle": args.confirm_title},
        library=False,
        idempotent=False,
    )
    data = answer["data"]

    def text() -> str:
        return "\n".join([
            f"ライブラリの登録を外しました: 「{data['title']}」({data['id']})",
            f"種別: {_label(data['storage'])} / 削除スコープ {data['deletedScopes']} 件 / 削除行 {data['deletedRows']} 件",
            "不要になった資料ファイルは `papeer-cli maint gc` で削除できます。",
        ])

    return ctx.done(answer, text)
