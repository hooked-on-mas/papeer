"""AI work on one PDF of the shared-app library: translation and summary, kept in the AI cache.

The PC app sends the original PDF here, runs a job, and registers the result in the library itself
(papeer.ai.ai_work). Nothing here writes the library.
"""
from __future__ import annotations

import hashlib
import re
import threading
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from papeer.ai.ai_work import CachedPaper
from papeer.infra.errors import Invalid, NotFound
from papeer.ai.summary.scope import validate_summary_pages
from papeer.layout.page_selection import parse_page_selection
from sidecar import deps
from sidecar.lifecycle.job_types import JobKind, JobStarted
from sidecar.schemas.ai_jobs import AiSourceStatus, AiSummary, ArticleRequest, TranslateRequest

if TYPE_CHECKING:
    from papeer.ai.service import PaperService

router = APIRouter(dependencies=[Depends(deps.verify_token)])

MAX_PDF_BYTES = 128 * 1024 * 1024
_IMAGE_NAME = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*\.png")


def _paper(sha256: str) -> CachedPaper:
    return CachedPaper(deps.get_ai_work_dir(), sha256)


def _service(paper: CachedPaper, provider: Any, cancel: threading.Event, progress: Any) -> PaperService:
    # Loaded by the first job, not when the app starts: it brings in the whole PDF engine.
    from papeer.ai.service import PaperService
    return PaperService(paper, provider, cancel, progress=progress)


@router.get("/api/ai/sources/{sha256}", response_model=AiSourceStatus)
def source_status(sha256: str) -> dict[str, Any]:
    return _paper(sha256).status()


@router.put("/api/ai/sources/{sha256}")
async def store_source(sha256: str, request: Request) -> dict[str, int]:
    paper = _paper(sha256)
    data = await request.body()
    if not data or len(data) > MAX_PDF_BYTES:
        raise Invalid("PDF が空か、大きすぎます（128 MB まで）。")
    return {"page_count": await run_in_threadpool(paper.store, data)}


@router.post("/api/ai/sources/{sha256}/translate")
def translate_source(sha256: str, body: TranslateRequest) -> JobStarted:
    paper = _paper(sha256).require()
    selected = parse_page_selection(body.pages, paper.page_count()) if body.pages else None
    settings = deps.settings_for_run(body.model, body.effort)

    def action(cancel: threading.Event, progress: Any) -> dict:
        provider = deps.provider_for(settings, cancel)
        progress("本文を解析しています…")
        paper.document()
        service = _service(paper, provider, cancel, progress)
        return service.translate(paper.paper_id, pages=selected)

    return deps.submit_job(JobKind.TRANSLATE, action, paper.paper_id)


@router.get("/api/ai/sources/{sha256}/translated.pdf")
def translated_pdf(sha256: str) -> FileResponse:
    path = _paper(sha256).files.translated_pdf
    if not path.is_file():
        raise NotFound("訳文がまだありません。")
    return FileResponse(path, media_type="application/pdf")


@router.post("/api/ai/sources/{sha256}/summary")
def summarize_source(sha256: str, body: ArticleRequest) -> JobStarted:
    paper = _paper(sha256).require()
    count = paper.page_count()
    if body.pages is not None and body.full_document:
        raise Invalid("ページ範囲と全文は同時に指定できません。")
    selected = None
    if body.pages is not None:
        try:
            selected = parse_page_selection(body.pages, count)
        except ValueError as exc:
            raise Invalid(str(exc).replace("翻訳する", "サマリーの対象")) from exc
    elif body.full_document:
        selected = set(range(1, count + 1))
    validate_summary_pages({"page_count": count}, selected)
    settings = deps.settings_for_run(body.model, body.effort)

    def action(cancel: threading.Event, progress: Any) -> dict:
        provider = deps.provider_for(settings, cancel)
        progress("本文を解析しています…")
        paper.document()
        service = _service(paper, provider, cancel, progress)
        content = service.article(paper.paper_id, pages=selected)
        return {"content": content, "usage": service.usage()}

    return deps.submit_job(JobKind.ARTICLE, action, paper.paper_id)


@router.get("/api/ai/sources/{sha256}/summary", response_model=AiSummary)
def summary(sha256: str) -> dict[str, str]:
    path = _paper(sha256).files.article_md
    if not path.is_file():
        raise NotFound("サマリーがまだありません。")
    data = path.read_bytes()
    return {"content": data.decode("utf-8"), "article_sha256": hashlib.sha256(data).hexdigest()}


@router.get("/api/ai/sources/{sha256}/media/{name}")
def summary_image(sha256: str, name: str) -> FileResponse:
    path = _paper(sha256).files.media / name
    if not _IMAGE_NAME.fullmatch(name) or not path.is_file():
        raise NotFound("画像がありません。")
    return FileResponse(path, media_type="image/png")
