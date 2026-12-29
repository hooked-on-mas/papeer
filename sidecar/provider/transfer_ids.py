"""Durable physical Drive IDs in the existing host-only provider artifacts store."""
import hashlib
import json
import re
from papeer.store.model import canonical_json
from papeer.store.provider.activation import assert_provider_schema
from sidecar.host.canonical_host import _provider_proof

# Drive gives at most this many ids in one request.
AT_ONCE = 100


class TransferIds:
    def __init__(self, owner, host):
        self._owner, self._host = owner, host

    def _key(self, scope, kind, logical_id):
        value = canonical_json([scope, kind, logical_id]).encode('utf8')
        return 'transfer:' + hashlib.sha256(value).hexdigest()

    def _read(self, db, key, expected):
        row = db.execute('SELECT payload FROM canonical_provider_artifacts WHERE owner=? AND request_id=?', (self._owner.namespace, key)).fetchone()
        if not row: return None
        value = json.loads(row[0])
        if (set(value) != {'version', 'scope', 'kind', 'logicalId', 'digest', 'ids'} or value['version'] != 1
                or any(value[k] != expected[k] for k in ('scope', 'kind', 'logicalId', 'digest'))
                or not isinstance(value['ids'], list) or len(value['ids']) != expected['count']
                or len(set(value['ids'])) != len(value['ids'])
                or any(not isinstance(item, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', item) for item in value['ids'])):
            raise ValueError('provider-transfer-id-conflict')
        return value['ids']

    def ensure(self, kind, logical_id, digest, count):
        return self.ensure_all(kind, [(logical_id, digest)], count)[0]

    def ensure_all(self, kind, entries, count=1):
        """The Drive ids of each (logical id, digest), in that order. The missing ones are asked for in one request
        and all kept before this returns, so that every upload, also a repeated one, goes to its own retained id."""
        if kind not in {'record', 'resource'} or count != (2 if kind == 'resource' else 1) or not 1 <= len(entries) * count <= AT_ONCE:
            raise ValueError('provider-transfer-invalid')
        for logical_id, digest in entries:
            if not re.fullmatch(r'[0-9a-f-]{36}', logical_id) or not re.fullmatch(r'[0-9a-f]{64}', digest): raise ValueError('provider-transfer-invalid')
        scope = self._owner.assert_admitted()
        wanted = {self._key(scope, kind, logical_id): {'scope': scope, 'kind': kind, 'logicalId': logical_id, 'digest': digest, 'count': count}
                  for logical_id, digest in entries}
        if len(wanted) != len(entries): raise ValueError('provider-transfer-invalid')
        with self._owner.transaction('provider-read') as db:
            assert_provider_schema(db); _provider_proof(db, self._owner, scope)
            ids = {key: self._read(db, key, expected) for key, expected in wanted.items()}
        missing = [key for key, prior in ids.items() if prior is None]
        if not missing: return list(ids.values())
        with self._owner.provider_guard(self._host):
            allocated = self._host.allocate_file_ids(len(missing) * count)
        if (not isinstance(allocated, list) or len(allocated) != len(missing) * count or len(set(allocated)) != len(allocated)
                or any(not isinstance(item, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', item) for item in allocated)):
            raise ValueError('provider-allocation-invalid')
        self._owner.assert_admitted()
        with self._owner.transaction('provider-prepare') as db:
            assert_provider_schema(db); _provider_proof(db, self._owner, scope)
            for index, key in enumerate(missing):
                ids[key] = self._read(db, key, wanted[key])
                if ids[key] is not None: continue
                ids[key] = allocated[index * count:(index + 1) * count]
                value = {'version': 1, **{name: wanted[key][name] for name in ('scope', 'kind', 'logicalId', 'digest')}, 'ids': ids[key]}
                db.execute('INSERT INTO canonical_provider_artifacts VALUES(?,?,?)', (self._owner.namespace, key, canonical_json(value)))
        return list(ids.values())
