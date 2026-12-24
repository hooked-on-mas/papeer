"""Which permission the sidecar's commands act with (sidecar/host/commands_host.py) and the one-transaction
read, build and save they write with (SqliteEditRepository.commit_built / publish_built)."""
import json
from uuid import uuid4

import pytest

from _native_owner_api import AUTH, TOKEN, owner_api
from papeer.commands.errors import CommandError
from papeer.infra import paths
from papeer.store.model import canonical_json
from sidecar.host import commands_host

LIBRARY = "00000000-0000-4000-8000-000000000001"
VERSION = "00000000-0000-4000-8000-000000000002"
BEARER = "Bearer " + TOKEN


def seed(repository):
    repository.initialize({"kind": "library", "id": repository.scope["libraryId"], "version": VERSION,
                           "items": [], "folders": [], "links": [], "deletions": []})


@pytest.fixture
def api(tmp_path, monkeypatch):
    with owner_api(tmp_path, monkeypatch, LIBRARY, "commands-epoch", seed=seed) as api:
        yield api


def folder_batch(current, title="new"):
    heads, _ = current(LIBRARY)
    return {"kind": "library", "id": str(uuid4()), "libraryId": LIBRARY, "targetId": LIBRARY, "parents": heads,
            "changes": [{"type": "put-folder",
                         "folder": {"id": str(uuid4()), "title": title, "parentId": None, "position": 0}}]}


def state(repository):
    heads, states = repository.read_current([LIBRARY])[LIBRARY]
    return heads, states[0]


def make_drive(api):
    with api.connection() as db:
        identity, payload = db.execute("SELECT identity,payload FROM canonical_profiles").fetchone()
        profile = {**json.loads(payload), "remote": {"kind": "drive", "folderId": "folder"}}
        db.execute("UPDATE canonical_profiles SET payload=? WHERE identity=?", (canonical_json(profile), identity))


def test_commit_built_saves_what_it_built_from_the_current_head(api):
    with commands_host.writing(BEARER, None) as (library, repository):
        assert library["storage"] == "local"
        first = repository.commit_built(LIBRARY, folder_batch)
        second = repository.commit_built(LIBRARY, folder_batch)  # Built on the first one: no conflict.
        heads, snapshot = state(repository)
    assert first["status"] == second["status"] == "durable"
    assert heads == [second["receipt"]["id"]] and len(snapshot["folders"]) == 2


def test_commit_built_writes_nothing_when_refused_or_given_nothing(api):
    def refuse(current):
        raise CommandError("conflict", "changed")

    with commands_host.writing(BEARER, LIBRARY) as (_, repository):
        before = api.rows()
        assert repository.commit_built(LIBRARY, lambda current: None) is None
        with pytest.raises(CommandError, match="changed"):
            repository.commit_built(LIBRARY, refuse)
        with pytest.raises(ValueError, match="batch-scope"):
            repository.commit_built(str(uuid4()), folder_batch)
        with pytest.raises(ValueError, match="missing-target"):
            repository.commit_built(LIBRARY, lambda current: current(str(uuid4())))
        assert api.rows() == before


def test_publish_built_adds_an_item_and_its_content_once(api):
    item_id, batch_id = str(uuid4()), str(uuid4())
    built = []

    def build(current):
        heads, _ = current(LIBRARY)
        item = {"id": item_id, "kind": "markdown", "title": "memo", "ownerId": None, "folderId": None, "position": 0,
                "tags": [], "read": False, "metadata": {}}
        content = {"kind": "markdown", "id": item_id, "version": str(uuid4()), "content": "body", "appendIds": [],
                   "imageResources": []}
        built.append({"libraryBatch": {"kind": "library", "id": batch_id, "libraryId": LIBRARY, "targetId": LIBRARY,
                                       "parents": heads, "changes": [{"type": "put-item", "item": item}]},
                      "content": content})
        return built[-1]

    with commands_host.writing(BEARER, None) as (_, repository):
        assert repository.publish_built(build)["status"] == "durable"
        assert repository.publish_built(lambda current: built[0])["status"] == "durable"  # A retry.
        assert repository.publish_built(lambda current: None) is None
        assert [item["id"] for item in state(repository)[1]["items"]] == [item_id]
        assert repository.read(item_id)["checkpoint"]["root"]["content"] == "body"


def test_a_reading_repository_refuses_writes(api):
    before = api.rows()
    with pytest.raises(CommandError) as refused:
        with commands_host.reading(BEARER, None) as (_, repository):
            repository.commit_built(LIBRARY, folder_batch)
    assert refused.value.details == {"reason": "operation-denied"}
    assert api.rows() == before


def test_a_drive_library_is_read_offline_and_written_only_with_the_window(api):
    make_drive(api)
    with commands_host.reading(BEARER, None) as (library, repository):
        assert library["storage"] == "google-drive" and state(repository)[0] == [VERSION]
        assert repository.pending_records() == []

    class NoReplication:
        def live_admission(self, scope):
            assert scope == api.scope
            return None

    for hub in (None, NoReplication()):
        with pytest.raises(CommandError) as refused:
            with commands_host.writing(BEARER, None, hub=hub):
                raise AssertionError("not writable")
        assert refused.value.code == "drive-unavailable" and refused.value.hint

    class Offline:
        def live_admission(self, scope):
            raise ValueError("drive-provider-not-connected")

    with pytest.raises(CommandError) as refused:
        with commands_host.writing(BEARER, None, hub=Offline()):
            raise AssertionError("not writable")
    assert refused.value.code == "drive-login-required"


def test_writing_takes_no_start_of_a_library_id(api):
    with pytest.raises(CommandError) as refused:
        with commands_host.writing(BEARER, LIBRARY[:8]):
            raise AssertionError("not chosen")
    assert refused.value.code == "not-found"


def test_the_default_library_of_this_pc(api):
    second = "00000000-0000-4000-8000-000000000009"
    with api.connection() as db:
        account = api.scope["accountId"]
        payload = json.loads(db.execute("SELECT payload FROM canonical_profiles").fetchone()[0])
        payload["identity"]["libraryId"] = payload["origin"]["installedScope"]["libraryId"] = second
        payload["title"] = "second"
        db.execute("INSERT INTO canonical_profiles VALUES (?,?,?,?,?)",
                   (canonical_json([account, second]), account, second, None, canonical_json(payload)))
    with pytest.raises(CommandError) as refused:
        with commands_host.reading(BEARER, None):
            raise AssertionError("not chosen")
    assert refused.value.code == "library-required" and len(refused.value.details["libraries"]) == 2
    answer = api.client.post("/api/commands/ls", json={}, headers=AUTH)
    assert answer.status_code == 400 and answer.json()["code"] == "library-required"
    paths.device_directory().mkdir(parents=True, exist_ok=True)
    (paths.device_directory() / "settings.json").write_text(json.dumps({"cli": {"defaultLibrary": LIBRARY}}), "utf-8")
    with commands_host.reading(BEARER, None) as (library, _):
        assert library["id"] == LIBRARY and library["default"]


def test_a_database_that_stays_locked_is_in_use_and_not_damaged(api, monkeypatch):
    monkeypatch.setattr(commands_host, "discover_local_grant", lambda _path: {"status": "blocked", "reason": "database-busy"})
    with pytest.raises(CommandError) as refused:
        with commands_host.reading(BEARER, None):
            raise AssertionError("not read")
    assert refused.value.code == "internal" and "使用中" in refused.value.message
