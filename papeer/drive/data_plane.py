"""Private fixed-Google data plane; no import/adoption/outbox/replication writer.

DriveEditStorage namespace/framing and canonical model validators are reused.
A real ProviderOperationOwner supplies scope/admission; serialized input cannot.
"""
from contextlib import contextmanager, nullcontext
from copy import deepcopy
import hashlib
import json
import re
import threading
import time

from papeer.drive.edit_drive import DriveEditStorage, scope_namespace
from papeer.drive.read_ahead import consume_in_order
from papeer.store.model import canonical_json
from papeer.store.contracts import validate_repositorycheckpoint
from papeer.store.edits.records import assert_edit_record
from papeer.store.edits.datasets import assert_dataset_manifest, assert_dataset_checkpoint, checkpoint_hash
from papeer.store.edits.resources import assert_resource_metadata
from papeer.store.provider import received
from papeer.drive.transport import DriveProviderHttpError, _id
from papeer.drive.verifier import FIELDS, _validated_metadata

MAX_JSON_BYTES = 16 * 1024 * 1024
MAX_RESOURCE_BYTES = 128 * 1024 * 1024
# One pass reads at most this many bytes / files it has not read before (what an earlier pass saved is not
# counted); the rest is left for the next pass. A read of the whole folder (dataset) has no state to continue from.
MAX_PULL_BYTES = 128 * 1024 * 1024
MAX_PULL_FILES = 500
# A pass hands over resource descriptors first: a record may only be received once the resources it names are.
_PULL_ORDER = {'resource': 0, 'dataset-manifest': 1, 'repository-checkpoint': 1, 'edit-record': 2, 'import-receipt': 3}
_UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')


def _json(raw):
    def pairs(items):
        value = {}
        for key, item in items:
            if key in value: raise ValueError('drive-duplicate-json-key')
            value[key] = item
        return value
    try:
        return json.loads(raw.decode('utf8', errors='strict'), object_pairs_hook=pairs,
                          parse_constant=lambda _value: (_ for _ in ()).throw(ValueError('drive-json-number')))
    except (ValueError, UnicodeError):
        raise ValueError('drive-envelope-json') from None


def _envelope(value, scope):
    if not isinstance(value, dict): raise ValueError('invalid-edit-envelope')
    kind = value.get('kind')
    keys = {'edit-record': {'kind', 'record'}, 'import-receipt': {'kind', 'batchId', 'peerId'},
            'dataset-manifest': {'kind', 'manifest'}, 'repository-checkpoint': {'kind', 'checkpoint'},
            'resource': {'kind', 'metadata', 'blobId'}}
    if kind not in keys or set(value) != keys[kind]: raise ValueError('invalid-edit-envelope')
    if kind == 'edit-record':
        assert_edit_record(value['record'])
        if value['record']['batch']['libraryId'] != scope['libraryId']: raise ValueError('batch-scope')
    elif kind == 'import-receipt':
        if any(not isinstance(value[key], str) or not _UUID.fullmatch(value[key]) for key in ['batchId', 'peerId']):
            raise ValueError('invalid-import-receipt')
    elif kind == 'dataset-manifest': assert_dataset_manifest(value['manifest'], scope)
    elif kind == 'repository-checkpoint':
        validate_repositorycheckpoint(value['checkpoint'])
        if value['checkpoint']['libraryId'] != scope['libraryId']: raise ValueError('batch-scope')
    else:
        assert_resource_metadata(value['metadata']); _id(value['blobId'])
    return value


def _same_file(before, after, data):
    """Whether two headers around a download of `data` are of the same file. Drive raises `version` and fills
    in `sha256Checksum` some time after an upload; nothing else may differ, and a checksum must be the data's."""
    late = ('version', 'sha256Checksum')
    checksum = hashlib.sha256(data).hexdigest()
    return ({key: value for key, value in before.items() if key not in late}
            == {key: value for key, value in after.items() if key not in late}
            and all(header.get('sha256Checksum') in (None, checksum) for header in (before, after)))


class _ProviderDriveStorage(DriveEditStorage):
    """Constructed only by the fixed host. Inherits the existing namespace query.

    Normal writable pulls replay until durable acknowledgement; dataset pulls remain complete.
    Fresh admission and metadata checks remain authoritative.
    """
    def __init__(self, host, owner, writable):
        from sidecar.provider.owner import ProviderOperationOwner
        if type(owner) is not ProviderOperationOwner: raise ValueError('provider-owner-required')
        self._host, self._owner, self._writable = host, owner, writable
        self._io_lock = threading.Lock(); self._io_group = None; self._active_groups = set(); self._io_cancelled = False
        # _seen: file id -> SHA-256 of its normalized envelope, the immutable-file anchor (a writable storage also
        # starts from the digests it saved). _references: resource id -> descriptor and blob ids, rebuilt by every pass.
        self._seen, self._uploads, self._references = {}, {}, {}
        # What an upload of this pass left on Drive, until note_sent keeps it: object id -> saved row.
        self._sent = {}
        self._delivery = None
        self._delivery_generation = 0
        self._received = None
        with self.pass_scope(), owner.provider_guard(host):
            if not writable: owner.verify_fresh()
            descriptor, evidence = owner.descriptor(), owner.live_evidence()
            if not descriptor or not evidence: raise ValueError('provider-descriptor-required')
            self._scope = deepcopy(descriptor['scope']); self.namespace = scope_namespace(self._scope)
            self.folder_id = _id(evidence['folderId'])
            if writable and owner.assert_admitted() != self._scope: raise ValueError('provider-admission-required')
            if writable:
                from sidecar.provider.received_state import ReceivedState
                self._received = ReceivedState(owner, self._scope, self.folder_id)

    def cancel(self):
        with self._io_lock:
            self._io_cancelled = True
            self._delivery = None; self._delivery_generation += 1
            groups = set(self._active_groups)
            if self._io_group is not None: groups.add(self._io_group)
        for group in groups: group.cancel()

    def renew(self):
        with self._io_lock:
            if self._active_groups: raise ValueError('provider-io-in-flight')
            previous = self._io_group
            self._delivery = None; self._delivery_generation += 1
            self._io_group = self._host.new_request_group(); self._io_cancelled = False
        if previous is not None: previous.close()

    def finish(self):
        with self._io_lock:
            if self._active_groups: raise ValueError('provider-io-in-flight')
            group, self._io_group = self._io_group, None
        if group is not None: group.close()

    @contextmanager
    def pass_scope(self):
        previous = self._host._request_group()
        if previous is not None:
            previous.check(); yield; previous.check(); return
        with self._io_lock:
            if self._io_cancelled:
                from papeer.drive.request_group import ProviderRequestCancelled
                raise ProviderRequestCancelled('provider-io-cancelled')
            automatic = self._io_group is None
            group = self._host.new_request_group() if automatic else self._io_group
            if group is None: raise ValueError('provider-io-group-missing')
            self._active_groups.add(group)
        try:
            with self._host.io_scope(group): yield
        finally:
            with self._io_lock: self._active_groups.discard(group)
            if automatic: group.close()

    @contextmanager
    def _guard(self, write=False):
        if write and not self._writable: raise ValueError('provider-read-only')
        with self.pass_scope(), self._owner.provider_guard(self._host):
            if not self._writable: self._owner.verify_fresh()
            if self._owner.descriptor()['scope'] != self._scope or self._owner.live_evidence()['folderId'] != self.folder_id:
                raise ValueError('provider-binding-changed')
            if self._writable and self._owner.assert_admitted() != self._scope: raise ValueError('provider-admission-required')
            yield
            if not self._writable: self._owner.verify_fresh()
            if self._writable and self._owner.assert_admitted() != self._scope: raise ValueError('provider-admission-required')

    def helper_scope(self):
        """What a helper thread of the running pass has to enter around its requests: a function that gives a new
        context manager. Asked for on the thread of the pass, whose request group and steadiness it carries over.
        Without a pass nothing is shared: every file then has a request group of its own, as on this thread."""
        group, steady = self._host._request_group(), self._owner.is_steady
        if group is None: return nullcontext
        return lambda: self._owner.helper_scope(self._host, group, steady)

    def _header(self, file_id, marker, downloadable=True):
        value = self._host._metadata(_id(file_id), downloadable)
        if (value.get('properties', {}).get('papeer') != marker or value['properties'].get('scope') != self.namespace
                or value.get('parents') != [self.folder_id]): raise ValueError('resource-scope-or-version')
        return value

    def exchange_reading(self, device, payload):
        # A reader's own file only. These files never participate in edit validation, history or receipts.
        if not _UUID.fullmatch(device): raise ValueError('reading-device')
        with self._guard(write=payload is not None):
            transport = self._host._transport
            listed = transport.list_files(self._query('reading-v1') + " and trashed = false and '" + self.folder_id + "' in parents",
                                          'id,properties,parents,mimeType')
            files = [row for row in listed if row.get('parents') == [self.folder_id] and row.get('mimeType') == 'application/json'
                     and row.get('properties', {}).get('papeer') == 'reading-v1' and row['properties'].get('scope') == self.namespace]
            own = next((row for row in files if row['properties'].get('device') == device), None)
            if payload is not None:
                raw = payload.encode('utf8')
                if len(raw) > 65536 or not isinstance(_json(raw), list): raise ValueError('reading-size')
                if own:
                    transport.update_reading(_id(own['id']), raw)
                else:
                    transport.create_json({'id': transport.allocate_file_ids(1)[0], 'name': 'reading-' + device + '.json', 'parents': [self.folder_id],
                        'mimeType': 'application/json', 'properties': {'papeer': 'reading-v1', 'scope': self.namespace, 'device': device}}, raw)
            others = [row for row in files if row['properties'].get('device') != device]
            return [transport.bytes(_id(row['id']), 65536).decode('utf8') for row in others[:12]]

    def files(self):
        with self._guard():
            files = self._host._transport.list_files(self._query('edits-v1') + " and trashed = false and '" + self.folder_id + "' in parents",
                'id,version,properties')
            return [{'id': _id(file['id']), 'version': file.get('version'), 'kind': file.get('properties', {}).get('editKind')} for file in files]

    def read_json(self, file_id):
        value, _header = self._read_json_with_header(file_id)
        return value

    def _read_json_with_header(self, file_id):
        with self._guard():
            return self._read_json_in_pull_guard(file_id)

    def _read_json_in_pull_guard(self, file_id):
        # Private finite-pull body: caller owns the full pre/post admission guard.
        before = self._header(file_id, 'edits-v1')
        if before.get('mimeType') != 'application/json' or not str(before.get('size', '')).isdigit() or not 1 <= int(before['size']) <= MAX_JSON_BYTES:
            raise ValueError('drive-envelope-size')
        raw = self._host._transport.bytes(file_id, MAX_JSON_BYTES)
        after = self._header(file_id, 'edits-v1')
        if not _same_file(before, after, raw) or len(raw) != int(before['size']): raise ValueError('immutable-drive-file-changed')
        value = _envelope(_json(raw), self._scope)
        if before['properties'].get('editKind', value['kind']) != value['kind']: raise ValueError('invalid-edit-envelope')
        digest = hashlib.sha256(canonical_json(value).encode('utf8')).hexdigest()
        with self._io_lock:
            if self._seen.setdefault(file_id, digest) != digest: raise ValueError('immutable-drive-file-changed')
        return deepcopy(value), after

    def _stable_header(self, value, file_id):
        """The canonical text of a complete, allowed header of this folder, else None (a row we cannot
        compare is read again every time). Pure eligibility check; incomplete/denied list data uses the GET path."""
        try:
            header = _validated_metadata(value, file_id)
            required = {'id', 'name', 'mimeType', 'version', 'size', 'ownedByMe', 'trashed', 'capabilities', 'properties', 'parents'}
            props = header.get('properties')
            if (not required <= header.keys() or not isinstance(header['name'], str)
                    or not isinstance(props, dict) or props.get('papeer') != 'edits-v1'
                    or props.get('scope') != self.namespace or header['parents'] != [self.folder_id]
                    or header['mimeType'] != 'application/json' or not isinstance(header['size'], str)
                    or not re.fullmatch(r'[0-9]+', header['size']) or not 1 <= int(header['size']) <= MAX_JSON_BYTES):
                return None
            return canonical_json(header)
        except (ValueError, TypeError, KeyError):
            return None

    @staticmethod
    def _same_content(saved, listed):
        """Whether a newer listed header is still of the file this row was saved from: Drive raises `version` and fills in
        the checksum some time after an upload. The checksum must be that of the text we know, and nothing else may differ."""
        before, after = json.loads(saved['header']), json.loads(listed)
        late = ('version', 'sha256Checksum')
        return (after.get('sha256Checksum') == saved['digest'] and before.get('sha256Checksum') in (None, saved['digest'])
                and {key: value for key, value in before.items() if key not in late} == {key: value for key, value in after.items() if key not in late})

    def _stored_value(self, row):
        """The envelope a saved row carries, checked again (it is progress, not permission), else None."""
        body = row['body']
        if body is None: return None
        try:
            raw = body.encode('utf8')
            if hashlib.sha256(raw).hexdigest() != row['digest']: return None
            value = _envelope(_json(raw), self._scope)
        except (ValueError, UnicodeError):
            return None
        return value if value['kind'] == row['kind'] else None

    def read_resource(self, metadata, blob_id):
        assert_resource_metadata(metadata)
        if metadata['byteLength'] > MAX_RESOURCE_BYTES: raise ValueError('drive-resource-budget')
        with self._guard():
            before = self._header(blob_id, 'edits-resource-v1')
            # Not the mimeType: Drive replaces application/octet-stream by the type it detects (a PDF becomes
            # application/pdf). The content is what the size and the hash pin down.
            if before['properties'].get('sha256') != metadata['sha256'] or str(before.get('size')) != str(metadata['byteLength']):
                raise ValueError('resource-scope-or-version')
            raw = self._host._transport.resource_bytes(blob_id, metadata['byteLength'])
            after = self._header(blob_id, 'edits-resource-v1')
            if not _same_file(before, after, raw) or len(raw) != metadata['byteLength'] or hashlib.sha256(raw).hexdigest() != metadata['sha256']:
                raise ValueError('resource-hash')
            return raw

    def _put(self, logical_id, data, name, media_type, properties, provider_file_id=None):
        if not isinstance(logical_id, str) or not re.fullmatch(r'[0-9a-f-]{36,73}', logical_id): raise ValueError('invalid-edit-object-id')
        digest = hashlib.sha256(data).hexdigest()
        cache_key = properties['papeer'] + ':' + logical_id
        old = self._uploads.get(cache_key)
        if old and old['digest'] != digest: raise ValueError('immutable-object-id-reused')
        if provider_file_id is not None:
            actual_id = _id(provider_file_id)
            if old and old['id'] != actual_id: raise ValueError('immutable-object-id-reused')
        else: actual_id = old['id'] if old else self._host._transport.allocate_file_ids(1)[0]
        self._uploads[cache_key] = {'id': actual_id, 'digest': digest}
        props = {**properties, 'scope': self.namespace, 'objectId': logical_id}
        expected = {'id': actual_id, 'name': name, 'parents': [self.folder_id], 'mimeType': media_type, 'properties': props}
        try:
            created = self._host._transport.create_binary(expected, data, media_type)
            if created.get('id') != actual_id: raise ValueError('drive-upload-id')
        except DriveProviderHttpError as error:
            if error.status != 409: raise
        header = self._header(actual_id, props['papeer'])
        # A resource's mimeType is whatever Drive detected (see read_resource); a JSON envelope keeps its own.
        keys = ['name', 'parents', 'properties'] + (['mimeType'] if media_type == 'application/json' else [])
        if any(header.get(key) != expected[key] for key in keys): raise ValueError('drive-immutable-metadata')
        actual = self._host._transport.resource_bytes(actual_id, len(data))
        after = self._header(actual_id, props['papeer'])
        if not _same_file(header, after, data) or actual != data:
            raise ValueError('drive-immutable-changed')
        return actual_id, after

    def upload_json(self, edit_id, value, provider_file_id=None):
        stable = deepcopy(value); _envelope(stable, self._scope)
        expected_id = (stable['record']['batch']['id'] if stable['kind'] == 'edit-record' else stable['manifest']['id'] if stable['kind'] == 'dataset-manifest'
                       else stable['metadata']['id'] if stable['kind'] == 'resource' else stable['batchId'] + '-' + stable['peerId'] if stable['kind'] == 'import-receipt' else edit_id)
        if edit_id != expected_id: raise ValueError('invalid-edit-object-id')
        raw = canonical_json(stable).encode('utf8')
        if len(raw) > MAX_JSON_BYTES: raise ValueError('drive-envelope-size')
        with self._guard(True):
            file_id, header = self._put(edit_id, raw, 'edit-' + edit_id + '.json', 'application/json', {'papeer': 'edits-v1', 'editKind': stable['kind']}, provider_file_id)
        header, kind = self._stable_header(header, file_id), stable['kind']
        if header is not None and kind in ('edit-record', 'resource'):
            # The body of a resource envelope says where its bytes are: every pass builds that index from it.
            row = (file_id, kind, header, hashlib.sha256(raw).hexdigest(), received.APPLIED_YES, raw.decode('utf8') if kind == 'resource' else None)
            with self._io_lock: self._sent[edit_id] = row

    def note_sent(self, edit_id):
        """The repository has noted this upload of its own: the next pass need not read the file back and hand it over.
        On the thread of the pass, after it. What is not noted (a crash in between) is simply read like any other file."""
        with self._io_lock: sent = self._sent.pop(edit_id, None)
        if sent is not None: self._saved().put(*sent)

    def save_resource(self, metadata, data, retained_blob_id=None, retained_descriptor_id=None):
        metadata, data = deepcopy(metadata), bytes(data); assert_resource_metadata(metadata)
        if len(data) > MAX_RESOURCE_BYTES or len(data) != metadata['byteLength'] or hashlib.sha256(data).hexdigest() != metadata['sha256']:
            raise ValueError('resource-hash')
        with self._guard(True):
            # Blob and metadata use distinct immutable IDs, as in the shared Web wire format.
            logical_blob = metadata['id']
            blob_id, _header = self._put(logical_blob, data, 'resource-' + metadata['sha256'], 'application/octet-stream',
                                {'papeer': 'edits-resource-v1', 'sha256': metadata['sha256']}, retained_blob_id)
            self.upload_json(metadata['id'], {'kind': 'resource', 'metadata': metadata, 'blobId': blob_id}, retained_descriptor_id)

    def pull(self, dataset=False, *, send=True, deadline=None):
        """List the folder and hand over what the repository has not accepted yet.

        A dataset read (join, activation) reads every file and keeps nothing. A normal pass of a writable
        storage keeps what it reads in library.sqlite3 file by file, reads only files whose listed header is
        new or changed, and stops when it has read MAX_PULL_FILES / MAX_PULL_BYTES new data or `deadline`
        (time.monotonic) is over: the result then has `more` set and the next pass goes on. With
        send=False (receive only) a file accepted by an earlier receive-only pass is not handed over again.
        Import receipts, which earlier versions sent for every edit they received, are left alone: nothing uses them.
        """
        incremental = bool(self._writable and not dataset)
        result: dict = {'edits': [], 'imports': [], 'resources': [], 'checkpoints': [], 'manifests': []}
        resources, all_resources, delivered = {}, {}, {}
        total = new_bytes = new_files = 0
        more, listed_ids = False, set()
        with self._io_lock:
            self._delivery_generation += 1; generation = self._delivery_generation
            self._delivery = None

        def take(value, file_id, header, deliver):
            """Fold one envelope into the pass; `header` is what a later acknowledgement must still find saved."""
            kind = value['kind']
            if kind == 'edit-record':
                if deliver:
                    result['edits'].append(value['record'])
                    if header is not None: delivered[file_id] = (header, ('edit', value['record']['batch']['id']))
            elif kind == 'import-receipt':
                if deliver:
                    result['imports'].append({key: value[key] for key in ['batchId', 'peerId']})
                    if header is not None: delivered[file_id] = (header, ('import', (value['batchId'], value['peerId'])))
            elif kind == 'resource':
                metadata = value['metadata']; old = all_resources.get(metadata['id'])
                if old is not None and old != metadata: raise ValueError('resource-id-reused')
                all_resources[metadata['id']] = metadata
                if deliver:
                    resources[metadata['id']] = metadata
                    if header is not None: delivered[file_id] = (header, ('resource', metadata['id']))
                entry = self._references.setdefault(metadata['id'], {'metadata': metadata, 'blobIds': []})
                if entry['metadata'] != metadata: raise ValueError('resource-id-reused')
                if value['blobId'] not in entry['blobIds']: entry['blobIds'].append(value['blobId'])
            elif dataset: result['manifests' if kind == 'dataset-manifest' else 'checkpoints'].append(value['manifest' if kind == 'dataset-manifest' else 'checkpoint'])

        def settled(applied):
            return applied == received.APPLIED_YES or (applied == received.APPLIED_RECEIPT_OWED and not send)

        try:
            with self._guard():
                # File.version changes on every server change (Drive v3 File).
                # A fresh complete header is required; no authorization is cached.
                files = self._host._transport.list_files(self._query('edits-v1') + " and trashed = false and '" + self.folder_id + "' in parents", FIELDS)
                counts = {}
                for row in files:
                    file_id = row.get('id') if isinstance(row, dict) else None
                    if isinstance(file_id, str): counts[file_id] = counts.get(file_id, 0) + 1
                known = {}
                if incremental:
                    files = sorted(files, key=self._pull_order)
                    known = self._saved().load()
                    for file_id, saved in known.items(): self._seen.setdefault(file_id, saved['digest'])
                helper = self.helper_scope()

                def read(plan):
                    """On a helper thread, for a plan without a value: the file itself."""
                    if plan[-1] is not None: return None
                    with helper(), self._owner.provider_guard(self._host): return self._read_json_in_pull_guard(plan[0])

                def plans():
                    """(file id, listed header, saved row, listed size, value) of each file with something to hand over, in the
                    listing's order; value is None for a file that has to be read."""
                    nonlocal more, new_files, new_bytes
                    for file in files:
                        if self._kind(file) == 'import-receipt': continue
                        file_id = _id(file['id']); listed_ids.add(file_id)
                        if not incremental: yield file_id, None, None, 0, None; continue
                        listed = self._stable_header(file, file_id) if counts[file_id] == 1 else None
                        saved = known.get(file_id)
                        if listed is not None and saved is not None and saved['header'] != listed and self._same_content(saved, listed):
                            self._saved().put(file_id, saved['kind'], listed, saved['digest'], saved['applied'], saved['body'])
                            saved = {**saved, 'header': listed}
                        if listed is not None and saved is not None and saved['header'] == listed:
                            if settled(saved['applied']) and saved['kind'] != 'resource': continue  # nothing to hand over, nothing to remember
                            value = self._stored_value(saved)
                            if value is not None:
                                yield file_id, listed, saved, 0, value; continue
                            # The saved body is missing or damaged: read the file again.
                        size = int(file['size']) if isinstance(file.get('size'), str) and file['size'].isdigit() else 0
                        if (more or new_files >= MAX_PULL_FILES or new_bytes + size > MAX_PULL_BYTES
                                or (deadline is not None and time.monotonic() >= deadline)):
                            more = True; continue
                        new_bytes += size; new_files += 1
                        yield file_id, listed, saved, size, None

                def handle(plan, was_read):
                    nonlocal total, new_bytes
                    file_id, listed, saved, size, value = plan
                    if value is not None: take(value, file_id, listed, not settled(saved['applied'])); return
                    value, after = was_read; canonical = canonical_json(value); length = len(canonical.encode('utf8'))
                    if not incremental:
                        total += length
                        if total > MAX_PULL_BYTES: raise ValueError('drive-pull-budget')
                        take(value, file_id, None, True); return
                    new_bytes += max(0, length - size)
                    stable = self._stable_header(after, file_id)
                    # A list/GET race may be valid for this pass, but not saved (nor acknowledged).
                    if stable is not None and stable == listed:
                        digest = hashlib.sha256(canonical.encode('utf8')).hexdigest()
                        # The same content under a newer header (Drive bumps `version` after an upload) is still accepted.
                        applied = saved['applied'] if saved is not None and saved['digest'] == digest else received.APPLIED_NO
                        # Manifests and checkpoints are only read by a dataset read: nothing to hand over here.
                        if value['kind'] in ('dataset-manifest', 'repository-checkpoint'): applied = received.APPLIED_YES
                        keep = not (applied == received.APPLIED_YES and value['kind'] != 'resource')
                        self._saved().put(file_id, value['kind'], stable, digest, applied, canonical if keep else None)
                        take(value, file_id, stable, not settled(applied))
                    else: take(value, file_id, None, True)
                    self.progress()

                consume_in_order(plans(), read, handle)
                result['resources'] = list(resources.values())
            # Publish only after the outer admission/credential post-check succeeds.
            if incremental: self._saved().prune(listed_ids)
            with self._io_lock:
                if self._io_cancelled:
                    from papeer.drive.request_group import ProviderRequestCancelled
                    raise ProviderRequestCancelled('provider-io-cancelled')
                if generation != self._delivery_generation: raise ValueError('provider-delivery-stale')
                returned = deepcopy(result)
                if incremental:
                    returned['read'] = new_files; returned['more'] = more
                    self._delivery = (returned, generation, delivered)
            return returned
        except BaseException:
            with self._io_lock: self._delivery = None
            raise

    @staticmethod
    def _kind(file):
        """What a listed file says it is, or None."""
        properties = file.get('properties') if isinstance(file, dict) else None
        kind = properties.get('editKind') if isinstance(properties, dict) else None
        return kind if isinstance(kind, str) else None

    @classmethod
    def _pull_order(cls, file): return _PULL_ORDER.get(cls._kind(file) or '', 4)

    def _saved(self):
        if self._received is None: raise ValueError('provider-read-only')
        return self._received

    def progress(self):
        """A file or a step of the pass is done: the no-progress time limit counts from now."""
        group = self._host._request_group()
        if group is not None: group.progress()

    def acknowledge_pull(self, incoming, edits, imports, resources, *, send=True):
        """The repository accepted `edits`, `imports` and `resources` (logical ids) of this delivery: save that.
        With send=False an accepted edit is only half done: a sending pass still notes it as imported here.
        Returns how many files were marked."""
        # Identity and generation tie a successful Core result to one validated pull.
        with self._guard():
            with self._io_lock:
                delivery = self._delivery
                if self._io_cancelled or not delivery or delivery[0] is not incoming or delivery[1] != self._delivery_generation:
                    raise ValueError('provider-delivery-stale')
            self._owner.assert_current()
        allowed = {'edit': set(edits), 'import': set(imports), 'resource': set(resources)}
        marks = [(file_id, header, received.APPLIED_RECEIPT_OWED if (not send and kind == 'edit') else received.APPLIED_YES)
                 for file_id, (header, (kind, logical)) in delivery[2].items() if logical in allowed[kind]]
        changed = self._saved().mark(marks)
        with self._io_lock:
            if self._io_cancelled or self._delivery is not delivery or delivery[1] != self._delivery_generation:
                raise ValueError('provider-delivery-stale')
            self._delivery = None
        return changed

    def download_resource(self, metadata):
        entry = self._references.get(metadata['id'])
        if not entry or entry['metadata'] != metadata: raise ValueError('resource-descriptor-changed')
        failure = ValueError('resource-unavailable')
        for blob_id in entry['blobIds']:
            try: return {'metadata': deepcopy(metadata), 'bytes': self.read_resource(metadata, blob_id)}
            except ValueError as error: failure = error
        raise failure

    def read_published_dataset(self):
        with self._guard():
            descriptor = self._owner.descriptor(); values = self.pull(True)
            manifests = [value for value in values['manifests'] if value['id'] == descriptor['manifestId']]
            if not manifests or any(value != manifests[0] for value in manifests): raise ValueError('dataset-manifest-unavailable')
            manifest = manifests[0]
            if manifest['checkpointSha256'] != descriptor['checkpointSha256']: raise ValueError('dataset-checkpoint-hash')
            checkpoints = [value for value in values['checkpoints'] if checkpoint_hash(value) == descriptor['checkpointSha256']]
            if not checkpoints: raise ValueError('dataset-checkpoint-unavailable')
            checkpoint = checkpoints[0]; assert_dataset_checkpoint(manifest, checkpoint, self._scope)
            if sum(item['byteLength'] for item in manifest['resources']) > MAX_PULL_BYTES: raise ValueError('drive-pull-budget')
            resources = []
            for metadata in manifest['resources']:
                resources.append(self.download_resource(metadata))
            return {'manifest': deepcopy(manifest), 'checkpoint': deepcopy(checkpoint), 'resources': resources}

    def upload(self, record, provider_file_id=None):
        return self.upload_json(record['batch']['id'], {'kind': 'edit-record', 'record': record}, provider_file_id)

    def upload_dataset_manifest(self, manifest, provider_file_id=None):
        return self.upload_json(manifest['id'], {'kind': 'dataset-manifest', 'manifest': manifest}, provider_file_id)

    def upload_checkpoint(self, checkpoint, object_id, provider_file_id=None):
        return self.upload_json(object_id, {'kind': 'repository-checkpoint', 'checkpoint': checkpoint}, provider_file_id)
