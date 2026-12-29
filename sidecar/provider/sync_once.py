"""One finite host-private replication pass using the existing SQLite repository."""
from contextlib import nullcontext
from papeer.drive.read_ahead import consume_in_order
from papeer.store.edits.datasets import snapshot_resources
from papeer.store.edits.records import assert_edit_record
from papeer.store.edits.resources import publication_item
from papeer.store.model import canonical_json
import hashlib
import time

# How many uploads get their Drive ids in one request (Drive allows 100).
IDS_AT_ONCE = 100


def _resource_ids(record):
    assert_edit_record(record)
    batch = record['batch']; ids = set()
    if batch['kind'] == 'resolution': ids.update(snapshot_resources(batch['snapshot']))
    elif batch['kind'] == 'markdown': ids.update(image['resourceId'] for image in batch['imageResources'])
    elif batch['kind'] == 'document':
        for change in batch['changes']:
            pages = change['translation']['pages'] if change['type'] == 'translation' and change['translation'] else ([change['page']] if change['type'] in {'insert', 'replace'} else [])
            ids.update(page['background']['resourceId'] for page in pages if page['background']['kind'] == 'pdf')
    elif batch['kind'] == 'library':
        ids.update(change['item']['resourceId'] for change in batch['changes'] if change['type'] == 'put-item' and 'resourceId' in change['item'])
    if 'publication' in record:
        publication = record['publication']; item = publication_item(publication)
        if 'resourceId' in item: ids.add(item['resourceId'])
        if 'content' in publication: ids.update(snapshot_resources(publication['content']))
    return sorted(ids)


def sync_once(owner, repository, storage, peer_id, cancelled, transfer_ids, *, send=True, deadline=None):
    """I/O and SQLite stay host-owned; uncertain upload is never acknowledged.

    send=False receives only: nothing is uploaded, and the accepted files are marked so that a later sending
    pass still notes them as imported here. That note stays on this device: no device asks which of the others
    have an edit, and one more file on Drive for each would be read by all of them. `deadline` (time.monotonic) stops
    the pass at the next file once it is over: what is left is left for the next pass. Returns what it did:
    read (files read from Drive for the first time), more (it stopped before the end of the folder or of the
    pending uploads), applied (files marked accepted), uploaded (files written to Drive), pending (records
    still waiting to be sent).
    """
    stats = {'read': 0, 'more': False, 'applied': 0, 'uploaded': 0, 'pending': 0}
    def check():
        if cancelled(): raise ValueError('provider-sync-suspended')
        owner.assert_current()
    def late():
        return deadline is not None and time.monotonic() >= deadline
    def tick():
        progress = getattr(storage, 'progress', None)
        if progress is not None: progress()  # the pass is alive: the no-progress limit counts from here
    def note_sent(logical_id):
        note = getattr(storage, 'note_sent', None)
        if note is not None: note(logical_id)
    def send_together(envelopes, sent):
        """Upload (logical id, envelope) pairs side by side; `sent(logical id)` follows here, one by one, once Drive has
        been read back. An upload whose outcome is unknown is not noted, and goes to the same Drive id again next time."""
        helper = storage.helper_scope() if hasattr(storage, 'helper_scope') else nullcontext
        def uploads():
            for start in range(0, len(envelopes), IDS_AT_ONCE):
                if late(): stats['more'] = True; return
                part = envelopes[start:start + IDS_AT_ONCE]
                ids = transfer_ids.ensure_all('record', [(logical_id, hashlib.sha256(canonical_json(envelope).encode('utf8')).hexdigest())
                                                     for logical_id, envelope in part])
                for (logical_id, envelope), physical_id in zip(part, ids, strict=True):
                    check()
                    if late(): stats['more'] = True; return
                    yield logical_id, envelope, physical_id[0]
        def upload(job):
            with helper(): storage.upload_json(job[0], job[1], provider_file_id=job[2])
        def confirmed(job, _result):
            owner.verify_fresh(); check(); sent(job[0]); note_sent(job[0])
            stats['uploaded'] += 1; tick()
        consume_in_order(uploads(), upload, confirmed)
    check(); owner.assert_admitted()
    options = {}
    if not send: options['send'] = False
    if deadline is not None: options['deadline'] = deadline
    incoming = storage.pull(**options); owner.verify_fresh(); check()
    stats['read'] = incoming.get('read', 0); stats['more'] = bool(incoming.get('more', False))
    accepted_resources = []
    for metadata in incoming['resources']:
        existing = repository.resource_metadata(metadata['id'])
        if existing is not None:
            if existing != metadata: raise ValueError('resource-id-reused')
            accepted_resources.append(metadata['id']); continue
        if late():
            # Records may name resources that are not here yet: receive none of them this time.
            stats['more'] = True
            stats['applied'] = storage.acknowledge_pull(incoming, [], [], accepted_resources, **({} if send else {'send': False})) or 0
            stats['pending'] = len(repository.pending_records())
            return stats
        stored = storage.download_resource(metadata); owner.verify_fresh(); check()
        if stored['metadata'] != metadata: raise ValueError('resource-descriptor-changed')
        repository.store_resource(metadata['id'], metadata['sha256'], metadata['mediaType'], stored['bytes'], metadata)
        accepted_resources.append(metadata['id']); tick()
    check(); repository.receive_records(incoming['edits']); tick()
    accepted_edits, accepted_imports = [], []
    for batch_id in dict.fromkeys(record['batch']['id'] for record in incoming['edits']):
        check(); receipt = repository.receipt(batch_id)
        if not receipt or receipt.get('durable') is not True: continue
        if send and peer_id not in receipt['importedBy']: repository.acknowledge(batch_id, peer_id)
        accepted_edits.append(batch_id)
    for receipt in incoming['imports']:
        check()
        local = repository.receipt(receipt['batchId'])
        if local and receipt['peerId'] not in local['importedBy']:
            repository.acknowledge(receipt['batchId'], receipt['peerId'])
        if local: accepted_imports.append((receipt['batchId'], receipt['peerId']))
    check(); stats['applied'] = storage.acknowledge_pull(incoming, accepted_edits, accepted_imports, accepted_resources,
                                                         **({} if send else {'send': False})) or 0
    if not send:
        stats['pending'] = len(repository.pending_records())
        owner.verify_fresh(); check()
        return stats
    records = [(record, _resource_ids(record)) for record in repository.pending_records()]
    # New items first, then what else names files: one after another, each behind the files it names. All the rest,
    # such as every stroke of the pen, stands for itself. (Whoever receives an edit before its parent keeps it waiting.)
    named = sorted((entry for entry in records if entry[1] or 'publication' in entry[0]), key=lambda entry: 'publication' not in entry[0])
    uploaded, sent = set(), 0
    def record_sent(batch_id):
        nonlocal sent
        repository.acknowledge(batch_id); repository.acknowledge(batch_id, peer_id); sent += 1
    for record, resource_ids in named:
        check()
        if late(): stats['more'] = True; break
        for resource_id in resource_ids:
            if resource_id in uploaded: continue
            resource = repository.read_resource(resource_id)
            if resource is None: raise ValueError('missing-resource')
            digest = hashlib.sha256(canonical_json(resource['metadata']).encode('utf8')).hexdigest()
            blob_id, descriptor_id = transfer_ids.ensure('resource', resource_id, digest, 2)
            storage.save_resource(resource['metadata'], resource['bytes'], retained_blob_id=blob_id, retained_descriptor_id=descriptor_id)
            owner.verify_fresh(); check(); note_sent(resource_id); uploaded.add(resource_id); stats['uploaded'] += 1; tick()
        envelope = {'kind': 'edit-record', 'record': record}
        digest = hashlib.sha256(canonical_json(envelope).encode('utf8')).hexdigest()
        physical_id = transfer_ids.ensure('record', record['batch']['id'], digest, 1)[0]
        storage.upload_json(record['batch']['id'], envelope, provider_file_id=physical_id)
        owner.verify_fresh(); check(); record_sent(record['batch']['id']); note_sent(record['batch']['id'])
        stats['uploaded'] += 1; tick()
    send_together([(record['batch']['id'], {'kind': 'edit-record', 'record': record}) for record, resource_ids in records
                   if not resource_ids and 'publication' not in record], record_sent)
    stats['pending'] = len(records) - sent
    owner.verify_fresh(); check()
    return stats
