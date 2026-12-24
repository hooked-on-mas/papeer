"""The copy of a Drive library this PC holds: usable without Google and without a passphrase, never a transfer."""
from copy import deepcopy

import pytest
from test_provider_data_plane import context as drive_context  # noqa: F401
from test_provider_verifier import http as google_http  # noqa: F401

from papeer.store.repository import SqliteEditRepository
from sidecar.host.canonical_host import AuthorityError, NativeAuthority
from sidecar.provider.offline.device_copy import device_copies
from sidecar.provider.replication import ProviderReplicationOwner
from test_native_offline import folder_batch


@pytest.fixture
def context(request):
    return request.getfixturevalue('drive_context')


def opened(registry, authorization, lease):
    copy, = device_copies(registry, authorization, lease)['libraries']
    proof = registry.inspect_handle(authorization, lease, copy['handleId'])
    return copy, proof, SqliteEditRepository(registry.bind_repository(authorization, lease, proof['admissionId']), proof['scope'])


def test_edits_made_without_google_stay_pending_and_match_the_online_admission(context):
    host, owner, plan, activate, _put, http = context
    activate(); registry, authorization, lease = owner._registry, owner._authorization, owner._lease_id
    online, scope = registry.admit_provider(authorization, lease, owner, owner.descriptor()['scope'])
    fingerprint = registry.revalidate(authorization, lease, online)['fingerprint']
    before = deepcopy(http['requests'])
    # A new sidecar that never reached Google.
    cold = NativeAuthority(); lease = cold.issue(authorization)
    copy, proof, repository = opened(cold, authorization, lease)
    assert copy == {'leaseId': lease, 'handleId': copy['handleId'], 'requestId': plan['requestId'],
                    'title': plan['title'], 'authorizationMode': 'provider-offline'}
    # The open editor moves between the two without reloading only when both prove the same admission.
    assert proof['scope'] == scope and proof['fingerprint'] == fingerprint and proof['authorizationMode'] == 'provider-offline'
    batch = folder_batch(repository, 'Written without Google')
    assert repository.commit(batch)['status'] == 'durable'
    assert batch['id'] in {record['batch']['id'] for record in repository.pending_records()}
    with pytest.raises(AuthorityError, match='provider-admission-invalid'):
        ProviderReplicationOwner(cold, authorization, lease, proof['admissionId'], host)
    assert http['requests'] == before
    # The online admission sees the same edit as still to be sent.
    assert registry.revalidate(authorization, owner._lease_id, online)['fingerprint'] == fingerprint


def test_a_login_in_the_same_process_leaves_the_open_copy_alone_until_its_lease_is_released(context):
    _host, owner, _plan, activate, _put, _http = context
    activate(); registry, authorization = owner._registry, owner._authorization
    lease = registry.issue(authorization)
    _copy, proof, repository = opened(registry, authorization, lease)
    registry.admit_provider(authorization, owner._lease_id, owner, owner.descriptor()['scope'])
    registry.release(authorization, owner._lease_id)
    assert repository.commit(folder_batch(repository, 'Still open'))['status'] == 'durable'
    registry.release(authorization, lease)
    with pytest.raises(AuthorityError): registry.revalidate(authorization, lease, proof['admissionId'])


def test_nothing_is_offered_before_activation_or_after_the_binding_is_retired(context):
    from sidecar.host.canonical_host import _existing
    _host, owner, _plan, activate, _put, _http = context
    registry, authorization, lease = owner._registry, owner._authorization, owner._lease_id
    assert device_copies(registry, authorization, lease) == {'libraries': []}
    activate()
    _copy, proof, _repository = opened(registry, authorization, lease)
    with _existing(registry._leases[lease]['path'], True) as db: db.execute('DELETE FROM canonical_provider_bindings')
    assert device_copies(registry, authorization, lease) == {'libraries': []}
    with pytest.raises(Exception): registry.revalidate(authorization, lease, proof['admissionId'])  # noqa: B017, PT011
    with pytest.raises(AuthorityError): device_copies(registry, authorization, 'forged')
