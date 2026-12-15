from __future__ import annotations

import threading

import pytest

from sidecar.lifecycle.jobs import ConcurrencyConflict, JobManager


def test_one_job_per_paper_and_one_connection_check_at_a_time():
    manager = JobManager()
    release = threading.Event()

    def action(*_):
        assert release.wait(5)
        return "ok"

    try:
        manager.submit_job("translate", action, paper_id="a")
        manager.submit_job("translate", action, paper_id="b")
        manager.submit_job("check", action)
        for kind, paper in (("article", "a"), ("translate", "b"), ("check", None)):
            with pytest.raises(ConcurrencyConflict):
                manager.submit_job(kind, action, paper_id=paper)
    finally:
        release.set()
        assert manager.wait_idle(5)
