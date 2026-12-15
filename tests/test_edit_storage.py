"""The native edit API leaves an old library folder beside canonical storage untouched."""
import json
from pathlib import Path

from _native_owner_api import TOKEN, owner_api
from sidecar import deps

FIXTURE = json.loads((Path(__file__).parent / "fixtures/shared-edits.json").read_text("utf-8"))
SCOPE = {"accountId": "fixture", "libraryId": FIXTURE["libraryId"], "epoch": "separate-native"}


def test_default_native_api_does_not_depend_on_legacy_library_initialization(tmp_path, monkeypatch):
    # The owner API needs the real bearer, durable grant, lease and admission; development no-auth grants no owner
    # authority and initialize is closed to the owner (D2), so the root is seeded through the test-only Core harness.
    source = tmp_path / "legacy"
    source.mkdir()
    seed = lambda repo: repo.initialize(FIXTURE["document"])  # noqa: E731
    with owner_api(tmp_path, monkeypatch, SCOPE["libraryId"], SCOPE["epoch"], seed, data_dir=source) as api:
        client, scope = api.client, api.scope
        before = api.rows()
        assert api.post("initialize", {"scope": scope, "root": FIXTURE["document"]}).status_code == 403
        assert api.rows() == before
        assert api.post("read", {"scope": scope, "targetId": FIXTURE["document"]["id"]}).json()["heads"] == [FIXTURE["document"]["version"]]
        monkeypatch.setenv("PAPEER_DEV_NO_AUTH", "1")
        monkeypatch.setattr(deps, "get_auth_token", lambda: None)
        assert client.post("/api/edits/read", json={"scope": scope, "targetId": FIXTURE["document"]["id"]},
                           headers={key: value for key, value in api.headers.items() if key != "Authorization"}).status_code == 403
        monkeypatch.delenv("PAPEER_DEV_NO_AUTH")
        monkeypatch.setattr(deps, "get_auth_token", lambda: TOKEN)
        # An old source appearing beside canonical storage stays untouched without blocking ordinary I/O (M4).
        (source / "library.sqlite3").write_bytes(b"raw input")
        assert api.post("read", {"scope": scope, "targetId": FIXTURE["document"]["id"]}).status_code == 200
        assert (source / "library.sqlite3").read_bytes() == b"raw input"
