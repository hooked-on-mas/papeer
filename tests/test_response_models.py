"""The response models (sidecar/schemas) describe the answers without changing them."""
from __future__ import annotations

from dataclasses import asdict
import json
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

from papeer.ai.backends import specs
from sidecar import deps
from sidecar.app import app


def _as_json(value):
    """What an answer of `value` reads as, before any response model."""
    return json.loads(json.dumps(value, ensure_ascii=False))


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("PAPEER_TOKEN", "")
    monkeypatch.setenv("PAPEER_DEV_NO_AUTH", "1")
    return TestClient(app)


class _Connection:
    def __init__(self, limits):
        self.spec = specs()[0]
        self._limits = limits

    def limits(self):
        return self._limits


def test_plan_usage_is_passed_on_as_the_service_reports_it(client):
    limits = {"windows": [{"label": "5時間枠", "used_percent": 12.5, "resets_at": "2026-10-01T00:00:00Z", "later": 1}],
              "checked_at": 1.5}
    with patch.object(deps, "provider_for", lambda *args, **kwargs: _Connection(limits)):
        assert client.get("/api/usage/limits").json() == {**limits, "provider": specs()[0].id}
    with patch.object(deps, "provider_for", lambda *args, **kwargs: _Connection(None)):
        response = client.get("/api/usage/limits")
        assert response.status_code == 200 and response.json() is None


def test_connections_are_described_whole(client):
    assert client.get("/api/providers").json() == _as_json([asdict(spec) for spec in specs()])
