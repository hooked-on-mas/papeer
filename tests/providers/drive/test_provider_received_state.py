"""The received-files state in library.sqlite3 and big-library sync (docs/restructure-cli.md 4.10).

The real fixed host, owner and SQLite; only the HTTP boundary is synthetic (see test_provider_data_plane.py).
"""
import hashlib
import sqlite3
import types
import uuid

import pytest

from test_provider_data_plane import context, google_http, _receipt_value, _cache_http  # noqa: F401 - pytest fixtures and helpers
from papeer.drive import request_group, transport
from papeer.drive.edit_drive import scope_namespace
from papeer.drive.read_ahead import AT_ONCE
from papeer.store.provider.activation import assert_provider_schema, upgrade_provider_metadata


def _rows(owner):
    with sqlite3.connect(owner._path) as db:
        return db.execute('SELECT file_id,kind,applied,body IS NOT NULL FROM canonical_provider_received ORDER BY file_id').fetchall()


def test_a_library_from_before_the_table_still_opens_and_the_next_pass_or_connect_adds_it(context):  # noqa: F811 - pytest fixture
    host, owner, _plan, admit, put, _http = context; admit()
    with sqlite3.connect(owner._path) as db: db.execute('DROP TABLE canonical_provider_received')
    with owner.transaction('provider-read') as db: assert_provider_schema(db)  # offline paths check without any connect
    owner.assert_admitted()
    put('one', _receipt_value()); storage = host.edit_storage(owner)
    assert len(storage.pull()['imports']) == 1 and [row[0] for row in _rows(owner)] == ['one']  # the first pass made it
    with sqlite3.connect(owner._path) as db: db.execute('DROP TABLE canonical_provider_received')
    with owner.transaction('provider-upgrade') as db: upgrade_provider_metadata(db)  # what every connect runs
    assert _rows(owner) == []


def test_a_table_of_another_shape_is_refused(context):  # noqa: F811 - pytest fixture
    _host, owner, _plan, admit, _put, _http = context; admit()
    with sqlite3.connect(owner._path) as db:
        db.execute('DROP TABLE canonical_provider_received'); db.execute('CREATE TABLE canonical_provider_received (owner TEXT, file_id TEXT)')
    with owner.transaction('provider-read') as db:
        with pytest.raises(ValueError, match='provider-schema-invalid'): assert_provider_schema(db)


def test_state_of_another_folder_or_epoch_of_this_library_is_discarded_and_other_libraries_are_left(context):  # noqa: F811 - pytest fixture
    host, owner, plan, admit, put, _http = context; admit()
    scope = plan['binding']['scope']; folder = owner.live_evidence()['folderId']
    value = _receipt_value(); put('one', value); storage = host.edit_storage(owner); storage.pull()
    other_epoch = scope_namespace({**scope, 'epoch': str(uuid.uuid4())}); other_library = scope_namespace({**scope, 'libraryId': str(uuid.uuid4())})
    def stale(namespace, library, folder_id, file_id):
        return (owner.namespace, library, namespace, folder_id, file_id, 'import-receipt', '{}', '0' * 64, 1, None)
    with sqlite3.connect(owner._path) as db:
        db.executemany('INSERT INTO canonical_provider_received VALUES(?,?,?,?,?,?,?,?,?,?)', [
            stale(scope_namespace(scope), scope['libraryId'], 'another-folder', 'old-folder-file'),
            stale(other_epoch, scope['libraryId'], folder, 'old-epoch-file'),
            stale(other_library, 'another-library', folder, 'other-library-file')])
    assert set(host.edit_storage(owner).pull()) >= {'imports'}
    assert [row[0] for row in _rows(owner)] == ['one', 'other-library-file']  # stale ones went, one library's state is not another's business


def test_a_saved_file_with_a_damaged_body_is_read_again_not_trusted(context, monkeypatch):  # noqa: F811 - pytest fixture
    host, owner, _plan, admit, put, _http = context; admit()
    trace = _cache_http(monkeypatch); value = _receipt_value(); put('one', value); host.edit_storage(owner).pull()
    with sqlite3.connect(owner._path) as db:
        db.execute("UPDATE canonical_provider_received SET body=replace(body,'batchId','batchID')")
    assert host.edit_storage(owner).pull()['imports'] == [{'batchId': value['batchId'], 'peerId': value['peerId']}]
    assert trace['bodies']['one'] == 2 and [row[3] for row in _rows(owner)] == [1]


def test_a_pass_cut_off_midway_continues_from_the_files_it_saved(context, monkeypatch):  # noqa: F811 - pytest fixture
    from papeer.drive.request_group import ProviderRequestCancelled
    host, owner, _plan, admit, put, _http = context; admit()
    trace = _cache_http(monkeypatch); values = [_receipt_value() for _ in range(30)]
    for index, value in enumerate(values): put('file-%02d' % index, value)
    first = host.edit_storage(owner); count = []
    def cut(file_id):
        if file_id.startswith('file-'): count.append(1)
        if len(count) == 12: first.cancel()  # while the 12th file is on its way
    trace['after_body'] = cut
    with pytest.raises(ProviderRequestCancelled): first.pull()
    kept = len(_rows(owner))  # the files before the cut one are saved, but for those that were read beside it
    assert 12 - AT_ONCE <= kept <= 11 and [row[0] for row in _rows(owner)] == ['file-%02d' % index for index in range(kept)]
    read = {name: times for name, times in trace['bodies'].items() if name.startswith('file-')}
    assert len(read) <= kept + AT_ONCE and set(read.values()) == {1}
    trace['after_body'] = None
    second = host.edit_storage(owner); incoming = second.pull()  # a new process
    assert len(incoming['imports']) == 30 and incoming['more'] is False
    # Only what was under way at the cut is read twice.
    assert [trace['bodies']['file-%02d' % index] for index in range(30)] == [2 if index >= kept and 'file-%02d' % index in read else 1 for index in range(30)]


class Latency:
    """Every request takes `seconds` of fake time; the request group counts its limit on that clock."""
    def __init__(self, monkeypatch, seconds):
        self.now, self.seconds, self.requests = 1000.0, seconds, 0
        monkeypatch.setattr(request_group, 'time', types.SimpleNamespace(monotonic=lambda: self.now))
        original = transport._open
        def slow(request, timeout):
            self.now += seconds; self.requests += 1
            return original(request, timeout)
        monkeypatch.setattr(transport, '_open', slow)


def _chain(plan, parent, count):
    """`count` library batches, each the child of the one before: a folder library of that many edits."""
    scope = plan['binding']['scope']; batches = []
    for index in range(count):
        batch_id = str(uuid.uuid4())
        batches.append({'kind': 'library', 'id': batch_id, 'libraryId': scope['libraryId'], 'targetId': scope['libraryId'], 'parents': [parent],
                        'changes': [{'type': 'put-folder', 'folder': {'id': str(uuid.uuid4()), 'title': 'f%d' % index, 'parentId': None, 'position': index}}]})
        parent = batch_id
    return batches


def test_1500_files_are_received_by_fresh_processes_in_passes_each_within_the_time_limit(context, monkeypatch):  # noqa: F811 - pytest fixture
    host, owner, plan, admit, put, _http = context; admit()
    scope = plan['binding']['scope']; registry = owner._registry
    admission, _ = registry.admit_provider(owner._authorization, owner._lease_id, owner, scope)
    from papeer.store.repository import SqliteEditRepository
    public = SqliteEditRepository(registry.bind_repository(owner._authorization, owner._lease_id, admission), scope)
    batches = _chain(plan, public.read(scope['libraryId'])['heads'][0], 1500)
    for index, batch in enumerate(batches): put('rec%04d' % index, {'kind': 'edit-record', 'record': {'batch': batch}})
    trace = _cache_http(monkeypatch); clock = Latency(monkeypatch, 0.5)  # 1500 files x 3 requests x 0.5 s: 40 minutes of waiting
    received, passes = [], 0
    while True:
        storage = host.edit_storage(owner)  # a new process each time: nothing is remembered but what library.sqlite3 holds
        incoming = storage.pull(); passes += 1
        ids = [record['batch']['id'] for record in incoming['edits']]; received += ids
        storage.acknowledge_pull(incoming, ids, [], [])  # the repository accepted them (its own cost is not what this test is about)
        if not incoming['more']: break
        assert passes < 10
    assert passes == 3 and clock.now - 1000 > 2000  # three passes of 500 files, each far over the 120 s a whole pass used to have
    assert sorted(received) == sorted(batch['id'] for batch in batches)
    assert all(trace['bodies']['rec%04d' % index] == 1 for index in range(1500))  # each file was read once, in all
    assert {row[2] for row in _rows(owner)} == {1} and not any(row[3] for row in _rows(owner))  # all accepted; no body is kept for them
    last = host.edit_storage(owner); quiet = clock.requests; assert last.pull()['imports'] == [] and last.pull()['edits'] == []
    assert clock.requests - quiet < 40  # nothing to read: a few requests for the listing and the checks, none per file


def _setup(context):  # noqa: F811 - the pytest fixture, passed on
    from papeer.store.repository import SqliteEditRepository
    from sidecar.provider.replication import ProviderReplicationOwner
    host, owner, plan, admit, put, http = context; admit()
    scope = plan['binding']['scope']; registry = owner._registry
    admission, _ = registry.admit_provider(owner._authorization, owner._lease_id, owner, scope)
    public = SqliteEditRepository(registry.bind_repository(owner._authorization, owner._lease_id, admission), scope)
    replication = ProviderReplicationOwner(registry, owner._authorization, owner._lease_id, admission, host)
    return host, owner, plan, put, http, public, replication


def _head(public, plan): return public.read(plan['binding']['scope']['libraryId'])['heads'][0]


def _writes(http): return [entry for entry in http['requests'] if entry[0] in ('POST', 'PUT')]


def test_a_receive_only_pass_sends_nothing_and_a_later_sending_pass_notes_what_it_received(context):  # noqa: F811 - pytest fixture
    host, owner, plan, put, http, public, replication = _setup(context)
    mine = _chain(plan, _head(public, plan), 1)[0]; assert public.commit(mine)['status'] == 'durable'  # waiting to be sent
    theirs = _chain(plan, mine['id'], 3)
    for index, batch in enumerate(theirs): put('their-%d' % index, {'kind': 'edit-record', 'record': {'batch': batch}})
    result = replication.flush(send=False)
    assert (result['read'], result['uploaded'], result['pending'], result['more']) == (3, 0, 1, False) and result['applied'] == 3
    assert _writes(http) == [] and http['created'] == {}
    assert all(public.receipt(batch['id'])['durable'] for batch in theirs) and [r['batch']['id'] for r in public.pending_records()] == [mine['id']]
    assert {row[0]: row[2] for row in _rows(owner)} == {'their-0': 2, 'their-1': 2, 'their-2': 2}  # accepted, not yet noted as imported
    assert not any(public.receipt(batch['id'])['importedBy'] for batch in theirs)
    again = replication.flush(send=False)  # nothing is handed over a second time
    assert (again['read'], again['applied'], again['uploaded']) == (0, 0, 0) and _writes(http) == []
    sent = replication.flush()  # the files that were accepted receive-only are handed over again
    assert sent['uploaded'] == 1 and sent['pending'] == 0 and len(http['created']) == 1  # only my record: Drive hears nothing of what was received
    assert all(public.receipt(batch['id'])['importedBy'] for batch in [*theirs, mine]) and public.pending_records() == []
    assert {row[0]: row[2] for row in _rows(owner)} == {'their-0': 1, 'their-1': 1, 'their-2': 1, next(iter(http['created'])): 1}


def test_an_own_edit_is_one_file_on_drive_and_is_not_read_back(context, monkeypatch):  # noqa: F811 - pytest fixture
    _host, owner, plan, put, http, public, replication = _setup(context)
    mine = _chain(plan, _head(public, plan), 3)
    assert all(public.commit(batch)['status'] == 'durable' for batch in mine) and replication.flush()['uploaded'] == 3
    files = list(http['created']); assert len(files) == 3 and [(row[0], row[2], row[3]) for row in _rows(owner)] == [(file_id, 1, 0) for file_id in sorted(files)]
    def asked_about_them(work):
        before = len(http['requests']); result = work()
        return result, [path for _method, path in http['requests'][before:] if any(file_id in path for file_id in files)]
    result, asked = asked_about_them(replication.flush)
    assert (result['read'], result['applied'], result['uploaded']) == (0, 0, 0) and asked == [] and len(http['created']) == 3
    # Drive raises the version some time after an upload and fills in the checksum: that of the text we sent says it all.
    for file_id in files:
        held = http['files'][file_id]; held['metadata'].update(version='9007199254740999', sha256Checksum=hashlib.sha256(held['bytes']).hexdigest())
    result, asked = asked_about_them(replication.flush); assert (result['read'], asked) == (0, [])
    result, asked = asked_about_them(replication.flush); assert (result['read'], asked) == (0, [])
    # A newer version without a checksum says nothing, so that file is read, once, and compared.
    http['files'][files[0]]['metadata'].update(version='9007199254741000'); del http['files'][files[0]]['metadata']['sha256Checksum']
    result, asked = asked_about_them(replication.flush); assert result['read'] == 1 and asked and all(files[0] in path for path in asked)
    assert asked_about_them(replication.flush)[1] == []


def test_a_file_that_drive_says_is_another_one_is_read_and_refused(context):  # noqa: F811 - pytest fixture
    _host, _owner, plan, _put, http, public, replication = _setup(context)
    assert public.commit(_chain(plan, _head(public, plan), 1)[0])['status'] == 'durable' and replication.flush()['uploaded'] == 1
    held = http['files'][next(iter(http['created']))]; held['bytes'] = held['bytes'].replace(b'"f0"', b'"f1"')
    held['metadata'].update(version='9007199254740999', sha256Checksum=hashlib.sha256(held['bytes']).hexdigest())
    with pytest.raises(ValueError, match='immutable-drive-file-changed'): replication.flush()


def test_the_receipts_of_earlier_versions_are_left_alone(context):  # noqa: F811 - pytest fixture
    _host, owner, plan, put, http, public, replication = _setup(context)
    theirs = _chain(plan, _head(public, plan), 1)[0]; put('their-0', {'kind': 'edit-record', 'record': {'batch': theirs}})
    for index in range(3):
        put('receipt-%d' % index, _receipt_value()); http['files']['receipt-%d' % index]['metadata']['properties']['editKind'] = 'import-receipt'
    before = len(http['requests']); result = replication.flush()
    assert result['read'] == 1 and not any('receipt-' in path for _method, path in http['requests'][before:]) and [row[0] for row in _rows(owner)] == ['their-0']


def test_sync_goes_on_while_a_pass_makes_progress_and_ends_when_it_does_not(context, monkeypatch):  # noqa: F811 - pytest fixture
    from papeer.drive import data_plane
    host, owner, plan, put, http, public, replication = _setup(context)
    theirs = _chain(plan, _head(public, plan), 23)
    for index, batch in enumerate(theirs): put('their-%02d' % index, {'kind': 'edit-record', 'record': {'batch': batch}})
    mine = _chain(plan, theirs[-1]['id'], 1)[0]
    monkeypatch.setattr(data_plane, 'MAX_PULL_FILES', 7)
    outcome = replication.sync(send=False)
    assert outcome['complete'] and not outcome['timedOut'] and outcome['read'] == 23 and outcome['passes'] == 5  # 7+7+7+2, then nothing new
    assert all(public.receipt(batch['id'])['durable'] for batch in theirs) and _writes(http) == []
    assert public.commit({**mine, 'parents': [public.read(plan['binding']['scope']['libraryId'])['heads'][0]]})['status'] == 'durable'
    outcome = replication.sync()  # sends my record; what was received is noted here only
    assert outcome['complete'] and outcome['pending'] == 0 and outcome['uploaded'] == 1 and public.pending_records() == []
    assert replication.sync()['passes'] == 1 and replication.sync()['complete']


def test_sync_stops_at_the_timeout_and_what_it_has_done_is_not_lost(context, monkeypatch):  # noqa: F811 - pytest fixture
    from papeer.drive import data_plane
    host, owner, plan, put, http, public, replication = _setup(context)
    theirs = _chain(plan, _head(public, plan), 12)
    for index, batch in enumerate(theirs): put('their-%02d' % index, {'kind': 'edit-record', 'record': {'batch': batch}})
    monkeypatch.setattr(data_plane, 'MAX_PULL_FILES', 5)
    late = replication.sync(send=False, timeout=0)  # already over: not a single file is read
    assert late['timedOut'] and not late['complete'] and late['read'] == 0
    assert replication.flush(send=False, deadline=0)['more'] is True
    assert replication.sync(send=False, timeout=60)['complete'] and all(public.receipt(batch['id']) for batch in theirs)


def test_a_sync_cut_off_midway_continues_in_a_new_process_and_finishes(context, monkeypatch):  # noqa: F811 - pytest fixture
    from papeer.drive.request_group import ProviderRequestCancelled
    from sidecar.provider.replication import ProviderReplicationOwner
    host, owner, plan, put, http, public, replication = _setup(context)
    theirs = _chain(plan, _head(public, plan), 40)
    for index, batch in enumerate(theirs): put('their-%02d' % index, {'kind': 'edit-record', 'record': {'batch': batch}})
    trace = _cache_http(monkeypatch); count = []
    def cut(file_id):
        if file_id.startswith('their-'): count.append(1)
        if len(count) == 25: replication._storage.cancel()
    trace['after_body'] = cut
    with pytest.raises(ProviderRequestCancelled): replication.sync()
    kept = len(_rows(owner)); read = sum(trace['bodies'].get('their-%02d' % index, 0) for index in range(40))
    assert 25 - AT_ONCE <= kept <= 24 and public.receipt(theirs[0]['id']) is None  # read and saved, not yet received by the repository
    trace['after_body'] = None
    registry = owner._registry; admission, _ = registry.admit_provider(owner._authorization, owner._lease_id, owner, plan['binding']['scope'])
    fresh = ProviderReplicationOwner(registry, owner._authorization, owner._lease_id, admission, host)  # what a restarted sidecar builds
    outcome = fresh.sync()
    assert outcome['complete'] and all(public.receipt(batch['id'])['durable'] for batch in theirs)
    twice = sum(trace['bodies'].get('their-%02d' % index, 0) for index in range(40)) - 40
    assert twice == read - kept <= AT_ONCE  # only the files that were on their way are read twice


def test_a_changed_immutable_file_is_still_an_error_after_a_restart(context, monkeypatch):  # noqa: F811 - pytest fixture
    host, owner, plan, put, http, public, replication = _setup(context)
    batch = _chain(plan, _head(public, plan), 1)[0]; put('their-0', {'kind': 'edit-record', 'record': {'batch': batch}})
    assert replication.sync(send=False)['complete']
    other = _chain(plan, _head(public, plan), 1)[0]; put('their-0', {'kind': 'edit-record', 'record': {'batch': other}})
    http['files']['their-0']['metadata']['version'] = '9007199254740999'
    with pytest.raises(ValueError, match='immutable-drive-file-changed'): replication.sync(send=False)
    assert public.receipt(other['id']) is None


@pytest.mark.slow  # ~65 s: the repository takes the 1500 edits in (run with -m slow)
def test_1500_files_are_received_from_a_fresh_process_by_the_sync_loop(context, monkeypatch):  # noqa: F811 - pytest fixture
    host, owner, plan, put, http, public, replication = _setup(context)
    batches = _chain(plan, _head(public, plan), 1500)
    for index, batch in enumerate(batches): put('rec%04d' % index, {'kind': 'edit-record', 'record': {'batch': batch}})
    trace = _cache_http(monkeypatch); clock = Latency(monkeypatch, 0.5)
    outcome = replication.sync(send=False, timeout=3600)  # 1500 files x 3 requests x 0.5 s of waiting: far over 120 s
    assert outcome['complete'] and outcome['read'] == 1500 and clock.now - 1000 > 2000
    assert all(trace['bodies']['rec%04d' % index] == 1 for index in range(1500)) and _writes(http) == []
    assert public.read(plan['binding']['scope']['libraryId'])['heads'] == [batches[-1]['id']]


def test_a_pass_over_its_deadline_receives_no_record_while_a_resource_is_still_to_fetch():
    from sidecar.provider.sync_once import sync_once
    meta = {'id': 'r1', 'sha256': '0' * 64, 'mediaType': 'application/pdf'}; calls = []
    owner = types.SimpleNamespace(assert_current=lambda: None, assert_admitted=lambda: None, verify_fresh=lambda: None)
    repository = types.SimpleNamespace(resource_metadata=lambda _id: None, receive_records=lambda *_: calls.append('receive'), pending_records=lambda: [])
    storage = types.SimpleNamespace(pull=lambda **options: calls.append(options) or {'resources': [meta], 'edits': [{'batch': {'id': 'b'}}], 'imports': [], 'read': 1, 'more': False},
                                    download_resource=lambda _meta: calls.append('download'),
                                    acknowledge_pull=lambda *args, **options: calls.append(('ack', args[1:], options)) or 0)
    stats = sync_once(owner, repository, storage, 'peer', lambda: False, None, send=False, deadline=0)
    assert stats == {'read': 1, 'more': True, 'applied': 0, 'uploaded': 0, 'pending': 0}
    assert calls == [{'send': False, 'deadline': 0}, ('ack', ([], [], []), {'send': False})]  # nothing downloaded, nothing received, nothing accepted
