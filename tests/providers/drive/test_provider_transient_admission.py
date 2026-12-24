from io import BytesIO
import threading
import json
from urllib.error import HTTPError, URLError
import pytest
from test_provider_data_plane import context  # noqa: F401
from test_provider_verifier import http as google_http  # noqa: F401
from papeer.drive import transport
from sidecar.host.canonical_host import AuthorityError
from sidecar.provider.operations import ProviderOperations
from sidecar.provider.sync_once import sync_once
from papeer.store.repository import SqliteEditRepository


def _google_http_error(url, status, reason):
    body = json.dumps({'error': {'code': status, 'errors': [{'reason': reason}]}}).encode('utf8')
    return HTTPError(url, status, 'error', {}, BytesIO(body))


@pytest.mark.parametrize('reason', ['userRateLimitExceeded', 'rateLimitExceeded', 'backendError'])
def test_403_rate_limit_preserves_admitted_owner_and_host(context, monkeypatch, reason):  # noqa: F811 - imported pytest fixture
    host, owner, plan, admit, _put, _http = context; admit()
    scope = plan['intent']['scope']; operations = ProviderOperations(owner._registry, host)
    selected = plan['descriptor']['id']; summary = host.descriptor(owner._principal, selected)
    token = operations._retain(owner, owner._authorization, owner._lease_id, owner._principal, selected, summary)
    owner._registry.admit_provider(owner._authorization, owner._lease_id, owner, scope)
    initial_open = transport._open

    def rate_limited(request, timeout):
        raise _google_http_error(request.full_url, 403, reason)

    monkeypatch.setattr(transport, '_open', rate_limited)
    with pytest.raises(transport.DriveProviderHttpError, match='drive-provider-http-403') as exc_info:
        operations.resolve(token, owner._authorization, owner._lease_id)
    assert exc_info.value.reason == reason
    assert exc_info.value.transient is True
    owner.assert_current()
    with pytest.raises(transport.DriveProviderHttpError, match='drive-provider-http-403'):
        owner.assert_admitted()
    # Recovering from the transient 403 allows both resolve and transfer again.
    monkeypatch.setattr(transport, '_open', initial_open)
    assert operations.resolve(token, owner._authorization, owner._lease_id) is owner
    assert owner.assert_admitted() == scope
    assert isinstance(host.edit_storage(owner).pull(), dict)


def test_403_rate_limit_on_about_does_not_invalidate_host(context, monkeypatch):  # noqa: F811 - imported pytest fixture
    host, owner, _plan, admit, _put, _http = context; admit()
    initial_open = transport._open

    def rate_limited_about(request, timeout):
        if request.full_url.endswith('/about?fields=user(permissionId)'):
            raise _google_http_error(request.full_url, 403, 'userRateLimitExceeded')
        return initial_open(request, timeout)

    monkeypatch.setattr(transport, '_open', rate_limited_about)
    with pytest.raises(transport.DriveProviderHttpError, match='drive-provider-http-403'):
        host.current()
    monkeypatch.setattr(transport, '_open', initial_open)
    assert host.current() == owner._principal
    owner.assert_current()


def test_403_permission_reason_still_retires_owner_and_host(context, monkeypatch):  # noqa: F811 - imported pytest fixture
    host, owner, _plan, admit, _put, _http = context; admit()
    initial_open = transport._open

    def denied_about(request, timeout):
        if '/about' in request.full_url:
            raise _google_http_error(request.full_url, 403, 'insufficientFilePermissions')
        return initial_open(request, timeout)

    monkeypatch.setattr(transport, '_open', denied_about)
    with pytest.raises(transport.DriveProviderHttpError) as exc_info:
        host.current()
    assert exc_info.value.transient is False
    with pytest.raises((AuthorityError, ValueError), match='provider-operation-invalid|drive-provider-auth-changed'):
        owner.assert_current()


def test_network_error_in_operations_resolve_does_not_revoke_token(context, monkeypatch):  # noqa: F811 - imported pytest fixture
    host, owner, plan, admit, _put, _http = context; admit()
    operations = ProviderOperations(owner._registry, host)
    selected = plan['descriptor']['id']; summary = host.descriptor(owner._principal, selected)
    token = operations._retain(owner, owner._authorization, owner._lease_id, owner._principal, selected, summary)
    initial_open = transport._open

    def offline(request, timeout):
        raise URLError('temporary network down')

    monkeypatch.setattr(transport, '_open', offline)
    with pytest.raises(ValueError, match='drive-provider-network'):
        operations.resolve(token, owner._authorization, owner._lease_id)
    monkeypatch.setattr(transport, '_open', initial_open)
    assert operations.resolve(token, owner._authorization, owner._lease_id) is owner

@pytest.mark.parametrize('failure', ['503', '429'])
def test_transient_descriptor_outage_preserves_admitted_owner_and_requires_fresh_transfer(context, monkeypatch, failure):  # noqa: F811 - imported pytest fixture
    host, owner, plan, admit, _put, http = context; admit()
    scope = plan['intent']['scope']; operations = ProviderOperations(owner._registry, host)
    selected = plan['descriptor']['id']; summary = host.descriptor(owner._principal, selected)
    token = operations._retain(owner, owner._authorization, owner._lease_id, owner._principal, selected, summary)
    admission, admitted = owner._registry.admit_provider(owner._authorization, owner._lease_id, owner, scope)
    assert admitted == scope
    repository = SqliteEditRepository(owner._registry.bind_repository(owner._authorization, owner._lease_id, admission), scope)
    initial_open = transport._open
    def failed(request, timeout):
        raise HTTPError(request.full_url, int(failure), 'offline', {}, None)
    monkeypatch.setattr(transport, '_open', failed)
    with pytest.raises(ValueError, match='drive-provider-http-(503|429)'): operations.resolve(token, owner._authorization, owner._lease_id)
    owner.assert_current()
    assert repository.pending_intents() == []
    assert repository.pending_records() == []
    with owner.transaction('provider-read') as db:
        assert db.execute('SELECT COUNT(*) FROM canonical_provider_bindings').fetchone()[0] >= 1
    with pytest.raises(ValueError, match='drive-provider-http-(503|429)'): owner.assert_admitted()
    class NoTransfer:
        def __getattr__(self, name):
            raise AssertionError('transfer unexpectedly reached: ' + name)
    with pytest.raises(ValueError, match='drive-provider-http-(503|429)'):
        sync_once(owner, NoTransfer(), NoTransfer(), 'unused', lambda: False, NoTransfer())
    # The outage cannot complete a provider operation: a new real fetch is required.
    monkeypatch.setattr(transport, '_open', initial_open)
    assert operations.resolve(token, owner._authorization, owner._lease_id) is owner
    assert owner.assert_admitted() == scope
    assert isinstance(host.edit_storage(owner).pull(), dict)

@pytest.mark.parametrize('status', [401, 403])
def test_descriptor_authorization_denials_still_retire_owner(context, monkeypatch, status):  # noqa: F811 - imported pytest fixture
    host, owner, _plan, admit, _put, _http = context; admit()
    def denied(request, timeout): raise HTTPError(request.full_url, status, 'denied', {}, None)
    monkeypatch.setattr(transport, '_open', denied)
    with pytest.raises(ValueError): owner.verify_fresh()
    with pytest.raises((AuthorityError, ValueError), match='provider-operation-invalid|drive-provider-auth-changed'): owner.assert_current()


def test_real_selected_descriptor_change_stays_sticky(context):  # noqa: F811 - imported pytest fixture
    host, owner, plan, admit, _put, http = context; admit()
    file_id = plan['descriptor']['id']; old = http['files'][file_id]['metadata']['version']
    http['files'][file_id]['metadata']['version'] = str(int(old) + 1)
    with pytest.raises((ValueError, AuthorityError)): owner.verify_fresh()
    http['files'][file_id]['metadata']['version'] = old
    with pytest.raises((ValueError, AuthorityError)): owner.assert_current()

def test_real_provider_account_switch_stays_sticky(context):  # noqa: F811 - imported pytest fixture
    host, owner, _plan, admit, _put, http = context; admit()
    http['principal'] = 'fixture-permission-B'
    with pytest.raises(ValueError, match='drive-principal-changed'): host.current()
    with pytest.raises((ValueError, AuthorityError)): owner.assert_current()


def test_a_pass_asks_about_the_library_file_once_in_a_while(context, monkeypatch):  # noqa: F811 - imported pytest fixture
    from types import SimpleNamespace
    from sidecar.provider import owner as owner_module
    host, owner, _plan, admit, _put, http = context; admit()
    clock = SimpleNamespace(now=1000.0); monkeypatch.setattr(owner_module, 'time', SimpleNamespace(monotonic=lambda: clock.now))
    asked = []
    original = host.descriptor
    monkeypatch.setattr(host, 'descriptor', lambda *args: asked.append(clock.now) or original(*args))
    owner.verify_fresh(); owner.verify_fresh()
    assert len(asked) == 2  # outside a pass every proof asks Drive
    with owner.steady():
        for _ in range(5): owner.assert_admitted()
        assert len(asked) == 2
        clock.now += owner_module.VERIFY_INTERVAL
        for _ in range(5): owner.assert_admitted()
        assert len(asked) == 3
        elsewhere = threading.Thread(target=owner.verify_fresh); elsewhere.start(); elsewhere.join()
        assert len(asked) == 4  # another thread's write is not part of the pass
    owner.verify_fresh(); assert len(asked) == 5
    with pytest.raises(AuthorityError):
        with owner.steady(), owner.steady(): pass
    owner.verify_fresh()


def test_a_library_file_that_changes_during_a_pass_is_noticed_at_the_next_question(context, monkeypatch):  # noqa: F811 - imported pytest fixture
    from types import SimpleNamespace
    from sidecar.provider import owner as owner_module
    host, owner, _plan, admit, _put, http = context; admit()
    clock = SimpleNamespace(now=1000.0); monkeypatch.setattr(owner_module, 'time', SimpleNamespace(monotonic=lambda: clock.now))
    descriptor = owner.live_evidence()['descriptorId']
    with owner.steady():
        owner.assert_admitted()
        http['files'][descriptor]['metadata']['version'] = '999'
        owner.assert_admitted()  # still the answer of a moment ago
        clock.now += owner_module.VERIFY_INTERVAL
        with pytest.raises(AuthorityError, match='provider-descriptor-changed'): owner.assert_admitted()
        with pytest.raises(AuthorityError, match='provider-operation-invalid'): owner.assert_admitted()
    with pytest.raises(AuthorityError, match='provider-operation-invalid'): owner.assert_admitted()


def test_a_lost_login_is_noticed_within_a_pass_without_asking_drive(context):  # noqa: F811 - imported pytest fixture
    host, owner, _plan, admit, _put, http = context; admit()
    with owner.steady():
        owner.assert_admitted(); host._invalidate(); http['requests'].clear()
        with pytest.raises((ValueError, AuthorityError)): owner.assert_admitted()
        assert http['requests'] == []
