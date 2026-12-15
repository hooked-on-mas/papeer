"""A Drive library's sync as a job (docs/restructure-cli.md §4.1, §4.9).

A job, so that the idle exit of a sidecar the CLI started does not leave while it sends (up to
BACKGROUND_TIMEOUT), and so that `papeer-cli sync` can follow it and cancel it. One job at a time for each library:
asking for another while one runs joins the running one.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import threading
import time
from typing import Any

from sidecar import deps
from sidecar.lifecycle.job_types import JobKind
from sidecar.lifecycle.jobs import ConcurrencyConflict
from papeer.infra.errors import Conflict
from papeer.ai.backends import Cancelled

# The longest a send after a write runs in the background of a headless sidecar.
BACKGROUND_TIMEOUT = 600.0


def paper_id(library_id: str, *, send: bool = True) -> str:
    return ("sync:" if send else "pull:") + library_id


@dataclass
class _ActiveSync:
    library_id: str
    send: bool
    timeout: float
    job_id: str = ""
    rerun: bool = False
    done: bool = False
    finished: threading.Event = field(default_factory=threading.Event)


_lock = threading.Lock()
# Keyed by (library_id, send). While `not entry.done`, a caller may join (and, for send=True, request a rerun).
_active: dict[tuple[str, bool], _ActiveSync] = {}


def running_job(library_id: str) -> str | None:
    """The id of the sync job of this library that is running, if any."""
    keys = {paper_id(library_id, send=True), paper_id(library_id, send=False)}
    for job in deps.job_manager.get_jobs():
        if job.running and job.kind == JobKind.SYNC and job.paper_id in keys:
            return job.job_id
    return None


def _accumulate(total: dict[str, Any], outcome: dict[str, Any]) -> dict[str, Any]:
    if not total:
        return dict(outcome)
    return {
        "passes": total["passes"] + outcome.get("passes", 0),
        "read": total["read"] + outcome.get("read", 0),
        "applied": total["applied"] + outcome.get("applied", 0),
        "uploaded": total["uploaded"] + outcome.get("uploaded", 0),
        "pending": outcome.get("pending", 0),
        "more": bool(outcome.get("more")),
        "complete": bool(outcome.get("complete")),
        "timedOut": bool(outcome.get("timedOut")),
        "stopped": bool(outcome.get("stopped")),
    }


def start(replication: Any, library_id: str, *, send: bool, timeout: float) -> tuple[str, bool]:
    """(job id, joined): start the sync of `replication` (receive and send; send=False: receive only) for at
    most `timeout` seconds, or join one that covers this mode.

    - send=True only joins an active send=True job (never a --pull-only job), and marks it to run one more
      pass if it is still syncing so writes committed concurrently are never skipped.
    - send=False joins an active send=True job if one is running, else an active send=False job.
    - Once a job finishes its sync loop it marks itself done before exiting so tail callers start a new job.
    """
    for _ in range(10):
        finishing: _ActiveSync | None = None
        with _lock:
            existing = _active.get((library_id, True)) or (None if send else _active.get((library_id, False)))
            if existing is not None and not existing.done and existing.job_id:
                if send:
                    existing.rerun = True
                    existing.timeout = max(existing.timeout, timeout)
                return existing.job_id, True
            same_mode = _active.get((library_id, send))
            if same_mode is not None and same_mode.done:
                finishing = same_mode

        if finishing is not None:
            finishing.finished.wait(timeout=1.0)
            continue

        entry = _ActiveSync(library_id=library_id, send=send, timeout=timeout)

        def action(cancel, progress, *, _entry: _ActiveSync = entry):
            def on_pass(total: dict[str, Any]) -> None:
                progress(f"Google ドライブと同期しています（受信 {total['read']} 件・送信 {total['uploaded']} 件・"
                         f"送信待ち {total['pending']} 件）")

            progress("Google ドライブと同期しています")
            combined: dict[str, Any] = {}
            try:
                while True:
                    with _lock:
                        _entry.rerun = False
                        pass_timeout = _entry.timeout
                    outcome = replication.sync(send=send, timeout=pass_timeout, should_stop=cancel.is_set, on_pass=on_pass)
                    combined = _accumulate(combined, outcome)
                    if cancel.is_set():
                        raise Cancelled("同期を中止しました。")
                    with _lock:
                        if not _entry.rerun or outcome.get("stopped"):
                            _entry.done = True
                            if _active.get((library_id, send)) is _entry:
                                del _active[(library_id, send)]
                            break
                return {"library": library_id, **combined}
            finally:
                with _lock:
                    _entry.done = True
                    if _active.get((library_id, send)) is _entry:
                        del _active[(library_id, send)]
                    _entry.finished.set()

        with _lock:
            again = _active.get((library_id, True)) or (None if send else _active.get((library_id, False)))
            if again is not None and not again.done and again.job_id:
                if send:
                    again.rerun = True
                    again.timeout = max(again.timeout, timeout)
                return again.job_id, True
            if (library_id, send) in _active:
                continue
            try:
                job = deps.job_manager.submit_job(JobKind.SYNC, action, paper_id=paper_id(library_id, send=send))
            except ConcurrencyConflict:
                pass
            else:
                entry.job_id = job.job_id
                _active[(library_id, send)] = entry
                return job.job_id, False
        time.sleep(0.01)

    raise Conflict("同期のジョブを開始できませんでした。")
