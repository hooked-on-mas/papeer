"""/api/commands/*: one request per CLI command (docs/restructure-cli.md §4). Only the CLI calls these, so they
are left out of the OpenAPI schema the frontend's types are made from.

An answer is {data, sync, warnings}; a failure is {detail, code, hint?, details?} (sidecar/errors.py).
"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import Any

from fastapi import APIRouter, Depends, Header
from pydantic import BaseModel, ConfigDict

from papeer import __version__
from papeer.commands import reading, search
from papeer.commands.catalog import Catalog
from papeer.commands.errors import CommandError
from papeer.infra import paths
from sidecar import deps
from sidecar.host import commands_host
from sidecar.lifecycle import instance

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


def answer(data: Any, warnings: Iterable[str] = ()) -> dict[str, Any]:
    return {"data": data, "sync": {"state": "none", "pending": 0}, "warnings": list(dict.fromkeys(warnings))}


def _read(authorization: str | None, library: str | None, command: Callable[[Catalog], Any]) -> dict[str, Any]:
    with commands_host.reading(authorization, library) as (_, repository):
        catalog = Catalog.load(repository)
        data = command(catalog)
        return answer(data, catalog.warnings)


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
    home = paths.home_directory()
    sidecar = {"launcher": instance.launcher(), "version": __version__, "home": None if home is None else str(home)}
    jobs = [job.model_dump(mode="json") for job in deps.job_manager.get_jobs() if job.running]
    return answer({"sidecar": sidecar, "libraries": libraries, "jobs": jobs}, warnings)


@router.post("/ls")
def ls(body: LsRequest, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return _read(authorization, body.library, lambda catalog: reading.list_items(
        catalog, folder=body.folder, kind=body.kind, all_folders=body.all, owner=body.owner))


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
