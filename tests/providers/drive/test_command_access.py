"""A command writes a Drive library with the permission of the window's open replication (fake Google)."""
from uuid import uuid4

import pytest

from test_provider_data_plane import context  # noqa: F401 - reuse real authority and fake HTTP fixtures
from test_provider_verifier import http as google_http  # noqa: F401 - transitive fixture for context
from papeer.commands.errors import CommandError
from sidecar.host import commands_host
from sidecar.provider.hub import NativeProviderHub


def test_a_command_borrows_the_windows_replication(context, monkeypatch):  # noqa: F811 - pytest fixture injection
    host, owner, plan, admit, _put, _http = context
    admit()
    registry, authorization, lease = owner._registry, owner._authorization, owner._lease_id
    monkeypatch.setattr(commands_host, "authority", registry)
    scope = plan["binding"]["scope"]
    hub = NativeProviderHub(registry, host)
    assert hub.live_admission(scope) is None

    # Offline reading, although the library belongs to the account that made it, not to this device's.
    assert scope["accountId"] != registry._lease(authorization, lease)["grant"]["namespaceId"]
    with commands_host.reading(authorization, None) as (library, repository):
        assert library["storage"] == "google-drive"
        assert scope["libraryId"] in repository.read_current([scope["libraryId"]])

    token = hub._operations.capture_owner(authorization, lease)
    admission, _ = registry.admit_provider(authorization, lease, owner, scope)
    hub.open_replication(authorization, lease, token, admission)
    window_lease, window_admission, replication = hub.live_admission(scope)
    assert (window_lease, window_admission) == (lease, admission)
    assert hub.live_admission({**scope, "epoch": "other"}) is None

    def add_folder(current):
        heads, _ = current(scope["libraryId"])
        return {"kind": "library", "id": str(uuid4()), "libraryId": scope["libraryId"], "targetId": scope["libraryId"],
                "parents": heads, "changes": [{"type": "put-folder", "folder": {
                    "id": str(uuid4()), "title": "from the CLI", "parentId": None, "position": 0}}]}

    with commands_host.writing(authorization, None, hub=hub) as (library, repository):
        assert library["storage"] == "google-drive"
        assert repository.commit_built(scope["libraryId"], add_folder)["status"] == "durable"
        assert len(repository.pending_records()) == 1
    # The borrowed lease and admission stay the window's.
    assert hub.live_admission(scope) is not None

    with pytest.raises(CommandError) as refused:
        with commands_host.writing(authorization, None, hub=hub) as (_, repository):
            registry.release(authorization, lease, admission)  # The window let go in the middle.
            repository.commit_built(scope["libraryId"], add_folder)
    assert refused.value.code == "drive-unavailable"
    assert hub.live_admission(scope) is None

    second, _ = registry.admit_provider(authorization, lease, owner, scope)
    hub.open_replication(authorization, lease, token, second)
    borrowed = hub.live_admission(scope)
    assert borrowed is not None and borrowed[1] == second
    borrowed[2].suspend()  # The window switched away.
    assert hub.live_admission(scope) is None
    hub.close()
