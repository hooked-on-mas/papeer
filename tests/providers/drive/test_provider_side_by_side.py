"""Files of one pass sent and received side by side: what is noted as sent, what a cut or a failure leaves, how much at once.

The real fixed host, owner and SQLite; only the HTTP boundary is synthetic (see test_provider_data_plane.py).
"""
import sqlite3
import threading
import time
import types
import uuid

import pytest

from test_provider_data_plane import context, google_http  # noqa: F401 - pytest fixtures
from test_provider_received_state import _chain, _head, _setup
from papeer.drive import transport
from papeer.drive.read_ahead import AT_ONCE, consume_in_order


class Wire:
    """Every request takes a moment of real time, so that requests can overlap; `hook(request)` runs within it."""
    def __init__(self, monkeypatch, seconds=.01):
        self.most, self.now, self.hook, self._lock = 0, 0, None, threading.Lock()
        original = transport._open
        def slow(request, timeout):
            with self._lock: self.now += 1; self.most = max(self.most, self.now)
            try:
                if self.hook is not None: self.hook(request)
                time.sleep(seconds); return original(request, timeout)
            finally:
                with self._lock: self.now -= 1
        monkeypatch.setattr(transport, '_open', slow)


def _pending(public): return {record['batch']['id'] for record in public.pending_records()}


def _sent(http):
    """logical id -> the times its file was made, of the edits this device sent."""
    return {http['files'][file_id]['metadata']['properties']['objectId']: times for file_id, times in http['created'].items()
            if http['files'][file_id]['metadata']['properties'].get('editKind') == 'edit-record'}


def _helpers(): return [thread for thread in threading.enumerate() if thread.name.startswith('drive-file')]


def test_waiting_edits_go_out_side_by_side_and_each_is_made_once(context, monkeypatch):  # noqa: F811 - pytest fixture
    _host, owner, plan, _put, http, public, replication = _setup(context)
    mine = [batch['id'] for batch in _chain(plan, _head(public, plan), 20) if public.commit(batch)['status'] == 'durable']
    wire = Wire(monkeypatch); before = len(http['requests']); kept = []
    def ids_kept(request):
        if request.method == 'POST':
            with sqlite3.connect(owner._path) as db: kept.append(db.execute("SELECT count(*) FROM canonical_provider_artifacts WHERE request_id LIKE 'transfer:%'").fetchone()[0])
    wire.hook = ids_kept; result = replication.flush()
    assert kept == [20] * 20  # every id is stored before the first upload
    assert (result['uploaded'], result['pending'], _pending(public)) == (20, 0, set()) and _sent(http) == dict.fromkeys(mine, 1)
    assert 2 <= wire.most <= AT_ONCE and _helpers() == []
    asked = [path for _method, path in http['requests'][before:]]
    assert sum(path.endswith('/generateIds') for path in asked) == 1  # one question for the ids of all 20
    assert len(asked) <= 20 * 4 + 20  # an upload and its three reads each; the checks around them do not grow with the number


def test_a_lost_reply_leaves_that_edit_waiting_and_its_repeat_goes_to_the_same_file(context, monkeypatch):  # noqa: F811 - pytest fixture
    _host, _owner, plan, _put, http, public, replication = _setup(context)
    for batch in _chain(plan, _head(public, plan), 20): assert public.commit(batch)['status'] == 'durable'
    order = [record['batch']['id'] for record in public.pending_records()]
    wire = Wire(monkeypatch); ids = []
    def note(request):
        if request.method == 'POST' and len(ids) < 1:
            ids.append(None); http['lose'].update('generated-%d' % index for index in range(http['allocated'] - 20 + 9, http['allocated'] - 20 + 10))
    wire.hook = note
    with pytest.raises(ValueError, match='drive-provider-network'): replication.flush()
    assert _pending(public) == set(order[9:]) and _helpers() == []  # those before it are noted, in order; it and what went beside it are not
    made = _sent(http); assert set(order[:10]) <= set(made) and len(made) < 20  # the lost one was made, and nothing started long after it
    wire.hook = None; result = replication.flush()
    assert result['pending'] == 0 and _pending(public) == set() and _sent(http) == dict.fromkeys(order, 1)


def test_a_stop_while_sending_ends_every_helper_and_notes_only_what_drive_holds(context, monkeypatch):  # noqa: F811 - pytest fixture
    _host, _owner, plan, _put, http, public, replication = _setup(context)
    order = [batch['id'] for batch in _chain(plan, _head(public, plan), 20) if public.commit(batch)['status'] == 'durable']
    wire = Wire(monkeypatch); posts = []
    def stop(request):
        if request.method == 'POST':
            posts.append(1)
            if len(posts) == 10: replication.suspend()
    wire.hook = stop
    assert replication.flush() is None or replication.snapshot()['suspended']
    assert replication.wait_drained(1) and _helpers() == [] and len(posts) < 20
    noted = set(order) - _pending(public); assert noted < set(order) and noted <= set(_sent(http))
    wire.hook = None; replication.resume()
    assert _pending(public) == set() and _sent(http) == dict.fromkeys(order, 1)


def test_the_helpers_of_a_pass_ask_for_the_library_file_once_when_the_answer_is_old(context, monkeypatch):  # noqa: F811 - pytest fixture
    host, owner, _plan, _put, _http, _public, replication = _setup(context)
    asked = []; original = owner._ask_descriptor
    def ask(): asked.append(threading.current_thread().name); time.sleep(.05); return original()
    monkeypatch.setattr(owner, '_ask_descriptor', ask)
    storage = replication._storage
    with storage.pass_scope(), owner.steady():
        owner._proof = None; helper = storage.helper_scope()
        def check(_item):
            with helper(): return owner.verify_fresh()['id']
        found = []; consume_in_order(range(AT_ONCE), check, lambda _item, value: found.append(value))
    assert len(asked) == 1 and asked[0].startswith('drive-file') and found == [owner.live_evidence()['descriptorId']] * AT_ONCE
    with pytest.raises(ValueError, match='provider-io-group-changed'):  # the pass is over: nobody joins it any more
        with helper(): pass
    assert host._request_group() is None and not host._io_groups


def test_ids_are_kept_before_the_first_upload_and_only_the_missing_ones_are_asked_for(context):  # noqa: F811 - pytest fixture
    _host, _owner, _plan, _put, http, _public, replication = _setup(context)
    ids = replication._transfer_ids; entries = [(str(uuid.uuid4()), '%064x' % index) for index in range(5)]
    first = ids.ensure('record', *entries[2], 1); before = len(http['requests'])
    every = ids.ensure_all('record', entries); asked = [path for _method, path in http['requests'][before:]]
    assert every[2] == first and len({item[0] for item in every}) == 5 and sum(path.endswith('/generateIds') for path in asked) == 1
    before = len(http['requests']); assert ids.ensure_all('record', entries) == every
    assert not any(path.endswith('/generateIds') for _method, path in http['requests'][before:])
    with pytest.raises(ValueError): ids.ensure_all('record', [(entries[0][0], 'f' * 64)])  # another content under a kept id
    with pytest.raises(ValueError, match='provider-transfer-invalid'): ids.ensure_all('record', [entries[0], entries[0]])


def test_new_items_and_what_names_files_go_first_each_behind_its_files(monkeypatch):
    from sidecar.provider import sync_once as module
    monkeypatch.setattr(module, '_resource_ids', lambda record: record.get('files', []))
    records = [{'batch': {'id': 'line-1'}}, {'batch': {'id': 'image'}, 'files': ['png']}, {'batch': {'id': 'line-2'}},
               {'batch': {'id': 'paper'}, 'publication': {}, 'files': ['pdf']}]
    order = []; done = lambda *_args, **_options: None  # noqa: E731
    owner = types.SimpleNamespace(assert_current=done, assert_admitted=done, verify_fresh=done)
    repository = types.SimpleNamespace(receive_records=done, pending_records=lambda: records, acknowledge=lambda batch_id, peer_id=None: None if peer_id else order.append('noted ' + batch_id),
                                       read_resource=lambda resource_id: {'metadata': {'id': resource_id}, 'bytes': b''})
    storage = types.SimpleNamespace(pull=lambda **_options: {'resources': [], 'edits': [], 'imports': [], 'read': 0, 'more': False}, acknowledge_pull=lambda *_args, **_options: 0,
                                    upload_json=lambda batch_id, _envelope, provider_file_id: order.append(batch_id),
                                    save_resource=lambda metadata, _bytes, **_retained: order.append(metadata['id']))
    ids = types.SimpleNamespace(ensure=lambda _kind, _id, _digest, count: ['x'] * count, ensure_all=lambda _kind, entries: [['x']] * len(entries))
    stats = module.sync_once(owner, repository, storage, 'peer', lambda: False, ids)
    assert order[:6] == ['pdf', 'paper', 'noted paper', 'png', 'image', 'noted image']
    assert set(order[6:]) == {'line-1', 'line-2', 'noted line-1', 'noted line-2'} and (stats['uploaded'], stats['pending']) == (6, 0)


def test_side_by_side_keeps_the_order_and_ends_what_is_under_way_before_it_fails():
    started, ended, consumed = [], [], []
    def load(item):
        started.append(item); time.sleep(.02 if item % 2 else .001)
        ended.append(item)
        if item == 7: raise ValueError('seventh')
        return item * 2
    with pytest.raises(ValueError, match='seventh'): consume_in_order(range(100), load, lambda item, value: consumed.append((item, value)))
    assert consumed == [(item, item * 2) for item in range(7)]
    assert sorted(started) == sorted(ended) and len(started) <= 7 + AT_ONCE and _helpers() == []
    consume_in_order([], load, None)
