"""What the sidecar's jobs are and what they tell the frontend: kinds, results and the event stream.

Every background job has a kind (JobKind) and, once it has succeeded, a result of that kind's model
(RESULT_TYPES): JobManager checks the result against it, so a route that returns another shape fails
its job (a bug, logged) instead of handing the frontend something it does not expect. The models
appear in the API's schema (JobInfo in GET /api/jobs and /api/jobs/{job_id}, and the events of
/ws/events through event_schemas), which the frontend's types follow.
"""
from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter


class JobKind(StrEnum):
    """The kinds of background jobs; the names are what the frontend receives."""
    TRANSLATE = "translate"
    ARTICLE = "article"
    CHECK = "check"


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


# check: the connection's answer as one line of text.
CheckResult = str

RESULT_TYPES: dict[JobKind, Any] = {
    JobKind.TRANSLATE: TranslateResult,
    JobKind.ARTICLE: ArticleResult,
    JobKind.CHECK: CheckResult,
}

# Which one belongs to which kind is RESULT_TYPES (and the frontend's JobResults); the union is only
# the schema's answer to "what can a result be".
JobResult = Union[TranslateResult, ArticleResult, CheckResult]

_RESULT_ADAPTERS = {kind: TypeAdapter(result_type) for kind, result_type in RESULT_TYPES.items()}


def job_result(kind: JobKind, value: Any) -> Any:
    """`value`, a job's return value, as its kind's result model; pydantic's ValidationError if it is not one."""
    return _RESULT_ADAPTERS[kind].validate_python(value)


class Sent(BaseModel):
    """A model whose every field is in what the sidecar sends, defaults included: the schema requires them
    all, so the frontend's types say `paper_id: string | null` (and an event's `type`) rather than an
    optional key."""
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)


class JobStarted(BaseModel):
    """The answer of a route that starts a job: follow it with GET /api/jobs/{job_id} or the events."""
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


# --- Events of /ws/events ---

class JobStartedEvent(Sent):
    type: Literal["job.started"] = "job.started"
    job_id: str
    paper_id: str | None
    kind: JobKind
    message: str


class JobProgressEvent(Sent):
    type: Literal["job.progress"] = "job.progress"
    job_id: str
    paper_id: str | None
    kind: JobKind
    message: str
    done: int | None  # From a "3/10" in the message.
    total: int | None


class JobPageReadyEvent(Sent):
    """A page of a translation in progress is ready to show."""
    type: Literal["job.page_ready"] = "job.page_ready"
    paper_id: str | None
    page: int


class JobFinishedEvent(JobInfo):
    """The job as it ended; the same as GET /api/jobs/{job_id} answers afterwards."""
    type: Literal["job.finished"] = "job.finished"


# What JobManager.broadcast sends (it still takes a plain dict too, sent as it is).
EventModel = Union[JobStartedEvent, JobProgressEvent, JobPageReadyEvent, JobFinishedEvent]
ServerEvent = Annotated[EventModel, Field(discriminator="type")]


def event_schemas(ref_template: str = "#/components/schemas/{model}") -> dict[str, Any]:
    """The events' JSON schemas by name, ServerEvent (any of them) included, for the API's components."""
    schema = TypeAdapter(ServerEvent).json_schema(mode="serialization", ref_template=ref_template)
    return {**schema.pop("$defs", {}), "ServerEvent": schema}
