import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCanonicalLibraryCorpus } from '../../../src/features/library/query/canonicalLibraryCorpus.ts';
import { LibraryQuerySession } from '../../../src/features/library/query/LibraryQuerySession.ts';
import { DurableEditRepository } from '../../../src/runtime/edits/repository.ts';
import { resourceHash } from '../../../src/runtime/edits/contentPublication.ts';
import type { LibraryItem, MarkdownSnapshot, DocumentSnapshot } from '../../../src/runtime/edits/contracts.ts';
import { EditMemoryDatabase } from '../../support/editMemoryDatabase.ts';

const id = () => crypto.randomUUID();
const item = (kind: LibraryItem['kind'], itemId = id()): LibraryItem => ({ id: itemId, kind, title: 'title',
  ownerId: null, folderId: null, position: 0, tags: [], read: false, metadata: {} });
async function setup() {
  const scope = { accountId: 'corpus', libraryId: id(), epoch: 'one' };
  return new DurableEditRepository(scope, new EditMemoryDatabase(), { inspectPdf: async () => [{ widthPt: 600, heightPt: 800 }, { widthPt: 600, heightPt: 800 }] });
}

test('saved Markdown corpus includes competing heads but no editor, draft, history or repository writes', async () => {
  const repository = await setup(), note = item('markdown');
  const root: MarkdownSnapshot = { kind: 'markdown', id: note.id, version: id(), content: 'root no longer a head', appendIds: [], imageResources: [] };
  await repository.initialize(root);
  for (const content of ['first branch', 'second branch']) assert.equal((await repository.commit({ kind: 'markdown', id: id(), libraryId: repository.scope.libraryId,
    targetId: note.id, parents: [root.version], content, imageResources: [] })).status, 'durable');
  const before = await repository.checkpoint(), pending = await repository.pendingRecords();
  const corpus = await createCanonicalLibraryCorpus(repository).read([note, item('markdown'), item('attachment')], new AbortController().signal);
  assert.equal(corpus[0].status, 'complete'); assert.match(corpus[0].text, /first branch/); assert.match(corpus[0].text, /second branch/);
  assert.doesNotMatch(corpus[0].text, /root no longer/); assert.equal(corpus[1].status, 'missing'); assert.equal(corpus[2].status, 'unsupported');
  assert.deepEqual(await repository.checkpoint(), before); assert.deepEqual(await repository.pendingRecords(), pending); assert.deepEqual(await repository.pendingIntents(), []);
});

test('PDF corpus validates bytes, uses physical page mapping once per source and excludes deleted pages', async () => {
  const repository = await setup(), pdfItem = item('pdf'), bytes = new Uint8Array([1, 2, 3]);
  const resource = await repository.storeResource({ id: id(), sha256: await resourceHash(bytes), mediaType: 'application/pdf', bytes });
  const page = (physical: number) => ({ id: id(), backgroundRevision: id(), lifecycleVersion: id(), annotationVersion: id(), widthPt: 600, heightPt: 800,
    background: { kind: 'pdf' as const, resourceId: resource.id, sourceRevision: resource.sha256, pdfPage: physical }, annotations: [] });
  const root: DocumentSnapshot = { kind: 'document', id: pdfItem.id, version: id(), pages: [page(2), page(2)], deletedPages: [page(1)] };
  await repository.initialize(root); let calls = 0;
  const corpus = createCanonicalLibraryCorpus(repository, async (stored, pages) => {
    calls++; assert.deepEqual(stored.bytes, bytes); assert.deepEqual(pages, [1, 2]); return new Map([[1, 'deleted original'], [2, 'physical second']]);
  });
  const result = await corpus.read([pdfItem], new AbortController().signal);
  assert.equal(calls, 1); assert.equal(result[0].status, 'complete'); assert.match(result[0].text, /physical second/); assert.doesNotMatch(result[0].text, /deleted original/);
  let fileReads = 0;
  repository.readResource = async () => { fileReads++; return { metadata: resource, bytes: new Uint8Array([3, 2, 1]) }; };
  // The text belongs to those bytes by their hash: another search neither reads the file nor takes its text out again.
  assert.deepEqual(await corpus.read([pdfItem], new AbortController().signal), result); assert.equal(calls, 1); assert.equal(fileReads, 0);
  const elsewhere = { scope: repository.scope, read: repository.read, readResource: repository.readResource };
  const corrupt = await createCanonicalLibraryCorpus(elsewhere, async () => { calls++; return new Map([[2, 'corrupt']]); }).read([pdfItem], new AbortController().signal);
  assert.equal(calls, 1); assert.equal(fileReads, 1); assert.equal(corrupt[0].status, 'partial'); assert.equal(corrupt[0].text.trim(), '');
});

test('a search given up in the middle of a file takes its text out the next time', async () => {
  const repository = await setup(), pdfItem = item('pdf'), bytes = new Uint8Array([8, 9]), stop = new AbortController(); let calls = 0;
  const resource = await repository.storeResource({ id: id(), sha256: await resourceHash(bytes), mediaType: 'application/pdf', bytes });
  await repository.initialize({ kind: 'document', id: pdfItem.id, version: id(), deletedPages: [], pages: [{ id: id(), backgroundRevision: id(), lifecycleVersion: id(), annotationVersion: id(),
    widthPt: 600, heightPt: 800, background: { kind: 'pdf', resourceId: resource.id, sourceRevision: resource.sha256, pdfPage: 1 }, annotations: [] }] });
  const corpus = createCanonicalLibraryCorpus(repository, async (_stored, _pages, signal) => { if (++calls === 1) stop.abort(); signal.throwIfAborted(); return new Map([[1, 'whole text']]); });
  await assert.rejects(corpus.read([pdfItem], stop.signal));
  const next = await corpus.read([pdfItem], new AbortController().signal);
  assert.equal(calls, 2); assert.match(next[0].text, /whole text/); assert.equal(next[0].status, 'complete');
});

test('resource arrival changes the cheap revision and rechecks the same catalog without creating editing authorities', async () => {
  const repository = await setup(), pdfItem = item('pdf'), bytes = new Uint8Array([5, 6, 7]);
  const resource = await repository.storeResource({ id: id(), sha256: await resourceHash(bytes), mediaType: 'application/pdf', bytes });
  const root: DocumentSnapshot = { kind: 'document', id: pdfItem.id, version: id(), deletedPages: [], pages: [{
    id: id(), backgroundRevision: id(), lifecycleVersion: id(), annotationVersion: id(), widthPt: 600, heightPt: 800,
    background: { kind: 'pdf', resourceId: resource.id, sourceRevision: resource.sha256, pdfPage: 1 }, annotations: [],
  }] };
  await repository.initialize(root);
  const readResource = repository.readResource.bind(repository), metadata = repository.resourceMetadata.bind(repository);
  let arrived = false, extractions = 0;
  repository.readResource = resourceId => arrived ? readResource(resourceId) : Promise.resolve(undefined);
  repository.resourceMetadata = resourceId => arrived ? metadata(resourceId) : Promise.resolve(undefined);
  const before = await repository.checkpoint();
  const corpus = createCanonicalLibraryCorpus(repository, async () => { extractions++; return new Map([[1, 'newly available text']]); });
  const query = new LibraryQuerySession(corpus); await query.setCatalog([pdfItem]);
  await query.setQuery({ scope: 'content', text: 'newly available' });
  assert.deepEqual(query.getSnapshot().partialIds, [pdfItem.id]); assert.equal(extractions, 0);
  arrived = true; await query.setCatalog([pdfItem]);
  assert.deepEqual(query.getSnapshot().ids, [pdfItem.id]); assert.deepEqual(query.getSnapshot().partialIds, []); assert.equal(extractions, 1);
  await query.setCatalog([pdfItem]); assert.equal(extractions, 1);
  assert.deepEqual(await repository.checkpoint(), before); assert.deepEqual(await repository.pendingIntents(), []);
});

test('recent documents report matches before reading the rest, without changing the order or revision', async () => {
  const repository = await setup(), items = [item('markdown'), item('markdown')];
  for (const note of items) await repository.initialize({ kind: 'markdown', id: note.id, version: id(), content: 'match', appendIds: [], imageResources: [] });
  const reads: string[] = [];
  const corpus = createCanonicalLibraryCorpus({ scope: repository.scope, read: async key => { reads.push(key); return repository.read(key); } },
    undefined, undefined, () => [items[1].id]);
  const signal = new AbortController().signal, seen: string[][] = [];
  const revision = await corpus.scan!(items, signal, () => seen.push(reads.slice()));
  assert.deepEqual(seen, [[items[1].id], [items[1].id, items[0].id]]);
  assert.equal(revision, await corpus.revision!(items, signal));
  const query = new LibraryQuerySession(corpus);
  await query.setCatalog(items);
  await query.setQuery({ scope: 'content', text: 'match' });
  assert.deepEqual(query.getSnapshot().ids, items.map(entry => entry.id).sort());
});

test('the next library open uses the extracted text with the same hash without opening the PDF', async () => {
  const repository = await setup(), pdf = item('pdf'), bytes = new Uint8Array([1, 4, 2]);
  const resource = await repository.storeResource({ id: id(), sha256: await resourceHash(bytes), mediaType: 'application/pdf', bytes });
  await repository.initialize({ kind: 'document', id: pdf.id, version: id(), pages: [{ id: id(), widthPt: 600, heightPt: 800,
    annotationVersion: id(), backgroundRevision: id(), lifecycleVersion: id(), annotations: [],
    background: { kind: 'pdf', resourceId: resource.id, sourceRevision: resource.sha256, pdfPage: 1 } }], deletedPages: [] });
  const saved = new Map<string, ReadonlyMap<number, string>>();
  const store = { read: async (sha: string) => saved.get(sha), write: async (sha: string, text: ReadonlyMap<number, string>) => { saved.set(sha, text); } };
  const signal = new AbortController().signal;
  await createCanonicalLibraryCorpus(repository, async () => new Map([[1, 'local words']]), store).read([pdf], signal);
  assert.ok(saved.has(resource.sha256));
  const again = { scope: repository.scope, read: repository.read, resourceMetadata: repository.resourceMetadata };
  const corpus = createCanonicalLibraryCorpus(again, undefined, store);
  const results = await corpus.read([pdf], signal);
  saved.clear();
  assert.equal((await corpus.read([pdf], signal))[0].status, 'complete');
  assert.equal(results[0].status, 'complete'); assert.match(results[0].text, /local words/);
});

async function twoPapers() {
  const repository = await setup(), items = [item('pdf'), item('pdf')], hashes: string[] = [];
  for (const [n, paper] of items.entries()) {
    const bytes = new Uint8Array([1, n, 7]), sha256 = await resourceHash(bytes);
    hashes.push(sha256);
    const resource = await repository.storeResource({ id: id(), sha256, mediaType: 'application/pdf', bytes });
    await repository.initialize({ kind: 'document', id: paper.id, version: id(), deletedPages: [],
      pages: [1, 2].map(pdfPage => ({ id: id(), widthPt: 600, heightPt: 800, annotationVersion: id(), backgroundRevision: id(),
        lifecycleVersion: id(), annotations: [], background: { kind: 'pdf' as const, resourceId: resource.id, sourceRevision: sha256, pdfPage } })) });
  }
  const saved = new Map<string, ReadonlyMap<number, string>>();
  const store = { read: async (sha: string) => saved.get(sha), keys: async () => [...saved.keys()],
    write: async (sha: string, pages: ReadonlyMap<number, string>) => { saved.set(sha, pages); } };
  return { repository, hashes, items, store, saved };
}

test('idle extraction resumes at a page boundary and only indexes new sources', async () => {
  const { repository, hashes, items, store, saved } = await twoPapers();
  createCanonicalLibraryCorpus(repository); // The session is created before the panel supplies storage.
  const first = new AbortController(), calls: number[] = [];
  const corpus = createCanonicalLibraryCorpus(repository, async (_, pages, signal, idle) => {
    assert.ok(idle);
    for (const page of pages) {
      if (idle.pages.has(page)) continue;
      calls.push(page); idle.pages.set(page, 'memory');
      if (calls.length === 1) first.abort();
      signal.throwIfAborted();
    }
    return idle.pages;
  }, store);
  const pause = async () => {}, signal = new AbortController().signal;
  await assert.rejects(corpus.prepare([items[0]], first.signal, pause, true), { name: 'AbortError' });
  assert.equal(saved.size, 0);
  await corpus.prepare([items[0]], signal, pause, true);
  assert.deepEqual(calls, [1, 2]); assert.ok(saved.has(hashes[0]));
  await corpus.prepare(items, signal, pause, true);
  await corpus.prepare(items.map(paper => ({ ...paper, title: 'updated' })), signal, pause, true);
  assert.deepEqual(calls, [1, 2, 1, 2]); assert.equal(saved.size, 2);
});

test('ready text is reported before an uncached recent PDF, with no partial hits from the background', async () => {
  const { repository, hashes, items, store, saved } = await twoPapers();
  const seen: string[] = [];
  saved.set(hashes[1], new Map([[1, 'ready'], [2, 'ready']]));
  const corpus = createCanonicalLibraryCorpus(repository, async () => {
    assert.deepEqual(seen, [items[1].id]);
    return new Map([[1, 'new'], [2, 'new']]);
  }, store, () => [items[0].id]);
  const signal = new AbortController().signal;
  const revision = await corpus.scan!(items, signal, entry => {
    assert.equal(entry.status, 'complete'); seen.push(entry.itemId);
  });
  assert.deepEqual(seen, [items[1].id, items[0].id]);
  assert.equal(revision, await corpus.revision!(items, signal));
});
