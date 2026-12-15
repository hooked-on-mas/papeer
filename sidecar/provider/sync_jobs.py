"""A Drive library's sync as a job (docs/restructure-cli.md §4.1, §4.9).

A job, so that the idle exit of a sidecar the CLI started does not leave while it sends (up to
BACKGROUND_TIMEOUT), and so that `papeer-cli sync` can follow it and cancel it. One job at a time for each library:
asking for another while one runs joins the running one.
"""
from __future__ import annotations

from typing import Any

from sidecar import deps
from sidecar.lifecycle.job_types import JobKind
from sidecar.lifecycle.jobs import ConcurrencyConflict
from papeer.infra.errors import Conflict
from papeer.ai.backends import Cancelled

# The longest a send after a write runs in the background of a headless sidecar.
BACKGROUND_TIMEOUT = 600.0


def paper_id(library_id: str) -> str:
    return "sync:" + library_id


def running_job(library_id: str) -> str | None:
    """The id of the sync job of this library that is running, if any."""
    for job in deps.job_manager.get_jobs():
        if job.running and job.kind == JobKind.SYNC and job.paper_id == paper_id(library_id):
            return job.job_id
    return None


def start(replication: Any, library_id: str, *, send: bool, timeout: float) -> tuple[str, bool]:
    """(job id, joined): start the sync of `replication` (receive and send; send=False: receive only) for at
    most `timeout` seconds, or join the one of this library that already runs."""
    def action(cancel, progress):
        def on_pass(total: dict[str, Any]) -> None:
            progress(f"Google ドライブと同期しています（受信 {total['read']} 件・送信 {total['uploaded']} 件・"
                     f"送信待ち {total['pending']} 件）")

        progress("Google ドライブと同期しています")
        outcome = replication.sync(send=send, timeout=timeout, should_stop=cancel.is_set, on_pass=on_pass)
        if cancel.is_set():
            raise Cancelled("同期を中止しました。")
        return {"library": library_id, **outcome}

    for _ in range(2):
        joined = running_job(library_id)
        if joined is not None:
            return joined, True
        try:
            return deps.job_manager.submit_job(JobKind.SYNC, action, paper_id=paper_id(library_id)).job_id, False
        except ConcurrencyConflict:
            continue  # It started between the look and the start: join it.
    joined = running_job(library_id)
    if joined is None:
        raise Conflict("同期のジョブを開始できませんでした。")
    return joined, True
