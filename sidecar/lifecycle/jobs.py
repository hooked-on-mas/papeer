from __future__ import annotations

from collections import deque
import re
import threading
import time
import uuid
from typing import Any, Callable

from papeer.infra.errors import Conflict
from sidecar.errors import job_error_message
from sidecar.lifecycle.job_types import JobInfo, JobKind, job_result

COUNTER = re.compile(r"(\d+)\s*/\s*(\d+)")
# How many finished jobs GET /api/jobs/{job_id} still answers for, the oldest forgotten first: a window
# asks how the jobs it waited on ended.
FINISHED_JOBS_KEPT = 50


class JobManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        # The running jobs and the last FINISHED_JOBS_KEPT finished ones (in _finished, oldest first).
        self._jobs: dict[str, JobInfo] = {}
        self._finished: deque[str] = deque()
        self._events: dict[str, threading.Event] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._closed = False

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
        """Join admitted job threads.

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
        action: Callable[[threading.Event, Callable[[str], None]], Any],
        paper_id: str | None = None,
    ) -> JobInfo:
        kind = JobKind(kind)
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

        def progress(message: str) -> None:
            done, total = None, None
            match = COUNTER.search(message)
            if match:
                done, total = int(match.group(1)), int(match.group(2))
            with self._lock:
                job.message = message
                job.done = done
                job.total = total

        def runner() -> None:
            try:
                # A result that is not its kind's model (job_types.RESULT_TYPES) fails the job as a bug.
                result = job_result(kind, action(cancel_event, progress))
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

        with self._lock:
            if self._closed:
                raise ConcurrencyConflict("アプリを終了しています。")
            self._reap_threads()
            # One job at a time for each paper, and one of those that belong to no paper (the connection check).
            if any(j.running and j.paper_id == paper_id for j in self._jobs.values()):
                raise ConcurrencyConflict("別の全体処理がすでに実行中です。" if paper_id is None
                                          else f"この論文（{paper_id}）の処理がすでに実行中です。")
            # Registered and started together with the job, so a shutdown that cancels it always waits for it too.
            thread = threading.Thread(target=runner, name=f"Job-{kind}-{job_id}", daemon=True)
            self._jobs[job_id] = job
            self._events[job_id] = cancel_event
            self._threads[job_id] = thread
            thread.start()
        return job

    def _finish(self, job_id: str) -> None:
        """Keep a job that has just ended among the finished ones, forgetting the oldest beyond FINISHED_JOBS_KEPT."""
        self._events.pop(job_id, None)
        self._finished.append(job_id)
        while len(self._finished) > FINISHED_JOBS_KEPT:
            self._jobs.pop(self._finished.popleft(), None)


class ConcurrencyConflict(Conflict):
    """A job that would overlap one it must not run beside (409)."""

