"""What the sidecar's jobs are and what they tell the frontend: kinds and results.

Every background job has a kind (JobKind) and, once it has succeeded, a result of that kind's model
(RESULT_TYPES): JobManager checks the result against it, so a route that returns another shape fails
its job (a bug, logged) instead of handing the frontend something it does not expect. The models
appear in the API's schema (JobInfo in GET /api/jobs and /api/jobs/{job_id}), which the frontend's
types follow.
"""
from __future__ import annotations

from enum import StrEnum
from typing import Any, Literal, Union

from pydantic import BaseModel, ConfigDict, TypeAdapter


class JobKind(StrEnum):
    """The kinds of background jobs; the names are what the frontend receives."""
    TRANSLATE = "translate"
    ARTICLE = "article"
    CHECK = "check"
    SYNC = "sync"
    COPY = "copy"


JobStatus = Literal["running", "succeeded", "failed", "cancelled"]


# --- Results, by kind ---

class Usage(BaseModel):
    """The tokens a job used, when the AI connection tells (providers.common.UsageMeter.report)."""
    provider: str
    model: str
    calls: int
    measured_calls: int
    input_tokens: int
    cached_tokens: int
    output_tokens: int
    reasoning_tokens: int
    cost_usd: float | None = None


class TranslateResult(BaseModel):
    """translate: the run's translation-report.json (PaperService.translate).

    Only what the frontend reads is named; the rest of the report (warnings, counts of preserved
    blocks, ...) is kept as it is.
    """
    model_config = ConfigDict(extra="allow")
    pages: int
    requested_pages: list[int]
    selected_pages: list[int]
    already_translated_pages: list[int]
    preserved_pages: list[int]
    translated_pages: list[int]
    untranslated_pages: list[int]
    skipped_pages: list[int]
    skipped_blocks: list[str]
    skipped_block_pages: list[int]
    page_errors: dict[str, str]
    model: str
    usage: Usage | None = None


class ArticleResult(BaseModel):
    content: str
    usage: Usage | None = None


class SyncResult(BaseModel):
    """sync: what one run of a Drive library's sync did (ProviderReplicationOwner.sync).

    read: files read from Drive for the first time. applied: files accepted. uploaded: files written to Drive.
    pending: records still waiting to be sent. complete: nothing left to receive or send (receive only: to
    receive). timedOut/stopped: it ended at its time limit / because the replication was suspended or the job
    cancelled.
    """
    library: str
    passes: int
    read: int
    applied: int
    uploaded: int
    pending: int
    more: bool
    complete: bool
    timedOut: bool
    stopped: bool


class CopyLibraryRef(BaseModel):
    id: str
    title: str


class CopyCounts(BaseModel):
    folders: int
    items: int
    links: int


class CopyResult(BaseModel):
    """maint copy-library: counts of planned, copied and skipped records and remaining Drive uploads."""
    source: CopyLibraryRef
    target: CopyLibraryRef
    folders: int
    items: int
    links: int
    copied: CopyCounts
    skipped: CopyCounts
    verified: bool
    pending: int = 0
    pcVersionDocuments: list[CopyLibraryRef] = []  # --take-pc-version: documents that had several versions.


# check: the connection's answer as one line of text.
CheckResult = str

RESULT_TYPES: dict[JobKind, Any] = {
    JobKind.TRANSLATE: TranslateResult,
    JobKind.ARTICLE: ArticleResult,
    JobKind.CHECK: CheckResult,
    JobKind.SYNC: SyncResult,
    JobKind.COPY: CopyResult,
}

# Which one belongs to which kind is RESULT_TYPES (and the frontend's JobResults); the union is only
# the schema's answer to "what can a result be".
JobResult = Union[TranslateResult, ArticleResult, SyncResult, CopyResult, CheckResult]

_RESULT_ADAPTERS = {kind: TypeAdapter(result_type) for kind, result_type in RESULT_TYPES.items()}


def job_result(kind: JobKind, value: Any) -> Any:
    """`value`, a job's return value, as its kind's result model; pydantic's ValidationError if it is not one."""
    return _RESULT_ADAPTERS[kind].validate_python(value)


class Sent(BaseModel):
    """A model whose every field is in what the sidecar sends, defaults included: the schema requires them
    all, so the frontend's types say `paper_id: string | null` rather than an optional key."""
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)


class JobStarted(BaseModel):
    """The answer of a route that starts a job: follow it with GET /api/jobs/{job_id}."""
    job_id: str


class JobInfo(Sent):
    """A job as GET /api/jobs/{job_id} tells it, running or finished (JobManager keeps the last ones)."""
    job_id: str
    paper_id: str | None = None
    kind: JobKind
    message: str = ""
    done: int | None = None
    total: int | None = None
    status: JobStatus = "running"
    running: bool = True
    cancelled: bool = False
    result: JobResult | None = None  # Once succeeded: RESULT_TYPES[kind].
    error: str | None = None  # Once failed or cancelled.
