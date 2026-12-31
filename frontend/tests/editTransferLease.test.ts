import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createBoundDriveEditTransfer, createDriveEditTransfer, type DriveEditStorage, type ReceivedDriveFile } from '../src/adapters/drive/editTransfer.ts';
import { DriveSession } from '../src/web/drive.ts';

const fixture = JSON.parse(readFileSync(new URL('../../tests/fixtures/shared-edits.json', import.meta.url), 'utf8'));
const scope = { accountId: 'A', libraryId: fixture.libraryId, epoch: 'lease-fixture' };

test('poll skips dataset bodies, retries unacknowledged arrivals, then fetches only new immutable versions', async () => {
  const record = fixture.editRecords[0];
  const files = [{ id: 'large-checkpoint', kind: 'repository-checkpoint', version: '1' },
    { id: 'manifest', kind: 'dataset-manifest', version: '1' },
    { id: 'record', kind: 'edit-record', version: '1' }];
  let body = { kind: 'edit-record', record }, reads = 0;
  const storage: DriveEditStorage = {
    assertCurrent() {},
    async bindAccount(account) { assert.equal(account, 'A'); return this; },
    sharedEditFiles: async () => structuredClone(files),
    annotation: async id => { assert.equal(id, 'record'); reads++; return structuredClone(body); },
    saveSharedEdit: async () => undefined,
    sharedResource: async () => { throw Error('unused'); },
    saveSharedResource: async () => undefined,
  };
  const transfer = createDriveEditTransfer(storage, scope, 'folder');
  assert.equal((await transfer.pull()).edits.length, 1);
  assert.equal((await transfer.pull()).edits.length, 1, 'failed durable receive must remain retryable');
  assert.equal(reads, 1);
  await transfer.acknowledgePull!([record.batch.id], [], []);
  assert.equal((await transfer.pull()).edits.length, 0);
  assert.equal(reads, 1, 'unchanged polls never re-read immutable bodies');
  files[2].version = '2';
  body = { ...body, record: { ...record, unexpected: true } };
  await assert.rejects(transfer.pull(), /immutable-drive-file-changed/);
  assert.equal(reads, 2, 'a changed Drive version cannot hide a changed payload');
});

test('a later launch leaves what this device has stored, reads what is new, and still finds the files of papers', async () => {
  const [first, second] = fixture.editRecords, metadata = fixture.resource.metadata, blob = new Uint8Array([1]);
  const bodies: Record<string, unknown> = { first: { kind: 'edit-record', record: first }, paper: { kind: 'resource', metadata, blobId: 'blob' } };
  let files = [{ id: 'first', kind: 'edit-record', version: '1' }, { id: 'paper', kind: 'resource', version: '1' }], reads: string[] = [];
  const storage: Omit<DriveEditStorage, 'bindAccount'> = {
    assertCurrent() {}, sharedEditFiles: async () => structuredClone(files),
    annotation: async id => { reads.push(id); return structuredClone(bodies[id]); },
    saveSharedEdit: async (_namespace, _folder, _id, value) => { bodies.own = structuredClone(value); files = [...files, { id: 'own', kind: 'edit-record', version: '7' }]; return { id: 'own', version: '7' }; },
    sharedResource: async (_namespace, _metadata, blobId) => { assert.equal(blobId, 'blob'); return blob; }, saveSharedResource: async () => undefined,
  };
  const kept = new Map<string, ReceivedDriveFile>(); let fail = false, stored = (_file: ReceivedDriveFile) => true;
  const received = { load: async () => { if (fail) throw new Error('closed'); return [...kept.values()].filter(stored); },
    save: async (rows: ReceivedDriveFile[]) => { for (const row of rows) kept.set(row.id, structuredClone(row)); } };
  const launch = () => { reads = []; return createBoundDriveEditTransfer(storage, scope, 'folder', received); };

  const before = launch(); assert.equal((await before.pull()).edits.length, 1);
  assert.equal(kept.size, 0, 'a launch cut short before the edits are stored reads them again');
  await before.acknowledgePull!([first.batch.id], [], [metadata.id]); await before.upload(second);
  assert.deepEqual([...kept.keys()].sort(), ['first', 'own', 'paper']);

  bodies.later = { kind: 'edit-record', record: fixture.editRecords[2] }; files = [...files, { id: 'later', kind: 'edit-record', version: '1' }];
  const after = launch(), pulled = await after.pull();
  assert.deepEqual(reads, ['later']); assert.deepEqual(pulled.edits.map(edit => edit.batch.id), [fixture.editRecords[2].batch.id]);
  assert.equal(after.holdsResource!(metadata.id), true);
  assert.deepEqual((await after.downloadResource(metadata)).bytes, blob);

  // Not to be trusted: what the library no longer holds, and a list that cannot be read. The next pull asks for the list again.
  stored = file => file.id !== 'first'; await launch().pull(); assert.deepEqual(reads.sort(), ['first', 'later']);
  stored = () => true; fail = true; const without = launch(); await without.pull(); assert.equal(reads.length, 4);
  // A file taken off Drive cannot be downloaded, whatever was kept of it.
  fail = false; files = files.filter(file => file.id !== 'paper'); const gone = launch(); await gone.pull(); assert.equal(gone.holdsResource!(metadata.id), false);
  // Another version is read, and compared with what was stored then.
  files[0].version = '2'; const same = launch(); assert.equal((await same.pull()).edits.length, 2); assert.deepEqual(reads.sort(), ['first', 'later']);
  bodies.first = { kind: 'edit-record', record: second }; await assert.rejects(launch().pull(), /immutable-drive-file-changed/);
});

test('Web account binding rejects A scope on B, invalidates old leases and rejects late responses', async t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'), originalFetch = globalThis.fetch;
  let account = 'A', delayRead: (() => void) | undefined;
  const calls: { account: string; write: boolean }[] = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    google: { accounts: { oauth2: { initTokenClient: (options: { callback: (value: object) => void }) => ({
      requestAccessToken: () => options.callback({ access_token: account, expires_in: 100 }),
    }) } } },
  } });
  globalThis.fetch = async (input, init) => {
    const token = new Headers(init?.headers).get('Authorization')!.slice(7);
    calls.push({ account: token, write: init?.method === 'POST' });
    if (String(input).includes('/about?')) return Response.json({ user: { permissionId: token } });
    if (delayRead) { const run = delayRead; delayRead = undefined; run(); }
    return Response.json({ files: [], id: 'uploaded' });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow); else Reflect.deleteProperty(globalThis, 'window');
  });
  const session = new DriveSession(); await session.signIn();
  const transfer = createDriveEditTransfer(session, scope, 'shared-folder');
  await transfer.pull();
  account = 'B'; await session.signIn();
  await assert.rejects(transfer.upload(fixture.editRecords[0]), /auth-changed/);
  await assert.rejects(createDriveEditTransfer(session, scope, 'shared-folder').pull(), /account-mismatch/);
  assert.equal(calls.some(call => call.account === 'B' && call.write), false);
  account = 'A'; await session.signIn();
  const current = createDriveEditTransfer(session, scope, 'shared-folder');
  await current.pull();
  delayRead = () => session.signOut();
  await assert.rejects(current.pull(), /ログイン/);
});

test('Web creates and updates its own reading file and reads the PC file in this library', async t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'), originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    google: { accounts: { oauth2: { initTokenClient: (options: { callback: (value: object) => void }) => ({
      requestAccessToken: () => options.callback({ access_token: 'A', expires_in: 100 }),
    }) } } },
  } });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow); else Reflect.deleteProperty(globalThis, 'window');
  });
  const device = crypto.randomUUID(), pc = crypto.randomUUID(), methods: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/about')) return Response.json({ user: { permissionId: 'A' } });
    if (init?.method === 'POST') {
      methods.push('POST');
      const body = await (init.body as Blob).text();
      assert.ok(body.includes('reading-' + device + '.json') && body.includes('[1]'));
      return Response.json({ id: 'my-mark' });
    }
    if (init?.method === 'PATCH') {
      methods.push('PATCH');
      assert.ok(url.pathname.endsWith('/files/my-mark'));
      assert.equal(await new Response(init.body).text(), '[2]');
      return Response.json({ id: 'my-mark' });
    }
    if (url.searchParams.get('alt') === 'media') {
      assert.ok(url.pathname.endsWith('/files/pc-mark'));
      return Response.json([5]);
    }
    const q = url.searchParams.get('q')!;
    assert.ok(q.includes('reading-v1') && q.includes("'shared-folder' in parents"));
    const namespace = q.match(/[a-f0-9]{64}/)![0];
    const file = (id: string, owner: string) => ({ id, mimeType: 'application/json', parents: ['shared-folder'],
      properties: { papeer: 'reading-v1', scope: namespace, device: owner } });
    return Response.json({ files: [file('pc-mark', pc), ...(methods.length ? [file('my-mark', device)] : [])] });
  };
  const session = new DriveSession(); await session.signIn();
  const transfer = createDriveEditTransfer(session, scope, 'shared-folder');
  for (const payload of ['[1]', '[2]', null]) assert.deepEqual(await transfer.exchangeReading!(device, payload), ['[5]']);
  assert.deepEqual(methods, ['POST', 'PATCH']);
});

const receiptStorage = (count: number, read: (id: string) => Promise<unknown>): { storage: DriveEditStorage; ids: string[] } => {
  const ids = Array.from({ length: count }, (_, index) => `file-${index}`);
  const storage: DriveEditStorage = {
    assertCurrent() {},
    async bindAccount() { return this; },
    sharedEditFiles: async () => ids.map(id => ({ id, version: '1' })),
    annotation: read,
    saveSharedEdit: async () => undefined,
    sharedResource: async () => { throw Error('unused'); },
    saveSharedResource: async () => undefined,
  };
  return { storage, ids };
};

test('a first pull reads envelope bodies a few at a time and still reports them in listing order', async () => {
  const bodies = new Map<string, { kind: string; batchId: string; peerId: string }>();
  let active = 0, peak = 0;
  const { storage, ids } = receiptStorage(20, async id => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, id === 'file-0' ? 20 : 2)); // The first body finishes last.
    active--; return structuredClone(bodies.get(id));
  });
  for (const id of ids) bodies.set(id, { kind: 'import-receipt', batchId: crypto.randomUUID(), peerId: crypto.randomUUID() });
  const pulled = await createDriveEditTransfer(storage, scope, 'folder').pull();
  assert.deepEqual(pulled.imports, ids.map(id => ({ batchId: bodies.get(id)!.batchId, peerId: bodies.get(id)!.peerId })));
  assert.ok(peak > 1, 'bodies are read concurrently');
  assert.ok(peak <= 12, `no more than twelve reads at once (saw ${peak})`);
});

test('a failing body stops new reads and surfaces the first failure in listing order', async () => {
  const started: string[] = [];
  const { storage } = receiptStorage(30, async id => {
    started.push(id);
    await new Promise(resolve => setTimeout(resolve, 2));
    if (id === 'file-3') throw new Error('drive-read-failed');
    return { kind: 'import-receipt', batchId: crypto.randomUUID(), peerId: crypto.randomUUID() };
  });
  await assert.rejects(createDriveEditTransfer(storage, scope, 'folder').pull(), /drive-read-failed/);
  assert.ok(started.length < 30, 'reads stop once one has failed');
});

test('opening reads the published snapshot alone; the edits since then stay for the first ordinary pull', async () => {
  const manifest = { ...fixture.datasetManifest, scope: { ...fixture.datasetManifest.scope, libraryId: scope.libraryId } };
  const own = manifest.scope, resource = { kind: 'resource', metadata: fixture.resource.metadata, blobId: 'blob' };
  const objects = new Map<string, { kind?: string; value: unknown }>([
    ...fixture.editRecords.map((record: unknown, index: number) => [`edit-${index}`, { kind: 'edit-record', value: { kind: 'edit-record', record } }] as const),
    ...Array.from({ length: 20 }, (_, index) => [`receipt-${index}`, { kind: 'import-receipt',
      value: { kind: 'import-receipt', batchId: crypto.randomUUID(), peerId: crypto.randomUUID() } }] as const),
    ['resource', { kind: 'resource', value: resource }],
    ['checkpoint', { kind: 'repository-checkpoint', value: { kind: 'repository-checkpoint', checkpoint: fixture.checkpoint } }],
    ['manifest', { kind: 'dataset-manifest', value: { kind: 'dataset-manifest', manifest } }],
  ]);
  const reads: string[] = [];
  const storage: DriveEditStorage = {
    assertCurrent() {}, async bindAccount() { return this; },
    sharedEditFiles: async () => [...objects].map(([id, { kind }]) => ({ id, version: '1', ...(kind ? { kind } : {}) })),
    annotation: async id => { reads.push(id); return structuredClone(objects.get(id)!.value); },
    saveSharedEdit: async () => undefined, saveSharedResource: async () => undefined,
    sharedResource: async () => new Uint8Array([1]),
  };
  const transfer = createDriveEditTransfer(storage, own, 'folder');
  const opened = await transfer.pull({ dataset: true });
  assert.equal(opened.manifests!.length, 1); assert.equal(opened.checkpoints!.length, 1);
  assert.ok(manifest.resources.length, 'the snapshot names a resource, so its envelope is read to find the bytes');
  assert.deepEqual([...reads].sort(), ['checkpoint', 'manifest', 'resource']);
  assert.equal((await transfer.downloadResource(fixture.resource.metadata)).bytes.length, 1);
  // Nothing was passed over for good, and a file is still read only once.
  const steps: number[] = [];
  const later = await transfer.pull({ progress: (done, total) => { assert.equal(total, fixture.editRecords.length); steps.push(done); } });
  assert.equal(later.edits.length, fixture.editRecords.length); assert.equal(later.resources!.length, 1);
  assert.deepEqual(steps, Array.from({ length: fixture.editRecords.length + 1 }, (_, index) => index));
  assert.equal(new Set(reads).size, reads.length);
  assert.ok(!reads.some(id => id.startsWith('receipt')) && !later.imports.length, 'the receipts of earlier versions are left alone');
  assert.equal(transfer.holdsResource!(fixture.resource.metadata.id), true); assert.equal(transfer.holdsResource!(crypto.randomUUID()), false);

  // A snapshot without resources needs no resource envelope, and a file that does not say what it is gets read.
  objects.set('manifest', { value: { kind: 'dataset-manifest', manifest: { ...manifest, resources: [] } } });
  reads.length = 0;
  assert.equal((await createDriveEditTransfer(storage, own, 'folder').pull({ dataset: true })).manifests!.length, 1);
  assert.deepEqual([...reads].sort(), ['checkpoint', 'manifest']);
});

test('an own edit is not read back; when Drive raises its version it is read once and must still be the same', async () => {
  const record = structuredClone(fixture.editRecords[0]), own = { accountId: 'a', libraryId: record.batch.libraryId, epoch: 'e' };
  const files = new Map<string, { version: string; value: unknown }>(), reads: string[] = [];
  const storage: DriveEditStorage = {
    assertCurrent() {}, async bindAccount() { return this; },
    sharedEditFiles: async () => [...files].map(([id, { version }]) => ({ id, version, kind: 'edit-record' })),
    annotation: async id => { reads.push(id); return structuredClone(files.get(id)!.value); },
    saveSharedEdit: async (_namespace, _folder, id, value) => { files.set(id, { version: '3', value: JSON.parse(JSON.stringify(value)) }); return { id, version: '3' }; },
    saveSharedResource: async () => undefined, sharedResource: async () => new Uint8Array(),
  };
  const transfer = createDriveEditTransfer(storage, own, 'folder'), id = record.batch.id as string;
  await transfer.upload(record);
  assert.deepEqual((await transfer.pull()).edits, []); assert.deepEqual(reads, []);
  files.get(id)!.version = '4';
  assert.equal((await transfer.pull()).edits.length, 1); assert.deepEqual(reads, [id]);
  await transfer.acknowledgePull!([id], [], []);
  assert.deepEqual((await transfer.pull()).edits, []); assert.deepEqual(reads, [id]);
  (files.get(id)!.value as { record: { batch: { id: string } } }).record.batch.id = crypto.randomUUID(); files.get(id)!.version = '5';
  await assert.rejects(transfer.pull(), /immutable-drive-file-changed/);
});
