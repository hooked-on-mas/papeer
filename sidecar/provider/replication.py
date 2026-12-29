"""One admitted provider scope's private finite sync lifecycle."""
from copy import deepcopy
import threading
import time
from papeer.store.repository import SqliteEditRepository
from sidecar.host.canonical_host import AuthorityError
from sidecar.provider.sync_authority import SyncAuthority
from sidecar.provider.sync_once import sync_once
from sidecar.provider.transfer_ids import TransferIds
from papeer.drive.request_group import ProviderRequestCancelled


class ProviderReplicationOwner:
    def __init__(self, registry, authorization, lease, admission_id, host):
        with registry._lock:
            registry._lease(authorization, lease)
            admission = registry._admissions.get(admission_id)
            if not admission or admission['lease_id'] != lease or admission.get('provider_owner') is None:
                raise AuthorityError('provider-admission-invalid')
            owner, proof = admission['provider_owner'], deepcopy(admission['proof'])
        scope = owner.assert_admitted()
        if scope != proof['scope']: raise AuthorityError('provider-admission-invalid')
        self._owner, self._scope, self._peer = owner, scope, proof['peer']['peerId']
        self._lease_id, self._admission_id = lease, admission_id
        self._repository = SqliteEditRepository(SyncAuthority(registry, authorization, lease, admission_id, owner, scope), scope)
        self._storage = host.edit_storage(owner)
        self._transfer_ids = TransferIds(owner, host)
        self._lock = threading.RLock(); self._flight = threading.Lock(); self._stopped = threading.Event()
        self._idle = threading.Event(); self._idle.set()
        self._suspend_generation = 0
        self._state = {'running': False, 'suspended': False, 'error': ''}

    @property
    def scope(self): return deepcopy(self._scope)

    def snapshot(self):
        with self._lock: return dict(self._state)

    def borrow(self):
        """(lease id, admission id) for a local write beside this replication's passes; None while suspended.

        The Drive permission is verified now (verify_fresh); the stored binding and that the window still holds
        the admission are checked too (AuthorityError when it released it). The caller never releases them.
        """
        if self._stopped.is_set(): return None
        self._owner.verify_fresh()
        self._repository.authority.assert_current()
        return self._lease_id, self._admission_id

    def suspend(self):
        with self._lock:
            self._suspend_generation += 1
            self._stopped.set(); self._storage.cancel()
            self._state['suspended'] = True

    def suspend_and_wait(self):
        self.suspend()
        if not self.wait_drained(5): raise AuthorityError('provider-drain-incomplete')

    def wait_drained(self, timeout):
        return self._idle.wait(timeout)

    def resume(self):
        # Drain the old pass before replacing its request group; never revive
        # a cancelled in-flight request with a new generation.
        with self._lock: generation = self._suspend_generation
        if not self.wait_drained(5): raise AuthorityError('provider-drain-incomplete')
        with self._flight:
            with self._lock:
                if generation != self._suspend_generation: return
                self._storage.renew()
                self._stopped.clear(); self._state['suspended'] = False
        self.flush()

    def exchange_reading(self, device, payload):
        with self._flight:
            with self._lock:
                if self._stopped.is_set(): raise AuthorityError('provider-suspended')
                self._idle.clear()
            try:
                with self._storage.pass_scope(), self._owner.steady():
                    self._owner.verify_fresh()
                    self._repository.authority.assert_current()
                    return self._storage.exchange_reading(device, payload)
            finally:
                self._idle.set()

    def flush(self, *, send=True, deadline=None):
        """One pass: receive, then send. send=False only receives (no upload). `deadline`
        (time.monotonic) ends the pass at the next file once it is over. Returns what the pass did (see
        sync_once), or None when it did not run or was stopped."""
        with self._lock: generation = self._suspend_generation
        with self._flight:
            with self._lock:
                if generation != self._suspend_generation or self._stopped.is_set(): return None
                self._idle.clear(); self._state.update(running=True, error='')
            try:
                with self._storage.pass_scope(), self._owner.steady():
                    if send and deadline is None:
                        result = sync_once(self._owner, self._repository, self._storage, self._peer, self._stopped.is_set, self._transfer_ids)
                    else:
                        result = sync_once(self._owner, self._repository, self._storage, self._peer, self._stopped.is_set, self._transfer_ids,
                                           send=send, deadline=deadline)
                return result if isinstance(result, dict) else {}
            except ProviderRequestCancelled:
                if not self._stopped.is_set():
                    with self._lock: self._state['error'] = 'provider-sync-failed'
                    raise
            except Exception:
                with self._lock: self._state['error'] = 'provider-sync-failed'
                raise
            finally:
                try: self._storage.finish()
                finally:
                    with self._lock: self._state['running'] = False; self._idle.set()

    def sync(self, *, send=True, timeout=600.0, should_stop=None, on_pass=None):
        """Passes again and again while one made progress (it read a file for the first time, marked one
        accepted or uploaded one), until a pass makes none or `timeout` seconds are over. A big library is
        received and sent in as many passes as it takes; what a stopped sync saved is not read again.

        `should_stop()` is asked before each pass (a job's cancel); `on_pass(totals)` is called after each one.
        Returns {'passes', 'read', 'applied', 'uploaded', 'pending', 'more', 'complete', 'timedOut', 'stopped'};
        complete means the last pass found nothing left to receive and nothing left to send (send=False: to receive).
        Errors of a pass are raised; a suspended replication ends the sync with `stopped`."""
        deadline = time.monotonic() + timeout
        total = {'passes': 0, 'read': 0, 'applied': 0, 'uploaded': 0, 'pending': 0, 'more': False, 'complete': False, 'timedOut': False, 'stopped': False}
        while True:
            if should_stop is not None and should_stop(): total['stopped'] = True; return total
            result = self.flush(send=send, deadline=deadline)
            if result is None: total['stopped'] = True; return total
            total['passes'] += 1
            for key in ('read', 'applied', 'uploaded'): total[key] += result.get(key, 0)
            total['pending'], total['more'] = result.get('pending', 0), bool(result.get('more'))
            if on_pass is not None: on_pass(dict(total))
            if not (result.get('read') or result.get('applied') or result.get('uploaded')):
                total['timedOut'] = total['more'] and time.monotonic() >= deadline
                total['complete'] = not total['more'] and (not send or total['pending'] == 0)
                return total
            if time.monotonic() >= deadline:
                total['timedOut'] = True; return total
