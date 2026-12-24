"""The copy of a Drive library this PC already holds, opened without Google and without a passphrase.

It never transfers anything: edits stay in this PC's database as pending records, and the next online admission of
the same activation sends them. Every operation proves the stored activation again inside its own transaction.
"""
from copy import deepcopy
import json

from papeer.store.model import canonical_json
from papeer.store.provider.activation import assert_provider_schema
from sidecar.host.canonical_host import AuthorityError, _current_grant, _existing, _proof, _schema_state
from . import snapshot
from .owner import OfflineOperationOwner

_CREATED = object()


class DeviceCopyOwner(OfflineOperationOwner):
    """The offline owner without an unlock session: it lives exactly as long as the lease it was issued for."""

    def __init__(self, created, registry, authorization, lease_id, lease, proof):
        if created is not _CREATED: raise AuthorityError('unauthorized')
        self._registry, self._authorization, self._lease_id = registry, authorization, lease_id
        self._session = {'lease': lease}
        self._context = lease['grant']['contextId']
        self._selector = snapshot.selector_from_proof(lease['grant'], proof)
        self._expected_proof = deepcopy(proof)
        self._scope = deepcopy(proof['scope'])

    def _memory(self):
        with self._registry._lock:
            if self._registry._lease(self._authorization, self._lease_id) is not self._session['lease']:
                raise AuthorityError('unauthorized')

    def _check(self, db):
        self._memory()
        if _current_grant(db) != self._session['lease']['grant'] or _schema_state(db) != 'ready':
            raise AuthorityError('lease-expired')
        if snapshot.current_proof(db, self._context, self._selector) != self._expected_proof:
            raise AuthorityError('admission-changed')
        return self._expected_proof


def _stored(db, grant):
    """The current proof of every Drive library activated on this PC; one that cannot be proved is left out."""
    try: assert_provider_schema(db)
    except Exception: return []  # noqa: BLE001 - no Drive library was ever installed here
    proofs = []
    for (payload,) in db.execute('SELECT payload FROM canonical_provider_bindings WHERE owner=? ORDER BY identity',
                                 (grant['namespaceId'],)).fetchall():
        try:
            binding = json.loads(payload)
            if binding['state'] != 'active': continue
            scope = binding['scope']
            actual = _proof(db, scope['accountId'], scope['libraryId'], allow_provider=True)
            if canonical_json(actual['scope']) != canonical_json(scope): continue
            proof = {**actual, 'providerBinding': binding}
            proofs.append(snapshot.current_proof(db, grant['contextId'], snapshot.selector_from_proof(grant, proof)))
        except (AuthorityError, KeyError, TypeError, ValueError):
            continue
    return proofs


def device_copies(registry, authorization, lease_id):
    """A handle for each, to be inspected like any other library of this lease."""
    with registry._lock:
        lease = registry._lease(authorization, lease_id)
        with _existing(lease['path'], False) as db:
            if _current_grant(db) != lease['grant'] or _schema_state(db) != 'ready': raise AuthorityError('lease-expired')
            proofs = _stored(db, lease['grant'])
        rows = []
        for proof in proofs:
            owner = DeviceCopyOwner(_CREATED, registry, authorization, lease_id, lease, proof)
            rows.append({'leaseId': lease_id, 'handleId': registry.offline_handle(authorization, lease_id, owner, owner.scope),
                         'requestId': proof['control']['transition']['id'], 'title': proof['profile']['title'],
                         'authorizationMode': 'provider-offline'})
        return {'libraries': rows}
