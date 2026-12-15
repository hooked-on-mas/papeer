from __future__ import annotations

import asyncio
from collections import deque
import re
import threading
import time
import uuid
from typing import Any, Callable

from pydantic import BaseModel

from papeer.core.errors import Conflict
from sidecar.errors import job_error_message
from sidecar.lifecycle.job_types import (
    EventModel, JobFinishedEvent, JobInfo, JobKind, JobPageReadyEvent, JobProgressEvent, JobStartedEvent, job_result,
)

COUNTER = re.compile(r"(\d+)\s*/\s*(\d+)")
# How many finished jobs GET /api/jobs/{job_id} still answers for, the oldest forgotten first: a window
# asks how the jobs it waited on ended.
FINISHED_JOBS_KEPT = 50


class JobManager:
    def __init__(self, event_loop: asyncio.AbstractEventLoop | None = None) -> None:
        self._lock = threading.Lock()
        # The running jobs and the last FINISHED_JOBS_KEPT finished ones (in _finished, oldest first).
        self._jobs: dict[str, JobInfo] = {}
        self._finished: deque[str] = deque()
        self._events: dict[str, threading.Event] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._listeners: set[asyncio.Queue] = set()
        self._loop = event_loop
        self._closed = False

    def set_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def add_listener(self, queue: asyncio.Queue) -> None:
        with self._lock:
            self._listeners.add(queue)

    def remove_listener(self, queue: asyncio.Queue) -> None:
        with self._lock:
            self._listeners.discard(queue)

    def broadcast(self, event: EventModel | dict[str, Any]) -> None:
        """Send an event (sidecar/lifecycle/job_types.py) to every open /ws/events."""
        if not self._loop:
            return
        data = event.model_dump(mode="json") if isinstance(event, BaseModel) else event
        with self._lock:
            listeners = list(self._listeners)
        for queue in listeners:
            try:
                self._loop.call_soon_threadsafe(queue.put_nowait, data)
            except RuntimeError:  # The event loop has closed (the app is shutting down).
                pass

    def get_jobs(self) -> list[JobInfo]:
        """The running jobs and the finished ones still kept (see `running`)."""
        with self._lock:
            return list(self._jobs.values())

    def get_job(self, job_id: str) -> JobInfo | None:
        with self._lock:
            return self._jobs.get(job_id)

    def cancel_job(self, job_id: str) -> bool:
        """Ask a running job to stop."""
        with self._lock:
            event = self._events.get(job_id)
            job = self._jobs.get(job_id)
            if not event or not job or not job.running:
                return False
            event.set()
            job.cancelled = True
            return True

    def close(self) -> int:
        """Refuse new jobs from now on and ask the running ones to stop; returns how many were running."""
        with self._lock:
            self._closed = True
            running = [job_id for job_id, job in self._jobs.items() if job.running]
        return sum(self.cancel_job(job_id) for job_id in running)

    def wait_idle(self, timeout: float) -> bool:
        """Join admitted job threads, including their final event delivery.

        After close() no new thread can be admitted, so True means all job
        threads have finished. While open this waits for the current snapshot.
        """
        deadline = time.monotonic() + timeout
        with self._lock:
            self._reap_threads()
            threads = list(self._threads.values())
        for thread in threads:
            thread.join(max(0.0, deadline - time.monotonic()))
        stopped = not any(thread.is_alive() for thread in threads)
        with self._lock:
            self._reap_threads()
        return stopped

    def _reap_threads(self) -> None:
        """Called under _lock; a registered thread has already been started."""
        for job_id, thread in list(self._threads.items()):
            if not thread.is_alive():
                del self._threads[job_id]

    def submit_job(
        self,
        kind: JobKind | str,
        action: Callable[[threading.Event, Callable[[str], None], Callable[[int], None]], Any],
        paper_id: str | None = None,
    ) -> JobInfo:
        kind = JobKind(kind)
        with self._lock:
            if self._closed:
                raise ConcurrencyConflict("アプリを終了しています。")
            self._reap_threads()
            # One job at a time for each paper, and one of those that belong to no paper (the connection check).
            if any(j.running and j.paper_id == paper_id for j in self._jobs.values()):
                raise ConcurrencyConflict("別の全体処理がすでに実行中です。" if paper_id is None
                                          else f"この論文（{paper_id}）の処理がすでに実行中です。")

            job_id = uuid.uuid4().hex[:12]
            cancel_event = threading.Event()
            job = JobInfo(
                job_id=job_id,
                paper_id=paper_id,
                kind=kind,
                message="準備中...",
                running=True,
                cancelled=False,
            )
            released = threading.Event()

            def begin() -> None:
                released.wait()
                runner()

            # Registered and started together with the job, so a shutdown that cancels it always waits
            # for it too; the work only begins once job.started has gone out (released below).
            thread = threading.Thread(target=begin, name=f"Job-{kind}-{job_id}", daemon=True)
            self._jobs[job_id] = job
            self._events[job_id] = cancel_event
            self._threads[job_id] = thread
            thread.start()

        def progress(message: str) -> None:
            done, total = None, None
            match = COUNTER.search(message)
            if match:
                done, total = int(match.group(1)), int(match.group(2))
            with self._lock:
                job.message = message
                job.done = done
                job.total = total
            self.broadcast(JobProgressEvent(job_id=job_id, paper_id=paper_id, kind=kind, message=message,
                                            done=done, total=total))

        def page_ready(*args: Any) -> None:
            if len(args) == 2:
                p_id, page = args
            elif len(args) == 1:
                p_id, page = paper_id, args[0]
            else:
                return
            self.broadcast(JobPageReadyEvent(paper_id=p_id, page=page))

        def runner() -> None:
            try:
                # A result that is not its kind's model (job_types.RESULT_TYPES) fails the job as a bug.
                result = job_result(kind, action(cancel_event, progress, page_ready))
                with self._lock:
                    job.running = False
                    job.status = "succeeded"
                    job.result = result
            except Exception as exc:  # noqa: BLE001 - every failure ends the job with a message (job_error_message)
                is_cancelled = cancel_event.is_set()
                error = job_error_message(exc, kind)
                with self._lock:
                    job.running = False
                    job.cancelled = is_cancelled
                    job.status = "cancelled" if is_cancelled else "failed"
                    job.error = error
            finally:
                with self._lock:
                    self._finish(job_id)
                    finished = JobFinishedEvent(**dict(job))  # The result as it is, not validated again.
            self.broadcast(finished)

        try:
            self.broadcast(JobStartedEvent(job_id=job_id, paper_id=paper_id, kind=kind, message=job.message))
        finally:
            released.set()
        return job

    def _finish(self, job_id: str) -> None:
        """Keep a job that has just ended among the finished ones, forgetting the oldest beyond FINISHED_JOBS_KEPT."""
        self._events.pop(job_id, None)
        self._finished.append(job_id)
        while len(self._finished) > FINISHED_JOBS_KEPT:
            self._jobs.pop(self._finished.popleft(), None)


class ConcurrencyConflict(Conflict):
    """A job that would overlap one it must not run beside (409)."""

