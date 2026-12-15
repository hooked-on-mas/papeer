"""What this device has already received from one Drive library's edit folder, kept in library.sqlite3.

The host-only side of `papeer.store.provider.received`: one scope and one folder per object, every
write under the owner's own transaction (lease, binding and credential generation are checked by it).
A row is progress, never permission; the data plane still verifies the live descriptor and folder around
every pass and only trusts a row whose header the fresh listing repeats.
"""
from copy import deepcopy

from papeer.drive.edit_drive import scope_namespace
from papeer.store.model import canonical_json
from papeer.store.provider import received
from sidecar.host.canonical_host import AuthorityError, _provider_proof


class ReceivedState:
    def __init__(self, owner, scope, folder_id):
        self._owner, self._scope, self._folder = owner, deepcopy(scope), folder_id
        self._namespace, self._library = scope_namespace(scope), scope['libraryId']

    def _transaction(self):
        return self._owner.transaction('provider-prepare')

    def _bound(self, db):
        # Cheap proof for one file's row: the binding of this scope is still stored. Whole-proof checks
        # (profile, peer, dataset control) run when a pass starts and when it acknowledges.
        identity = canonical_json([self._scope['accountId'], self._scope['libraryId']])
        if not db.execute('SELECT 1 FROM canonical_provider_bindings WHERE owner=? AND identity=?', (self._owner.namespace, identity)).fetchone():
            raise AuthorityError('provider-binding-missing')

    def load(self):
        """file id -> {kind, header, digest, applied, body}. Drops what is stale: rows of another folder or
        another epoch of this library (the library was published again, or its folder moved)."""
        with self._transaction() as db:
            _provider_proof(db, self._owner, self._scope)
            received.ensure_received_table(db)
            db.execute('DELETE FROM canonical_provider_received WHERE owner=? AND library=? AND NOT (scope=? AND folder_id=?)',
                       (self._owner.namespace, self._library, self._namespace, self._folder))
            return {row[0]: {'kind': row[1], 'header': row[2], 'digest': row[3], 'applied': row[4], 'body': row[5]}
                    for row in db.execute('SELECT file_id,kind,header,digest,applied,body FROM canonical_provider_received WHERE owner=? AND scope=? AND folder_id=?',
                                          (self._owner.namespace, self._namespace, self._folder))}

    def put(self, file_id, kind, header, digest, applied, body):
        """One file is read: keep it now, so a pass that is cut off right after continues from the next file."""
        with self._transaction() as db:
            self._bound(db); received.ensure_received_table(db)
            db.execute('INSERT OR REPLACE INTO canonical_provider_received VALUES(?,?,?,?,?,?,?,?,?,?)',
                       (self._owner.namespace, self._library, self._namespace, self._folder, file_id, kind, header, digest, applied, body))

    def mark(self, entries):
        """entries: (file id, header, applied). Raise `applied` of the rows still holding exactly that header and
        let go of the body nobody needs any more. Returns how many rows changed."""
        changed = 0
        with self._transaction() as db:
            _provider_proof(db, self._owner, self._scope)
            received.ensure_received_table(db)
            for file_id, header, applied in entries:
                done = applied == received.APPLIED_YES
                changed += db.execute("UPDATE canonical_provider_received SET applied=?, body=CASE WHEN ? AND kind<>'resource' THEN NULL ELSE body END "
                                      'WHERE owner=? AND scope=? AND folder_id=? AND file_id=? AND header=?',
                                      (applied, done, self._owner.namespace, self._namespace, self._folder, file_id, header)).rowcount
        return changed

    def prune(self, listed):
        """The folder was listed completely: forget the files that are no longer in it."""
        with self._transaction() as db:
            self._bound(db); received.ensure_received_table(db)
            known = [row[0] for row in db.execute('SELECT file_id FROM canonical_provider_received WHERE owner=? AND scope=? AND folder_id=?',
                                                  (self._owner.namespace, self._namespace, self._folder))]
            for file_id in known:
                if file_id not in listed:
                    db.execute('DELETE FROM canonical_provider_received WHERE owner=? AND scope=? AND folder_id=? AND file_id=?',
                               (self._owner.namespace, self._namespace, self._folder, file_id))
