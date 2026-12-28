import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DurableEditRepository } from '../src/runtime/edits/repository.ts';
import { EditReplication, type EditTransferPort } from '../src/runtime/edits/replication.ts';
import { EditMemoryDatabase } from './support/editMemoryDatabase.ts';
import type { ContentPublication, EditBatch, EditRecord } from '../src/runtime/edits/contracts.ts';
import type { StoredResource } from '../src/runtime/edits/ports.ts';

const fixture = JSON.parse(readFileSync(new URL('../../tests/fixtures/shared-edits.json', import.meta.url), 'utf8'));
const batch = (number: number): EditBatch => fixture.batches.find((batch: EditBatch) => batch.id.endsWith(String(number).padStart(12, '0')));
const scope = { accountId: 'fixture', libraryId: fixture.libraryId, epoch: 'test' };
async function repository() {
  const value = new DurableEditRepository(scope, new EditMemoryDatabase());
  await value.initialize(fixture.document); return value;
}
test('upload response loss retains the outbox; pull/resend is idempotent and import receipts stay separate', async () => {
  const source = await repository(), destination = await repository();
  await source.commit(batch(201));
  const remote = new Map<string, EditRecord>(), imports: { batchId: string; peerId: string }[] = [];
  let loseReply = true;
  const transfer: EditTransferPort = {
    pull: async () => ({ edits: [...remote.values()], imports: [...imports] }),
    upload: async record => { remote.set(record.batch.id, record); if (loseReply) throw new Error('upload-response-lost'); },
    uploadResource: async () => { throw new Error('unexpected resource'); },
    downloadResource: async () => { throw new Error('unexpected resource'); },
    imported: async (batchId, peerId) => { imports.push({ batchId, peerId }); },
  };
  const sender = new EditReplication(source, transfer, 'source'), receiver = new EditReplication(destination, transfer, 'destination');
  await assert.rejects(sender.flush(), /upload-response-lost/);
  assert.equal((await source.pending()).length, 1);
  loseReply = false; await receiver.flush(); await sender.flush();
  assert.equal((await source.pending()).length, 0); assert.equal(remote.size, 1);
  assert.deepEqual((await destination.read(fixture.document.id)).heads, [batch(201).id]);
  assert.ok((await source.receipt(batch(201).id))?.importedBy.includes('destination'));
  const acknowledgements = imports.length; await receiver.flush(); assert.equal(imports.length, acknowledgements, 'do not create another receipt object on every poll');
});
test('logout during pull suspends import/upload while retaining durable pending data', async () => {
  const value = await repository(); await value.commit(batch(201));
  let release!: (value: { edits: EditRecord[]; imports: [] }) => void, uploads = 0;
  let started!: () => void; const pulling = new Promise<void>(resolve => { started = resolve; });
  const sender = new EditReplication(value, { pull: () => new Promise(resolve => { release = resolve; started(); }),
    upload: async () => { uploads++; }, imported: async () => undefined,
    uploadResource: async () => { throw new Error('unexpected resource'); },
    downloadResource: async () => { throw new Error('unexpected resource'); } }, 'peer');
  const first = sender.flush(), second = sender.flush(); assert.equal(first, second);
  await pulling; sender.suspend(); release({ edits: [{ batch: batch(203) }], imports: [] }); await first;
  assert.equal(uploads, 0); assert.equal((await value.pending()).length, 1);
  assert.deepEqual((await value.read(fixture.document.id)).heads, [batch(201).id]);
});

test('creation transfers verified background before its whole publication; response loss never uploads a metadata-only batch', async () => {
  const inspect = { inspectPdf: async () => fixture.resource.metadata.pdfPages };
  const source = new DurableEditRepository(scope, new EditMemoryDatabase(), inspect), target = new DurableEditRepository(scope, new EditMemoryDatabase(), inspect);
  for (const repository of [source, target]) for (const key of ['document', 'markdown', 'library']) await repository.initialize(fixture[key]);
  const bytes = Uint8Array.from(readFileSync(new URL(`../../tests/fixtures/${fixture.resource.file}`, import.meta.url)));
  await source.storeResource({ id: fixture.resource.metadata.id, sha256: fixture.resource.metadata.sha256, mediaType: 'application/pdf', bytes });
  const publication: ContentPublication = fixture.publications[0].value;
  assert.equal((await source.publish(publication)).status, 'durable');
  const resources = new Map<string, StoredResource>(), publications = new Map<string, EditRecord>(), imports: { batchId: string; peerId: string }[] = [];
  const order: string[] = []; let loseReply = true, downloads = 0;
  const transfer: EditTransferPort = {
    pull: async () => ({ edits: [...publications.values()], imports: [...imports], resources: [...resources.values()].map(resource => resource.metadata) }),
    uploadResource: async resource => { order.push('resource'); resources.set(resource.metadata.id, structuredClone(resource)); },
    upload: async value => {
      assert.deepEqual(value.publication, publication, 'creation must include its complete content bundle');
      order.push('publication'); publications.set(value.batch.id, structuredClone(value)); if (loseReply) throw new Error('response lost');
    },
    downloadResource: async metadata => { downloads++; return structuredClone(resources.get(metadata.id)!); },
    imported: async (batchId, peerId) => { imports.push({ batchId, peerId }); },
  };
  const sender = new EditReplication(source, transfer, 'source'), receiver = new EditReplication(target, transfer, 'target');
  await assert.rejects(sender.flush(), /response lost/);
  assert.deepEqual(order, ['resource', 'publication']);
  assert.equal((await source.pendingPublications()).length, 1);
  await receiver.flush();
  assert.deepEqual((await target.read(publication.content!.id)).checkpoint.root, publication.content);
  assert.deepEqual((await target.read(scope.libraryId)).heads, [publication.libraryBatch.id]);
  assert.equal(downloads, 1);
  loseReply = false; await sender.flush(); await receiver.flush();
  assert.deepEqual(await source.pendingPublications(), []);
  assert.equal(downloads, 1, 'polls must not download and parse a durable PDF again');
  assert.ok((await source.receipt(publication.libraryBatch.id))?.importedBy.includes('target'));
});

test('failed/corrupt background import exposes no new item and can retry without a partial publication', async () => {
  const target = new DurableEditRepository(scope, new EditMemoryDatabase(), { inspectPdf: async () => fixture.resource.metadata.pdfPages });
  for (const key of ['document', 'markdown', 'library']) await target.initialize(fixture[key]);
  let corrupt = true;
  const bytes = Uint8Array.from(readFileSync(new URL(`../../tests/fixtures/${fixture.resource.file}`, import.meta.url)));
  const publication: ContentPublication = fixture.publications[0].value;
  const receiver = new EditReplication(target, {
    pull: async () => ({ edits: [{ batch: publication.libraryBatch, publication }], imports: [], resources: [fixture.resource.metadata] }),
    downloadResource: async () => ({ metadata: fixture.resource.metadata, bytes: corrupt ? Uint8Array.of(1) : bytes }),
    imported: async () => undefined, upload: async () => undefined, uploadResource: async () => undefined,
  }, 'target');
  await assert.rejects(receiver.flush(), /resource-hash/);
  await assert.rejects(target.read(publication.content!.id), /missing-target/);
  assert.deepEqual((await target.read(scope.libraryId)).heads, [fixture.library.version]);
  assert.equal(await target.receipt(publication.libraryBatch.id), undefined);
  corrupt = false; await receiver.flush();
  assert.deepEqual((await target.read(scope.libraryId)).heads, [publication.libraryBatch.id]);
});


test('cold duplicate import receipts and uncertain outcomes use durable state', async () => {
  for (const loss of ['none', 'before', 'after'] as const) {
    const value = await repository(); await value.commit(batch(201)); await value.acknowledgeImport(batch(201).id, 'known');
    const original = value.acknowledgeImport; const writes: string[] = []; const acknowledgements: string[][] = []; let fail = loss !== 'none';
    value.acknowledgeImport = async (id, peer) => {
      writes.push(peer); if (fail) { fail = false; if (loss === 'after') await original(id, peer); throw new Error('ack-outcome-unknown'); }
      await original(id, peer);
    };
    const transfer: EditTransferPort = {
      pull: async () => ({ edits: [], imports: [
        { batchId: batch(201).id, peerId: 'known' }, { batchId: batch(201).id, peerId: 'new' },
        { batchId: batch(202).id, peerId: 'missing' },
      ] }),
      acknowledgePull: async (_batches, receipts) => { acknowledgements.push(receipts); },
      upload: async () => undefined, imported: async () => undefined,
      uploadResource: async () => { throw new Error('unexpected resource'); },
      downloadResource: async () => { throw new Error('unexpected resource'); },
    };
    if (loss !== 'none') {
      await assert.rejects(new EditReplication(value, transfer, 'local').flush(), /ack-outcome-unknown/);
      assert.deepEqual(acknowledgements, []);
    }
    await new EditReplication(value, transfer, 'local').flush();
    assert.deepEqual(writes, loss === 'before' ? ['new', 'new'] : ['new']);
    assert.deepEqual((await value.receipt(batch(201).id))?.importedBy, ['known', 'new']);
    assert.deepEqual(acknowledgements, [[batch(201).id + ':known', batch(201).id + ':new']]);
    assert.equal(await value.receipt(batch(202).id), undefined);
    await new EditReplication(value, transfer, 'local').flush();
    assert.equal(writes.length, loss === 'before' ? 2 : 1);
    assert.deepEqual(acknowledgements[1], acknowledgements[0]);
  }
});

test('received records can be shown before their receipts are sent, and a waiting screen hears how far the pass is', async () => {
  const value = await repository(), metadata = Array.from({ length: 3 }, () => ({ id: crypto.randomUUID(), sha256: '', mediaType: 'image/png', byteLength: 1 }));
  const bytes = new Uint8Array([1]), { resourceHash } = await import('../src/runtime/edits/contentPublication.ts');
  for (const item of metadata) item.sha256 = await resourceHash(bytes);
  const seen: string[] = []; let atReceipt: ReturnType<EditReplication['getSnapshot']> | undefined, headsAtReceipt: string[] = [];
  const receiver: EditReplication = new EditReplication(value, {
    pull: async options => { options!.progress!(0, 4); options!.progress!(4, 4); return { edits: [{ batch: batch(201) }], imports: [], resources: metadata }; },
    downloadResource: async item => ({ metadata: item, bytes }),
    imported: async () => { atReceipt = receiver.getSnapshot(); headsAtReceipt = (await value.read(fixture.document.id)).heads; },
    upload: async () => undefined, uploadResource: async () => undefined,
  }, 'peer');
  receiver.subscribe(() => { const { receiving } = receiver.getSnapshot(); if (receiving) seen.push(`${receiving.done}/${receiving.total}`); });
  await receiver.flush();
  assert.deepEqual([...new Set(seen)], ['0/4', '4/4']);
  assert.equal(atReceipt!.running, true); assert.equal(atReceipt!.received, 1); assert.equal(atReceipt!.receiving, null);
  assert.deepEqual(headsAtReceipt, [batch(201).id]);
  assert.deepEqual(receiver.getSnapshot(), { running: false, suspended: false, error: '', receiving: null, received: 1 });
});

test('records are stored before the files they name, and an edit of such a paper does not wait for its file', async () => {
  const inspect = { inspectPdf: async () => fixture.resource.metadata.pdfPages }, metadata = fixture.resource.metadata;
  const target = new DurableEditRepository(scope, new EditMemoryDatabase(), inspect);
  for (const key of ['document', 'markdown', 'library']) await target.initialize(fixture[key]);
  const bytes = Uint8Array.from(readFileSync(new URL(`../../tests/fixtures/${fixture.resource.file}`, import.meta.url)));
  const publication: ContentPublication = fixture.publications[0].value, events: string[] = []; let onDrive = true;
  const receiver = new EditReplication(target, {
    pull: async () => ({ edits: [{ batch: publication.libraryBatch, publication }], imports: [], resources: [metadata],
      laterImports: async () => { events.push('receipts'); return [{ batchId: publication.libraryBatch.id, peerId: 'other' }]; } }),
    upload: async record => { events.push(`upload ${record.batch.id === publication.libraryBatch.id}`); }, uploadResource: async () => { events.push('send file'); },
    downloadResource: async () => { throw new Error('not in the pass'); }, imported: async () => { events.push('confirm'); }, holdsResource: () => onDrive,
  }, 'peer', { look: async () => { events.push('look'); }, open: () => { events.push('open'); } });
  await receiver.flush();
  assert.deepEqual(events, ['look', 'open', 'confirm', 'receipts']);
  assert.ok((await target.receipt(publication.libraryBatch.id))?.importedBy.includes('other'));
  assert.deepEqual(await target.resourceMetadata(metadata.id), metadata);
  await assert.rejects(target.readResource(metadata.id), /^EditRejected|resource-bytes-missing/);
  await target.storeResource({ id: metadata.id, sha256: metadata.sha256, mediaType: metadata.mediaType, bytes, expected: metadata });
  assert.deepEqual((await target.readResource(metadata.id))!.bytes, bytes);
  await assert.rejects(target.expectResources([{ ...metadata, byteLength: metadata.byteLength + 1 }]), /resource-id-reused/);

  // The same publication made here, its file only described: it is on Drive already, or the sync stops as before.
  const maker = new DurableEditRepository(scope, new EditMemoryDatabase(), inspect);
  for (const key of ['document', 'markdown', 'library']) await maker.initialize(fixture[key]);
  await maker.expectResources([metadata]); assert.equal((await maker.publish(publication)).status, 'durable');
  const transfer = { pull: async () => ({ edits: [], imports: [] }), downloadResource: async () => { throw new Error('unexpected'); }, imported: async () => undefined,
    uploadResource: async () => { events.push('send file'); }, upload: async () => { events.push('upload'); }, holdsResource: () => onDrive };
  events.length = 0; onDrive = false; await assert.rejects(new EditReplication(maker, transfer, 'peer').flush(), /resource-bytes-missing/);
  assert.deepEqual(events, []);
  onDrive = true; await new EditReplication(maker, transfer, 'peer').flush(); assert.deepEqual(events, ['upload']);
});

test('many receipts are noted together, once each, and one of an unknown edit is passed over', async () => {
  const one = await repository(), many = await repository();
  for (const value of [one, many]) for (const number of [201, 202, 203]) await value.receive([batch(number)]);
  const receipts = [201, 202, 202, 203].flatMap(number => ['x', 'y'].map(peerId => ({ batchId: batch(number).id, peerId })));
  for (const { batchId, peerId } of receipts) await one.acknowledgeImport(batchId, peerId);
  await many.acknowledgeImports([...receipts, { batchId: crypto.randomUUID(), peerId: 'x' }]);
  for (const number of [201, 202, 203]) assert.deepEqual(await many.receipt(batch(number).id), await one.receipt(batch(number).id));
});
