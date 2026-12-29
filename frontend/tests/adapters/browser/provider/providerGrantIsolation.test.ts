import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settleProviderTimers } from 'node:timers/promises';
import { ProviderGrantIssuer } from '../../../../src/adapters/browser/ownership/providerGrantIssuer.ts';
import type { HostLease } from '../../../../src/features/bootstrap/bootstrapPorts.ts';
import type { ActiveLibraryProof } from '../../../../src/features/bootstrap/bootstrapPorts.ts';
import type { HostOperation, LocalHostAuthority } from '../../../../src/adapters/browser/localHostAuthority.ts';
import { scopeArrivals } from '../../../../src/adapters/browser/scopeArrivals.ts';
import { createProviderReplication, VERIFY_INTERVAL } from '../../../../src/adapters/browser/provider/providerReplication.ts';

test('file denial permanently revokes its selected handle while another selected Library retains the same live principal grant', async () => {
  const lease = Object.freeze({}) as HostLease, namespace = crypto.randomUUID();
  const authority = {
    captureNamespaceOwner(value: HostLease, signal: AbortSignal) {
      if (value !== lease || signal.aborted) throw new Error('owner-invalid'); return { signal } as HostOperation;
    },
    captureRecord() { return { grant: { namespaceId: namespace } } as ReturnType<LocalHostAuthority['captureRecord']>; },
  };
  const scope = { accountId: crypto.randomUUID(), libraryId: crypto.randomUUID(), epoch: crypto.randomUUID() };
  let denied = false, generation = 1;
  const principal = { digest: 'a'.repeat(64), generation };
  const issuer = new ProviderGrantIssuer(authority, {
    current: async () => ({ ...principal, generation }),
    assertCurrent: expected => { if (expected.generation !== generation) throw new Error('provider-auth-changed'); },
    descriptor: async (_principal, selection) => {
      if (denied && selection === 'denied') throw new Error('drive-owner-write-required');
      return { id: selection, version: '1', sha256: 'b'.repeat(64), scope, owner: true, writable: true };
    },
  });
  const signal = new AbortController().signal, grant = await issuer.connect(lease, signal);
  const good = await issuer.select(grant, 'good', signal), bad = await issuer.select(grant, 'denied', signal);
  assert.equal(issuer.currentOwner(grant, signal).ownerNamespace, namespace);
  denied = true; await assert.rejects(issuer.resolve(grant, bad, scope, signal));
  issuer.assertCurrentGrant(grant); issuer.assertCurrentSelection(grant, good);
  assert.equal((await issuer.resolve(grant, good, scope, signal)).id, 'good');
  denied = false; await assert.rejects(issuer.resolve(grant, bad, scope, signal));
  assert.throws(() => issuer.assertCurrentSelection(grant, bad));
  generation++; assert.throws(() => issuer.assertCurrentSelection(grant, good));
  generation--; assert.throws(() => issuer.assertCurrentGrant(grant));
});

test('owned cancellation of an awaited identity refresh keeps the same live selected grant usable', async () => {
  const lease = {} as HostLease, scope = {accountId:crypto.randomUUID(),libraryId:crypto.randomUUID(),epoch:crypto.randomUUID()};
  let slow = false, entered!: () => void;
  const reached = new Promise<void>(resolve=>{entered=resolve;});
  const authority = {
    captureNamespaceOwner(_lease: HostLease, signal: AbortSignal) { if(signal.aborted)throw new DOMException('Cancelled','AbortError');return {signal} as HostOperation; },
    captureRecord() { return {} as ReturnType<LocalHostAuthority['captureRecord']>; },
  };
  const issuer = new ProviderGrantIssuer(authority, {
    current: async signal => { if(slow)await new Promise<never>((_resolve,reject)=>{signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError')),{once:true});entered();});return {digest:'a'.repeat(64),generation:1}; },
    assertCurrent: () => {}, descriptor: async () => ({id:'descriptor',version:'1',sha256:'b'.repeat(64),scope,owner:true,writable:true}),
  });
  const signal = new AbortController().signal, grant = await issuer.connect(lease,signal), selected = await issuer.select(grant,'descriptor',signal);
  slow = true; const cancellation = new AbortController(), refreshing = issuer.resolve(grant,selected,scope,cancellation.signal);
  await reached; cancellation.abort(); await assert.rejects(refreshing); slow = false;
  issuer.assertCurrentSelection(grant,selected);
  assert.equal((await issuer.resolve(grant,selected,scope,signal)).id,'descriptor');
});

test('a newer stop supersedes an older resume waiting for an existing sync flight', {timeout: 5000}, async () => {
  let group = new AbortController(), acquisitions = 0, renewals = 0, reached!: () => void;
  const entered = new Promise<void>(resolve=>{reached=resolve;});
  const scope = {accountId:crypto.randomUUID(),libraryId:crypto.randomUUID(),epoch:crypto.randomUUID()};
  const authority = {
    admittedPeerId: () => crypto.randomUUID(),
    beginProviderSync: async (_proof: ActiveLibraryProof, signal: AbortSignal) => {
      acquisitions++; if(acquisitions>1)throw new Error('old-resume-restarted-after-stop');
      return new Promise<{assertCurrent():void;release():void}>((_resolve,reject)=>{
        signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError')),{once:true});reached();
      });
    },
  } as unknown as LocalHostAuthority;
  const unexpected = async (): Promise<never> => { throw new Error('network-or-import-after-stop'); };
  const replication = createProviderReplication(authority,{} as HostLease,{scope} as ActiveLibraryProof,
    {pull:unexpected,upload:unexpected,uploadResource:unexpected,downloadResource:unexpected},
    {signal:()=>group.signal,cancel:()=>group.abort(),renew:()=>{renewals++;if(group.signal.aborted)group=new AbortController();}});
  const original = replication.resume(); await entered;
  const olderResume = replication.resume(), stopped = replication.suspendAndWait();
  const results = await Promise.allSettled([original,olderResume,stopped]);
  assert.equal(results[0].status,'rejected'); assert.equal(results[1].status,'fulfilled'); assert.equal(results[2].status,'fulfilled');
  assert.equal(acquisitions,1); assert.equal(renewals,1); assert.equal(group.signal.aborted,true);
  assert.equal(replication.getSnapshot().suspended,true);
});


function providerTimerGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// A scheduling seam, not a successful authority fixture: every acquired pass is
// denied at the actual private repository capture before IndexedDB or transfer.
function providerTimerFixture(beforeAcquire: (call: number, signal: AbortSignal) => Promise<void> = async () => {}) {
  let group = new AbortController(), acquisitions = 0, captures = 0, renewals = 0, releases = 0;
  const denied = new Error('synthetic-provider-capture-denied');
  const scope = { accountId: crypto.randomUUID(), libraryId: crypto.randomUUID(), epoch: crypto.randomUUID() };
  const authority = {
    admittedPeerId: () => crypto.randomUUID(),
    beginProviderSync: async (_proof: ActiveLibraryProof, signal: AbortSignal) => {
      acquisitions++; await beforeAcquire(acquisitions, signal);
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      return { assertCurrent() {}, release() { releases++; } };
    },
    captureProviderReplication: () => { captures++; throw denied; },
    refreshProvider: async () => { assert.fail('no successful repository capture or provider transfer'); },
  } as unknown as LocalHostAuthority;
  const unexpected = async (): Promise<never> => { assert.fail('no transfer after denied repository capture'); };
  const replication = createProviderReplication(authority, {} as HostLease, { scope } as ActiveLibraryProof,
    { pull: unexpected, upload: unexpected, uploadResource: unexpected, downloadResource: unexpected },
    { signal: () => group.signal, cancel: () => group.abort(), renew: () => { renewals++; if (group.signal.aborted) group = new AbortController(); } });
  return { replication, denied, counts: () => ({ acquisitions, captures, renewals, releases }) };
}

test('provider automatic polling waits five seconds from long pass completion and retries errors', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const held = providerTimerGate(), fixture = providerTimerFixture(async call => { if (call === 1) await held.promise; });
  const first = fixture.replication.resume(), rejected = assert.rejects(first, error => error === fixture.denied);
  t.after(async () => { fixture.replication.suspend(); held.resolve(); await rejected; await fixture.replication.suspendAndWait(); });
  await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 1);
  const joined = fixture.replication.flush(); assert.equal(joined, fixture.replication.flush());
  const joinedRejection = assert.rejects(joined, error => error === fixture.denied);
  t.mock.timers.tick(12000); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 1);
  held.resolve(); await Promise.all([rejected, joinedRejection]); await settleProviderTimers();
  assert.deepEqual(fixture.counts(), { acquisitions: 1, captures: 1, renewals: 1, releases: 1 });
  assert.equal(fixture.replication.getSnapshot().suspended, false);
  assert.equal(fixture.replication.getSnapshot().error, String(fixture.denied));
  t.mock.timers.tick(3000); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 1, 'no phase-anchored tick at 15 seconds');
  t.mock.timers.tick(1999); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 1);
  t.mock.timers.tick(1); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 2);
  t.mock.timers.tick(4999); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 2);
  t.mock.timers.tick(1); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 3, 'an automatic error retries after its completion delay');
});

test('an immediate joined manual provider pass replaces the pending automatic deadline', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const fixture = providerTimerFixture(); t.after(() => fixture.replication.suspendAndWait());
  await assert.rejects(fixture.replication.resume(), error => error === fixture.denied);
  t.mock.timers.tick(2000); await settleProviderTimers();
  const manual = fixture.replication.flush(); assert.equal(manual, fixture.replication.flush());
  await assert.rejects(manual, error => error === fixture.denied);
  assert.equal(fixture.counts().acquisitions, 2, 'manual flush starts immediately');
  t.mock.timers.tick(3000); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 2, 'old 5-second timer is cancelled');
  t.mock.timers.tick(1999); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 2);
  t.mock.timers.tick(1); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 3, 'manual completion establishes the new deadline');
});

test('provider initial admission failure stays suspended and stopped late completion cannot rearm an older resume', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const initialDenied = new Error('synthetic-provider-admission-denied'), held = providerTimerGate();
  const fixture = providerTimerFixture(async call => { if (call === 1) throw initialDenied; if (call === 2) await held.promise; });
  const observed: Promise<unknown>[] = [];
  t.after(async () => { fixture.replication.suspend(); held.resolve(); await Promise.allSettled(observed); await fixture.replication.suspendAndWait(); });
  await assert.rejects(fixture.replication.resume(), error => error === initialDenied);
  assert.equal(fixture.replication.getSnapshot().suspended, true);
  t.mock.timers.tick(20000); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 1, 'no automatic admission while suspended');
  const first = fixture.replication.resume(), firstRejected = assert.rejects(first, { name: 'AbortError' }); observed.push(firstRejected);
  await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 2);
  const olderResume = fixture.replication.resume(); observed.push(olderResume);
  fixture.replication.suspend(); held.resolve(); await Promise.all([firstRejected, olderResume]);
  assert.equal(fixture.counts().renewals, 2, 'waiting resume does not renew after newer stop');
  assert.equal(fixture.replication.getSnapshot().suspended, true);
  t.mock.timers.tick(20000); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 2, 'late completion cannot resurrect polling');
  await assert.rejects(fixture.replication.resume(), error => error === fixture.denied);
  assert.equal(fixture.counts().renewals, 3); assert.equal(fixture.counts().acquisitions, 3);
  t.mock.timers.tick(5000); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 4, 'fresh explicit resume owns automatic polling');
  fixture.replication.suspend(); t.mock.timers.tick(20000); await settleProviderTimers(); assert.equal(fixture.counts().acquisitions, 4);
});

// Repository steps answer nothing: no control record first, then nothing pending. What is under test is the question to
// Google around every file, which come beside the pass.
function providerVerifyFixture(files: number, onDownload: (index: number) => void = () => {}) {
  let steps = 0, refreshes = 0, downloads = 0, denied = false;
  const check = () => { if (denied) throw new Error('provider-operation-invalid'); };
  const scope = { accountId: crypto.randomUUID(), libraryId: crypto.randomUUID(), epoch: crypto.randomUUID() }; let group = new AbortController();
  const authority = {
    admittedPeerId: () => crypto.randomUUID(), beginProviderSync: async () => ({ assertCurrent: check, release() {} }),
    captureProviderReplication: () => { check(); return {}; }, withOperationDatabase: async () => steps++ ? [] : undefined, refreshProvider: async () => { refreshes++; },
  } as unknown as LocalHostAuthority;
  const unexpected = async (): Promise<never> => { assert.fail('nothing to send'); };
  const metadata = Array.from({ length: files }, (_, index) => ({ id: crypto.randomUUID(), sha256: String(index).padStart(64, '0'), mediaType: 'image/png', byteLength: 1 }));
  const replication = createProviderReplication(authority, {} as HostLease, { scope } as ActiveLibraryProof, {
    pull: async () => ({ edits: [], imports: [], resources: metadata }), upload: unexpected, uploadResource: unexpected,
    downloadResource: async item => { onDownload(downloads++); return { metadata: item, bytes: new Uint8Array([1]) }; },
  }, { signal: () => group.signal, cancel: () => group.abort(), renew: () => { if (group.signal.aborted) group = new AbortController(); } }, undefined, async () => metadata);
  const arrivals = scopeArrivals(authority, scope);
  /** The pass and then the files, however long after it they take. */
  const receive = async () => { await replication.resume(); while (arrivals.busy) await settleProviderTimers(); };
  return { replication, arrivals, receive, deny: () => { denied = true; }, counts: () => ({ refreshes, downloads }) };
}

test('Google is asked about the library file every ten seconds, not around every file', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const quick = providerVerifyFixture(12);
  await quick.receive(); await quick.replication.suspendAndWait();
  assert.deepEqual(quick.counts(), { refreshes: 1, downloads: 12 }, 'asked once after the pull, and that answer stands for the next ten seconds');
  assert.equal(quick.arrivals.getSnapshot().missing.size, 0); assert.equal(quick.arrivals.getSnapshot().online, false);

  const slow = providerVerifyFixture(12, index => { if (index === 4 || index === 8) t.mock.timers.setTime(Date.now() + VERIFY_INTERVAL); });
  await slow.receive(); await slow.replication.suspendAndWait();
  const { refreshes, downloads } = slow.counts();
  assert.equal(downloads, 12); assert.ok(refreshes >= 3 && refreshes <= 7, `asked again after each ten seconds, not per file: ${refreshes}`);

  const back = providerVerifyFixture(3, index => { if (index === 1) t.mock.timers.setTime(Date.now() - 60_000); });
  await back.receive(); await back.replication.suspendAndWait();
  assert.ok(back.counts().refreshes >= 2, 'a clock set back does not stretch an old answer');
});

test('edits sent side by side share one question to Google when its answer has grown old', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const scope = { accountId: crypto.randomUUID(), libraryId: crypto.randomUUID(), epoch: crypto.randomUUID() }, group = new AbortController();
  const records = Array.from({ length: 6 }, (_, position) => ({ batch: { kind: 'library', id: crypto.randomUUID(), libraryId: scope.libraryId, targetId: scope.libraryId,
    parents: [crypto.randomUUID()], changes: [{ type: 'put-folder', folder: { id: crypto.randomUUID(), title: 'f', parentId: null, position } }] } }));
  let steps = 0, refreshes = 0; const sent: string[] = [];
  const authority = { admittedPeerId: () => crypto.randomUUID(), beginProviderSync: async () => ({ assertCurrent() {}, release() {} }), captureProviderReplication: () => ({}),
    withOperationDatabase: async () => steps++ ? records : undefined, refreshProvider: async () => { refreshes++; await settleProviderTimers(); } } as unknown as LocalHostAuthority;
  const unexpected = async (): Promise<never> => { assert.fail('only edits to send'); };
  const replication = createProviderReplication(authority, {} as HostLease, { scope } as ActiveLibraryProof, {
    pull: async () => ({ edits: [], imports: [] }), uploadResource: unexpected, downloadResource: unexpected,
    upload: async record => { if (!sent.length) t.mock.timers.setTime(Date.now() + VERIFY_INTERVAL); sent.push(record.batch.id); await settleProviderTimers(); },
  }, { signal: () => group.signal, cancel: () => group.abort(), renew() {} }, undefined, async () => []);
  await replication.resume(); await replication.suspendAndWait();
  assert.deepEqual(sent, records.map(record => record.batch.id)); assert.equal(refreshes, 2, 'once after the pull, once for all six');
});

test('a login lost while files arrive stops them without asking Google, and stores none after it', { timeout: 5000 }, async () => {
  const fixture = providerVerifyFixture(12, index => { if (index === 2) fixture.deny(); });
  await assert.rejects(fixture.receive(), /provider-operation-invalid/); await fixture.replication.suspendAndWait();
  assert.equal(fixture.counts().refreshes, 1); assert.ok(fixture.counts().downloads <= 5);
  assert.ok(fixture.arrivals.getSnapshot().missing.size >= 10);
});

test('a resume waiting for its access check is told apart from a stopped sync, however that check ends', { timeout: 5000 }, async () => {
  const held = providerTimerGate(), fixture = providerTimerFixture(async (_call, signal) => {
    await Promise.race([held.promise, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))]); });
  const { suspended, starting } = fixture.replication.getSnapshot(); assert.deepEqual([suspended, !!starting], [true, false]);
  const failed = assert.rejects(fixture.replication.resume()); await settleProviderTimers();
  assert.equal(fixture.replication.getSnapshot().starting, true); assert.equal(fixture.replication.getSnapshot().suspended, true);
  fixture.replication.suspend(); assert.equal(fixture.replication.getSnapshot().starting, false);
  await failed; assert.equal(fixture.replication.getSnapshot().starting, false);
});
