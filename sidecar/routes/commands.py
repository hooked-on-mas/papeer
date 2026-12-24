"""/api/commands/*: one request per CLI command (docs/restructure-cli.md §4). Only the CLI calls these, so they
are left out of the OpenAPI schema the frontend's types are made from.

An answer is {data, sync, warnings}; a failure is {detail, code, hint?, details?} (sidecar/errors.py).
"""
from __future__ import annotations

from collections.abc import Callable, Iterable
import math
from typing import Any

from fastapi import APIRouter, Depends, Header
from pydantic import BaseModel, ConfigDict

from papeer import __version__
from papeer.commands import ai_results, copy, item_edits, library_ops, maintenance, markdown, publications, reading, search
from papeer.commands.catalog import Catalog
from papeer.commands.errors import CommandError
from papeer.infra import paths
from sidecar import deps
from sidecar.host import commands_host
from sidecar.lifecycle import instance
from sidecar.lifecycle.job_types import JobKind
from sidecar.lifecycle.jobs import ConcurrencyConflict
from sidecar.provider import headless, sync_jobs
from sidecar.routes import provider_owner
from sidecar.errors import log

router = APIRouter(prefix="/api/commands", dependencies=[Depends(deps.verify_token)], include_in_schema=False)


class Request(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class InLibrary(Request):
    library: str | None = None


class LsRequest(InLibrary):
    folder: str | None = None
    kind: str | None = None
    all: bool = False
    owner: str | None = None
    tags: list[str] = []
    untagged: bool = False


class ItemRequest(InLibrary):
    id: str


class TextRequest(ItemRequest):
    pages: str | None = None
    side: str = "original"


class AnnotationsRequest(ItemRequest):
    pages: str | None = None
    kind: str | None = None


class NoteRequest(ItemRequest):
    imageData: bool = False


class SearchRequest(InLibrary):
    query: str
    fulltext: bool = False
    kind: str | None = None
    limit: int = search.DEFAULT_LIMIT


class AddRequest(InLibrary):
    paths: list[str]
    folder: str | None = None
    title: str | None = None


class NoteInput(InLibrary):
    """The text of a note: --file (read here), or what the CLI read from stdin with the folder it ran in."""

    file: str | None = None
    content: str | None = None
    baseDir: str | None = None


class NoteCreateRequest(NoteInput):
    title: str
    owner: str | None = None
    folder: str | None = None


class NoteEditRequest(NoteInput):
    id: str
    expectVersion: str
    allowEmpty: bool = False


class NoteAppendRequest(NoteInput):
    id: str


class RenameRequest(ItemRequest):
    title: str


class MoveRequest(InLibrary):
    ids: list[str]
    to: str


class TagEditRequest(InLibrary):
    mode: str
    ids: list[str]
    tags: list[str]
    dryRun: bool = False


class TagRenameRequest(InLibrary):
    old: str
    new: str
    dryRun: bool = False


class BiblioSetRequest(ItemRequest):
    values: dict[str, str]
    dryRun: bool = False


class ApplyRequest(InLibrary):
    entries: list[Any]  # Checked one by one (item_edits.apply_entries), so that every mistake is reported.
    dryRun: bool = False


class FolderCreateRequest(InLibrary):
    path: str


class FolderMoveRequest(ItemRequest):
    parent: str
    dryRun: bool = False


class FolderDeleteRequest(ItemRequest):
    dryRun: bool = False


class DeleteRequest(InLibrary):
    ids: list[str]
    dryRun: bool = False
    force: bool = False


class RestoreRequest(InLibrary):
    deletionId: str


class PrepareSourceRequest(ItemRequest):
    kind: str
    pages: str | None = None
    replace: bool = False
    model: str | None = None  # What the job will be given (translate --model): the check below uses them.
    effort: str | None = None


class RegisterTranslationRequest(ItemRequest):
    replace: bool = False


class SaveSummaryRequest(ItemRequest):
    replace: bool = False


class SyncRequest(InLibrary):
    timeout: float = 600.0
    pullOnly: bool = False


class MaintGcRequest(Request):
    dryRun: bool = False
    minAgeSeconds: float = maintenance.DEFAULT_GC_MIN_AGE


class MaintCopyRequest(Request):
    source: str
    target: str
    takePcVersion: bool = False


class MaintForgetRequest(Request):
    library: str
    confirmTitle: str


def answer(data: Any, warnings: Iterable[str] = (), sync: dict[str, Any] | None = None) -> dict[str, Any]:
    return {"data": data, "sync": sync or {"state": "none", "pending": 0}, "warnings": list(dict.fromkeys(warnings))}


def _read(authorization: str | None, library: str | None, command: Callable[[Catalog], Any]) -> dict[str, Any]:
    with commands_host.reading(authorization, library) as (_, repository):
        catalog = Catalog.load(repository)
        data = command(catalog)
        return answer(data, catalog.warnings)


def _drive_access() -> tuple[Any, Any]:
    """(hub, connect) for commands_host: with a window (or a development sidecar) the window's hub, whose open
    Drive library a command borrows; in a sidecar the CLI started (no window can use its library) the headless
    connection, made on demand (sidecar/provider/headless.py)."""
    if instance.launcher() == "cli":
        return None, headless.for_hub(provider_owner.hub()).connect
    return provider_owner.current_hub(), None


def _write(authorization: str | None, library: str | None, command: Callable[[Any], Any]) -> dict[str, Any]:
    """command(repository) on a library open for writing; what a Drive library still has to upload is in "sync".

    In a sidecar the CLI started a job sends it in the background (the window sends by itself every few seconds).
    """
    hub, connect = _drive_access()
    warnings: list[str] = []
    with commands_host.writing(authorization, library, hub=hub, connect=connect) as (row, repository):
        data = command(repository)
        sync = None
        if row["storage"] == "google-drive":
            pending = len(repository.pending_records())
            sync = {"state": "pending" if pending else "uploaded", "pending": pending, "library": row["id"]}
    if sync is not None and sync["pending"] and connect is not None:
        try:
            replication = headless.for_hub(provider_owner.hub()).replication(row["id"])
            if replication is not None:
                sync_jobs.start(replication, row["id"], send=True, timeout=sync_jobs.BACKGROUND_TIMEOUT)
        except Exception as error:  # noqa: BLE001 - the write is saved; only its sending did not start
            log.warning("送信ジョブを始められませんでした: %s", type(error).__name__)
            warnings.append("Google ドライブへの送信を始められませんでした。`papeer-cli sync` で送ってください。")
    return answer(data, warnings, sync=sync)


def _text_cache():
    return paths.cache_directory() / "text"


@router.post("/library/list")
def library_list(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return answer(commands_host.list_libraries(authorization))


@router.post("/status")
def status(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    libraries, warnings = [], []
    for row in commands_host.list_libraries(authorization):
        entry = {"id": row["id"], "title": row["title"], "storage": row["storage"],
                 "items": None, "pendingUploads": None, "conflicts": None}
        try:
            with commands_host.reading(authorization, row["id"]) as (_, repository):
                entry.update(reading.overview(Catalog.load(repository), row["storage"]))
        except CommandError as error:  # One unreadable library does not hide the others.
            warnings.append(f"「{row['title']}」: {error.message}")
        libraries.append(entry)
    sidecar = {"launcher": instance.launcher(), "version": __version__, "home": str(paths.home_directory())}
    jobs = [job.model_dump(mode="json") for job in deps.job_manager.get_jobs() if job.running]
    return answer({"sidecar": sidecar, "libraries": libraries, "jobs": jobs}, warnings)


@router.post("/ls")
def ls(body: LsRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, lambda catalog: reading.list_items(
        catalog, folder=body.folder, kind=body.kind, all_folders=body.all, owner=body.owner,
        tags=body.tags, untagged=body.untagged))


@router.post("/folders")
def folders(body: InLibrary, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, reading.folders)


@router.post("/show")
def show(body: ItemRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, lambda catalog: reading.show(catalog, body.id))


@router.post("/text")
def text(body: TextRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, lambda catalog: reading.text(
        catalog, body.id, cache_dir=_text_cache(), pages=body.pages, side=body.side))


@router.post("/annotations")
def annotation_list(body: AnnotationsRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, lambda catalog: reading.list_annotations(
        catalog, body.id, pages=body.pages, kind=body.kind))


@router.post("/note/show")
def note_show(body: NoteRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, lambda catalog: reading.note_show(
        catalog, body.id, image_data=body.imageData))


@router.post("/summary")
def summary(body: NoteRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, lambda catalog: reading.summary(
        catalog, body.id, image_data=body.imageData))


@router.post("/search")
def find(body: SearchRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, lambda catalog: search.search(
        catalog, body.query, cache_dir=_text_cache(), fulltext=body.fulltext, kind=body.kind, limit=body.limit))


# --- writing ---

@router.post("/add")
def add(body: AddRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: publications.add_pdfs(
        repository, body.paths, folder=body.folder, title=body.title))


@router.post("/note/create")
def note_create(body: NoteCreateRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    text, base_dir = markdown.note_input(body.file, body.content, body.baseDir)
    return _write(authorization, body.library, lambda repository: publications.create_note(
        repository, title=body.title, content=text, owner=body.owner, folder=body.folder, base_dir=base_dir))


@router.post("/note/edit")
def note_edit(body: NoteEditRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    text, base_dir = markdown.note_input(body.file, body.content, body.baseDir)
    return _write(authorization, body.library, lambda repository: markdown.edit(
        repository, body.id, text, expect_version=body.expectVersion, base_dir=base_dir, allow_empty=body.allowEmpty))


@router.post("/note/append")
def note_append(body: NoteAppendRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    text, base_dir = markdown.note_input(body.file, body.content, body.baseDir)
    return _write(authorization, body.library, lambda repository: markdown.append(
        repository, body.id, text, base_dir=base_dir))


@router.post("/rename")
def rename(body: RenameRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: library_ops.rename(repository, body.id, body.title))


@router.post("/mv")
def move(body: MoveRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: library_ops.move_items(repository, body.ids, body.to))


@router.post("/tag/list")
def tag_list(body: InLibrary, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, item_edits.list_tags)


@router.post("/tag/edit")
def tag_edit(body: TagEditRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: item_edits.edit_tags(
        repository, body.mode, body.ids, body.tags, dry_run=body.dryRun))


@router.post("/tag/rename")
def tag_rename(body: TagRenameRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: item_edits.rename_tag(
        repository, body.old, body.new, dry_run=body.dryRun))


@router.post("/biblio/set")
def biblio_set(body: BiblioSetRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: item_edits.set_bibliography(
        repository, body.id, body.values, dry_run=body.dryRun))


@router.post("/apply")
def apply(body: ApplyRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: item_edits.apply_entries(
        repository, body.entries, dry_run=body.dryRun))


@router.post("/folder/create")
def folder_create(body: FolderCreateRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: library_ops.create_folder(repository, body.path))


@router.post("/folder/move")
def folder_move(body: FolderMoveRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: library_ops.move_folder(
        repository, body.id, body.parent, dry_run=body.dryRun))


@router.post("/folder/delete")
def folder_delete(body: FolderDeleteRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: library_ops.delete_folder(
        repository, body.id, dry_run=body.dryRun))


@router.post("/delete")
def delete(body: DeleteRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: library_ops.delete(
        repository, body.ids, dry_run=body.dryRun, force=body.force))


@router.post("/restore")
def restore(body: RestoreRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: library_ops.restore(repository, body.deletionId))


# --- AI results: prepare-source, the job (/api/ai/sources/{sha256}/...), then one of the two below ---

@router.post("/ai/prepare-source")
def prepare_source(body: PrepareSourceRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    with commands_host.reading(authorization, body.library) as (library, repository):
        data = ai_results.prepare_source(repository, deps.get_ai_work_dir(), body.id, kind=body.kind,
                                         pages=body.pages, replace=body.replace)
    if data["action"] != "none":
        # Before any AI work: the library must be one the result can be saved to now.
        hub, connect = _drive_access()
        with commands_host.writing(authorization, library["id"], hub=hub, connect=connect):
            pass
    if data["action"] == "generate":
        problem = deps.provider_for(deps.settings_for_run(body.model, body.effort)).configuration_problem()
        if problem:
            raise CommandError("ai-not-configured", problem, hint="アプリの設定で、AI の接続先を確かめてください。")
    return answer(data)


@router.post("/ai/register-translation")
def register_translation(body: RegisterTranslationRequest,
                         authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: ai_results.register_translation(
        repository, deps.get_ai_work_dir(), body.id, replace=body.replace))


@router.post("/ai/save-summary")
def save_summary(body: SaveSummaryRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _write(authorization, body.library, lambda repository: ai_results.save_summary(
        repository, deps.get_ai_work_dir(), body.id, replace=body.replace))


# --- sync ---

@router.post("/sync")
def sync(body: SyncRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    """Start (or join) the sync job of one Drive library: receive and send, or with pullOnly receive only. The CLI
    follows the job (GET /api/jobs/{id}); its result is job_types.SyncResult. A local library has no job."""
    hub, connect = _drive_access()
    library, replication = commands_host.drive_replication(authorization, body.library, hub=hub, connect=connect)
    if replication is None:
        return answer({"id": library["id"], "title": library["title"], "jobId": None, "joined": False},
                      [f"「{library['title']}」はこの PC のライブラリなので、同期しません。"])
    job_id, joined = sync_jobs.start(replication, library["id"], send=not body.pullOnly,
                                     timeout=min(max(body.timeout, 1.0), 86400.0))
    return answer({"id": library["id"], "title": library["title"], "jobId": job_id, "joined": joined})


# --- maint ---

@router.post("/maint/verify")
def maint_verify(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    with commands_host.maintenance_db(authorization, write=False) as db:
        data = maintenance.empty_verify_report() if db is None else maintenance.verify(db)
    return answer(data)


@router.post("/maint/gc")
def maint_gc(body: MaintGcRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    with commands_host.maintenance_db(authorization, write=not body.dryRun) as db:
        if db is None:
            if not math.isfinite(body.minAgeSeconds) or body.minAgeSeconds < 0:
                raise CommandError("usage", "--min-age-seconds には 0 以上の有限の秒数を指定してください。")
            data = {"dryRun": body.dryRun, "minAgeSeconds": body.minAgeSeconds, "deletedFiles": 0,
                    "freedBytes": 0, "deletedScratch": 0, "keptUnreferenced": 0, "strayCount": 0}
        else:
            data = maintenance.gc(db, dry_run=body.dryRun, min_age_seconds=body.minAgeSeconds)
    return answer(data)


@router.post("/maint/copy-library")
def maint_copy_library(body: MaintCopyRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    """Validate source and target libraries and start a background copy job."""
    hub, connect = _drive_access()
    with commands_host.reading(authorization, body.source) as (source_row, source_repo):
        with commands_host.writing(authorization, body.target, hub=hub, connect=connect) as (target_row, target_repo):
            copy.plan_copy(source_repo, target_repo, take_pc_version=body.takePcVersion)

    source_id, target_id = source_row["id"], target_row["id"]
    source_ref = {"id": source_id, "title": source_row["title"]}
    target_ref = {"id": target_id, "title": target_row["title"]}

    def action(cancel, progress) -> dict[str, Any]:
        with commands_host.reading(authorization, source_id) as (_, src_repo):
            with commands_host.writing(authorization, target_id, hub=hub, connect=connect) as (_, tgt_repo):
                result = copy.copy_library(src_repo, tgt_repo, cancel=cancel, progress=progress,
                                           take_pc_version=body.takePcVersion)
                pending = len(tgt_repo.pending_records()) if target_row["storage"] == "google-drive" else 0
        if pending and connect is not None:
            try:
                replication = headless.for_hub(provider_owner.hub()).replication(target_id)
                if replication is not None:
                    sync_jobs.start(replication, target_id, send=True, timeout=sync_jobs.BACKGROUND_TIMEOUT)
            except Exception as error:  # noqa: BLE001 - copy succeeded; background upload did not start
                log.warning("送信ジョブを始められませんでした: %s", type(error).__name__)
        return {**result, "source": source_ref, "target": target_ref, "pending": pending}

    try:
        job = deps.job_manager.submit_job(JobKind.COPY, action, paper_id=f"copy:{target_id}")
    except ConcurrencyConflict as error:
        raise CommandError("conflict", error.message, hint="実行中の複製ジョブが終わるまでお待ちください。") from None

    return answer({
        "jobId": job.job_id,
        "source": source_ref,
        "target": target_ref,
        "storage": target_row["storage"],
    })


@router.post("/maint/forget-library")
def maint_forget_library(body: MaintForgetRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    """Remove a library's local metadata and edit scopes from the DB after verifying the title."""
    chosen, all_rows = commands_host.resolve_library(authorization, body.library, prefix=False)
    library_id = chosen["id"]
    if body.confirmTitle != chosen["title"]:
        raise CommandError(
            "conflict",
            f"題名が一致しません（登録されている題名: 「{chosen['title']}」）。",
            hint=f"--confirm-title \"{chosen['title']}\" を指定してください。",
            details={"id": library_id, "title": chosen["title"]},
        )

    active_keys = {
        sync_jobs.paper_id(library_id, send=True),
        sync_jobs.paper_id(library_id, send=False),
        f"copy:{library_id}",
    }
    running_jobs = [job for job in deps.job_manager.get_jobs() if job.running]
    if any(job.paper_id in active_keys for job in running_jobs):
        raise CommandError(
            "conflict",
            f"「{chosen['title']}」の同期または複製が実行中のため外せません。",
            hint="処理が終わるか中止してから、もう一度実行してください。",
        )

    if chosen["storage"] == "google-drive":
        scope = commands_host.library_scope(authorization, library_id)
        hub = provider_owner.current_hub()
        if instance.launcher() != "cli":
            if hub is not None and hub.has_open_replication(scope):
                raise CommandError(
                    "conflict",
                    "このライブラリはウィンドウで開いているため外せません。",
                    hint="ウィンドウで別のライブラリを開くか、アプリを閉じてからもう一度実行してください。",
                )
        else:
            if hub is not None:
                headless_drive = headless.for_hub(hub)
                if headless_drive.has_library(library_id):
                    if any(job.kind in (JobKind.SYNC, JobKind.COPY) for job in running_jobs):
                        raise CommandError(
                            "conflict",
                            "別の同期または複製ジョブが実行中のため外せません。",
                            hint="ジョブが終わってから、もう一度実行してください。",
                        )
                    headless_drive.disconnect()

    with commands_host.maintenance_db(authorization, write=True) as db:
        if db is None:
            raise CommandError("not-found", f"ライブラリが見つかりません: {body.library}")
        data = maintenance.forget_library(db, library_id, confirm_title=body.confirmTitle)

    remaining_titles = {row["title"] for row in all_rows if row["id"] != library_id}
    commands_host.clear_default_library(library_id, chosen["title"], remaining_titles)
    return answer(data)
