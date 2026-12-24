import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BootstrapSession } from '../../src/features/bootstrap/BootstrapSession.ts';
import type { ActiveLibraryProof, BootstrapHostDriver, HostLease, LibraryHandle, ProviderGrant, ProviderOwnerFacade, RemoteLibraryHandle, ScopeResources } from '../../src/features/bootstrap/bootstrapPorts.ts';
import { DurableEditRepository } from '../../src/runtime/edits/repository.ts';
import { EditMemoryDatabase } from '../support/editMemoryDatabase.ts';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const requestId = id(1), scope = { accountId: id(2), libraryId: id(3), epoch: 'epoch' };
const opaque = <T,>() => Object.freeze({}) as T;
const until = async (ready: () => boolean) => { for (let turn = 0; !ready(); turn++) { assert.ok(turn < 400, 'condition not reached'); await new Promise(resolve => setTimeout(resolve, 5)); } };

/** A Drive library that is open online, with this device's copy of it at hand. */
async function opened(options: { copies?: boolean } = {}) {
  const repository = new DurableEditRepository(scope, new EditMemoryDatabase());
  await repository.initialize({ kind: 'library', id: scope.libraryId, version: id(8), items: [], folders: [], links: [], deletions: [] });
  const copyHandle = opaque<LibraryHandle>(), onlineHandle = opaque<LibraryHandle>(), remote = opaque<RemoteLibraryHandle>();
  const kinds = new WeakMap<ActiveLibraryProof, 'copy' | 'online'>();
  const state = { copies: options.copies ?? true, admits: true, saved: false, connects: 0, savedTries: 0, sent: 0, remembered: null as string | null, reauthorizeFails: 0, syncError: '', sending: undefined as Promise<void> | undefined, released: 0 };
  let invalidate = () => {}, replicationChanged = () => {};
  const facade = {
    async preload() { return { configured: true }; }, canReconnectSaved: () => state.saved,
    async reconnectSaved() { state.savedTries++; return state.saved ? opaque<ProviderGrant>() : null; },
    async connect() { state.connects++; if (!state.admits) throw new Error('Googleへの接続をキャンセルしました。'); return opaque<ProviderGrant>(); },
    async recoveries() { return []; }, async list() { return [{ handle: remote, title: 'Cloud', status: 'available' as const }]; },
    async openSelected() { return { requestId, lease: opaque<HostLease>(), handle: onlineHandle, title: 'Cloud' }; },
    async openInstalled() { return { requestId, lease: opaque<HostLease>(), handle: onlineHandle, title: 'Cloud' }; },
    async disconnect() {}, async releaseOnClose() { state.released++; },
  } as unknown as ProviderOwnerFacade;
  const resources = { repository, peerId: id(9), readerState: { scope, read: () => undefined, write: () => {} },
    markdownDrafts: { scope, targets: () => [], read: () => undefined, write: () => {}, remove: () => {} }, markdownImages: { scope },
    appendDrafts: { scope, read: () => undefined }, async reauthorize() { if (state.reauthorizeFails > 0) { state.reauthorizeFails--; throw new Error('reauthorize-denied'); } }, async close() {} } as unknown as ScopeResources;
  const driver: BootstrapHostDriver = {
    readHold: async () => 'clear', readLocalContext: async () => ({ status: 'ready', lease: opaque<HostLease>() }), provisionLocalContext: async () => opaque<HostLease>(),
    discover: async () => ({ libraries: [], creations: [], canCreateLibrary: true }), initialization: () => { throw new Error('unused'); },
    async inspect(_lease, handle) { const proof = { scope: { ...scope } } as ActiveLibraryProof; kinds.set(proof, handle === copyHandle ? 'copy' : 'online'); return proof; },
    openScope: async () => resources, revalidate: async () => {}, sameAdmission: () => true,
    storageKind: () => 'google-drive', providerOffline: proof => kinds.get(proof) === 'copy', providerDeviceCopy: proof => kinds.get(proof) === 'copy',
    async deviceCopies() { return state.copies ? [{ requestId, lease: opaque<HostLease>(), handle: copyHandle, title: 'Cloud' }] : []; },
    deviceCopyMemory: { read: () => state.remembered, write: value => { state.remembered = value; } },
    openReplication: async () => ({ scope, getSnapshot: () => ({ running: false, suspended: false, error: state.syncError }),
      subscribe(listener: () => void) { replicationChanged = listener; return () => {}; }, suspend() {}, async suspendAndWait() { await state.sending; }, async flush() {}, async resume() { state.sent++; } }),
    getProvider: () => facade, subscribeInvalidation: listener => { invalidate = listener; return () => {}; }, close: async () => {},
  };
  const session = new BootstrapSession(driver), provider = session.getProviderConnection()!;
  const open = async () => { await session.start(); await provider.prepare(); await provider.connect(); await provider.join(remote); const runtime = session.getActiveRuntime(); assert.ok(runtime); return runtime; };
  return { session, provider, state, open, lose: () => invalidate(), sync: (error: string) => { state.syncError = error; replicationChanged(); } };
}

test('a lost Google session goes on with the same open library, and a login sends from there', async () => {
  const f = await opened(), runtime = await f.open(), sessions = runtime.binding.sessions;
  assert.equal(f.session.isUnsynced(), false); assert.equal(f.state.remembered, requestId);
  const phases: boolean[] = []; const stop = f.session.subscribe(() => { const now = f.session.getSnapshot(); if (now.locked) phases.push(now.continuing); });
  f.lose(); await until(() => f.session.getActiveRuntime() !== null); stop();
  assert.equal(phases[phases.length - 1], true, 'the open pages stay in sight while the copy takes over');
  assert.equal(f.session.getActiveRuntime(), runtime); assert.equal(runtime.binding.sessions, sessions); assert.equal(sessions.getSnapshot().active, true);
  assert.equal(f.session.getRuntimeDeviceCopy(), true); assert.equal(f.session.isUnsynced(), true); assert.equal(f.provider.getSnapshot().connected, false);
  assert.equal(f.session.getOfflineConnection(), null);
  await assert.rejects(runtime.binding.replication.flush());

  // A form that is half filled in neither blocks the login nor is lost by it.
  const release = sessions.registerScopeViewGuard(() => false);
  const sent = f.state.sent; await f.provider.connect();
  assert.equal(f.session.getActiveRuntime(), runtime); assert.equal(f.session.getRuntimeDeviceCopy(), false); assert.equal(f.session.isUnsynced(), false);
  assert.equal(f.state.sent, sent + 1); assert.equal(sessions.getSnapshot().active, true);
  release(); assert.equal((await f.session.close()).status, 'allowed');
});

test('a refused login or a failed handover leaves the library in use on this device', async () => {
  const f = await opened(), runtime = await f.open();
  f.lose(); await until(() => f.session.getActiveRuntime() !== null);
  f.state.admits = false; await f.provider.connect();
  assert.equal(f.session.getActiveRuntime(), runtime); assert.equal(f.session.getSnapshot().locked, false); assert.match(f.provider.getSnapshot().error, /キャンセル/);
  f.state.admits = true; f.state.reauthorizeFails = 1; await f.provider.connect();
  await until(() => f.session.getActiveRuntime() !== null);
  assert.equal(f.session.getActiveRuntime(), runtime); assert.equal(f.session.getRuntimeDeviceCopy(), true); assert.equal(runtime.binding.sessions.getSnapshot().active, true);
  assert.equal(f.state.released, 1, 'the connection that could not open it is given up');
  await f.provider.connect(); assert.equal(f.session.getRuntimeDeviceCopy(), false);
  await f.session.close();
});

test('a login saved on this device is used again without being asked, but not over half-written input', async () => {
  const f = await opened(), runtime = await f.open();
  f.lose(); await until(() => f.session.getActiveRuntime() !== null);
  f.state.saved = true; const release = runtime.binding.sessions.registerScopeViewGuard(() => false), tries = f.state.savedTries;
  f.session.reconnectNow(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(f.state.savedTries, tries);
  release(); f.session.reconnectNow(); await until(() => !f.session.getRuntimeDeviceCopy());
  assert.equal(f.state.savedTries, tries + 1); assert.equal(f.state.connects, 1); assert.equal(f.session.getActiveRuntime(), runtime);
  await f.session.close();
});

test('going back to the list waits for a reconnection nobody asked for', async () => {
  const f = await opened(); await f.open();
  f.lose(); await until(() => f.session.getActiveRuntime() !== null);
  f.state.saved = true; f.session.reconnectNow(); assert.equal(f.provider.getSnapshot().busy, true);
  assert.equal((await f.session.returnToChooser()).status, 'allowed'); assert.equal(f.session.getRetainedRuntime(), null);
  await f.session.close();
});

for (const way of ['returnToChooser', 'close'] as const) test(`a login lost in the middle of ${way} gives the library back instead of leaving it locked`, async () => {
  const f = await opened(), runtime = await f.open(); let sent = () => {};
  f.state.sending = new Promise<void>(resolve => { sent = resolve; });
  const leaving = f.session[way](); await new Promise(resolve => setTimeout(resolve, 20));
  f.lose(); sent(); assert.equal((await leaving).status, 'refused');
  await until(() => f.session.getActiveRuntime() !== null);
  assert.equal(f.session.getActiveRuntime(), runtime); assert.equal(f.session.isUnsynced(), true); assert.equal(runtime.binding.sessions.getSnapshot().active, true);
  assert.equal((await f.session[way]()).status, 'allowed'); await f.session.close();
});

test('a launch without a login opens the last library from this device; going back to the list forgets it', async () => {
  const f = await opened(); f.state.remembered = requestId;
  assert.equal(f.session.hasLastDeviceCopy(), true);
  await f.session.start(); await f.session.loadDeviceCopies();
  const runtime = f.session.getActiveRuntime(); assert.ok(runtime); assert.equal(f.session.getRuntimeTitle(), 'Cloud'); assert.equal(f.session.isUnsynced(), true); assert.equal(f.state.connects, 0);
  await f.provider.prepare(); await f.provider.connect(); assert.equal(f.session.getActiveRuntime(), runtime); assert.equal(f.session.isUnsynced(), false);
  assert.equal((await f.session.returnToChooser()).status, 'allowed'); assert.equal(f.state.remembered, null);
  await f.session.loadDeviceCopies(); assert.equal(f.session.getRetainedRuntime(), null);
  assert.deepEqual(f.session.getSnapshot().deviceCopies, [{ requestId, title: 'Cloud' }]);
  await f.session.openDeviceCopy(requestId); assert.equal(f.session.getRuntimeDeviceCopy(), true); await f.session.close();
});

test('without a copy the library stays stopped, and closing it needs the person to say so', async () => {
  const f = await opened({ copies: false }); await f.open();
  f.lose(); await until(() => !f.session.getSnapshot().continuing);
  assert.equal(f.session.getActiveRuntime(), null); assert.equal(f.session.getSnapshot().phase, 'recovery-required'); assert.equal(f.session.isUnsynced(), true);
  assert.equal((await f.session.close()).status, 'refused');
  assert.equal((await f.session.close({ abandonLocked: true })).status, 'allowed');
});

test('a single failed pass counts as unsynced for closing, and a lasting one is shown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const f = await opened(); await f.open();
  f.sync('network'); assert.equal(f.session.isUnsynced(), true); assert.equal(f.session.isSyncStalled(), false); assert.equal(f.session.shouldConfirmUnsyncedExit(), true);
  t.mock.timers.tick(30_000); assert.equal(f.session.isSyncStalled(), true);
  f.sync(''); assert.equal(f.session.isUnsynced(), false); assert.equal(f.session.isSyncStalled(), false);
  f.sync('network'); f.session.allowExit(); assert.equal(f.session.shouldConfirmUnsyncedExit(), false);
  await f.session.close();
});
