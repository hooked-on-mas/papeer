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


@pytest.mark.parametrize('fails', [False, True])
def test_close_waits_for_finishing_job_event_delivery(monkeypatch, fails):
    from sidecar.lifecycle.job_types import JobFinishedEvent

    manager = JobManager()
    entered, release = threading.Event(), threading.Event()
    broadcast = manager.broadcast
    def blocked_broadcast(event):
        if isinstance(event, JobFinishedEvent):
            entered.set()
            assert release.wait(5)
        broadcast(event)
    monkeypatch.setattr(manager, 'broadcast', blocked_broadcast)
    def action(*_):
        if fails:
            raise RuntimeError('synthetic job failure')
        return {'content': 'synthetic summary'}
    try:
        job = manager.submit_job('article', action, paper_id='synthetic')
        assert entered.wait(3)
        assert not job.running
        assert job.status == ('failed' if fails else 'succeeded')
        manager.close()
        with pytest.raises(ConcurrencyConflict):
            manager.submit_job('article', action, paper_id='another')
        assert manager.wait_idle(0) is False
        release.set()
        assert manager.wait_idle(5) is True
        assert not manager._threads
    finally:
        release.set()
        assert manager.wait_idle(5)


def test_shutdown_does_not_report_stopped_while_finished_event_is_in_flight(monkeypatch):
    from sidecar import deps
    from sidecar.lifecycle.job_types import JobFinishedEvent
    from sidecar.routes import provider_owner, system

    manager = JobManager()
    entered, release = threading.Event(), threading.Event()
    original = manager.broadcast
    def broadcast(event):
        if isinstance(event, JobFinishedEvent):
            entered.set()
            assert release.wait(5)
        original(event)
    monkeypatch.setattr(manager, 'broadcast', broadcast)
    monkeypatch.setattr(deps, 'job_manager', manager)
    monkeypatch.setattr(provider_owner, 'stop_if_created', lambda: None)
    monkeypatch.setattr(system, 'SHUTDOWN_JOB_TIMEOUT', 0)
    try:
        manager.submit_job('article', lambda *_: {'content': 'synthetic'}, paper_id='synthetic')
        assert entered.wait(3)
        assert system.stop_work() == (0, False)
        release.set()
        monkeypatch.setattr(system, 'SHUTDOWN_JOB_TIMEOUT', 5)
        assert system.stop_work() == (0, True)
    finally:
        release.set()
        assert manager.wait_idle(5)
