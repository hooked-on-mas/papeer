// The rules the window (TypeScript) and the CLI (Python) both keep: which items a delete takes, how a folder
// is removed, what tags and bibliography become, and how an AI translation or summary is registered. tests/commands/test_fixtures.py checks the
// same file. After a rule changes: UPDATE_FIXTURES=1 node --test tests/libraryCommandFixtures.test.ts
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { lostTranslationPages, translationMapping, sourcePage } from '../src/adapters/desktop/ai/translationMapping.ts';
import { rewriteSummary, summaryImageNames } from '../src/adapters/desktop/ai/summaryMarkdown.ts';
import { BIBLIOGRAPHY_FIELDS, deleteLibraryItems, normalizeBibliographyField, removeLibraryFolder, resolveLibraryDeleteTargets,
  updateLibraryTags } from '../src/features/library/canonicalLibraryOperations.ts';
import { DocumentEditSession } from '../src/features/reader/edit/DocumentEditSession.ts';
import { TranslationPdfImportSession } from '../src/features/reader/translation/TranslationPdfImportSession.ts';
import { resourceHash } from '../src/runtime/edits/contentPublication.ts';
import type { DocumentSnapshot, LibraryItem, LibrarySnapshot, Page } from '../src/runtime/edits/contracts.ts';
import { DurableEditRepository } from '../src/runtime/edits/repository.ts';
import { EditMemoryDatabase } from './support/editMemoryDatabase.ts';

const file = new URL('../../tests/fixtures/library-commands.json', import.meta.url);
const id = (start: string, number = 1) => `${start}-0000-4000-8000-${String(number).padStart(12, '0')}`;
const LIBRARY = id('10000000'), DOCUMENT = id('20000000'), REVISION = id('30000000');

// --- delete targets and folder removal ---

const ML = id('f0000000', 1), SUB = id('f0000000', 2), OTHER = id('f0000000', 3);
const [PDF, SUMMARY, NOTEBOOK, FILE, GONE, NOTE, SECOND, HIDDEN, THIRD, TEMPLATE] =
  Array.from({ length: 10 }, (_, index) => id('a0000000', index + 1));
const item = (itemId: string, kind: LibraryItem['kind'], position: number, more: Partial<LibraryItem> = {}): LibraryItem =>
  ({ id: itemId, kind, title: `item ${itemId.slice(-2)}`, ownerId: null, folderId: null, position, tags: [], read: false, metadata: {},
    ...(kind === 'pdf' || kind === 'attachment' ? { resourceId: id('b0000000') } : {}), ...more });
const library: LibrarySnapshot = {
  kind: 'library', id: LIBRARY, version: REVISION,
  folders: [{ id: ML, title: 'ML', parentId: null, position: 0 }, { id: SUB, title: 'Sub', parentId: ML, position: 1 },
    { id: OTHER, title: 'Other', parentId: null, position: 5 }],
  items: [item(PDF, 'pdf', 1), item(SUMMARY, 'markdown', 0, { ownerId: PDF, metadata: { 'papeer.summary': 'v1' } }),
    item(NOTEBOOK, 'notebook', 1, { ownerId: PDF }), item(FILE, 'attachment', 2, { ownerId: PDF }),
    item(GONE, 'markdown', 3, { ownerId: PDF }), item(NOTE, 'markdown', 2), item(SECOND, 'pdf', 0, { folderId: ML }),
    item(HIDDEN, 'markdown', 1, { folderId: ML }), item(THIRD, 'pdf', 2, { folderId: ML }),
    item(TEMPLATE, 'markdown', 7, { metadata: { 'papeer.note-template': 'v1' }, title: 'template' })],
  links: [{ pdfId: PDF, noteId: NOTE }, { pdfId: SECOND, noteId: NOTE }],
  deletions: [{ id: id('d0000000', 1), itemIds: [GONE], observed: [{ targetId: GONE, heads: [REVISION] }], active: true },
    { id: id('d0000000', 2), itemIds: [HIDDEN], observed: [{ targetId: HIDDEN, heads: [REVISION] }], active: true }],
};

function deletion() {
  const cases = [[PDF], [NOTE], [SUMMARY], [SECOND, PDF], [FILE], [PDF, SUMMARY]].map(ids => {
    const targets = resolveLibraryDeleteTargets(library, ids, 'delete').deleteIds;
    const observed = Object.fromEntries(targets.filter(target => target !== FILE).map(target => [target, [REVISION]]));
    return { ids, targets, changes: deleteLibraryItems(library, { id: id('d0000000', 9), itemIds: ids, childNotes: 'delete', observed }) };
  });
  const folderRemoval = [ML, SUB, OTHER].map(folderId => ({ folderId, changes: removeLibraryFolder(library, folderId) }));
  return { library, deletionId: id('d0000000', 9), head: REVISION, cases, folderRemoval };
}

// --- tags and bibliography ---

/** The value, or null for one that is refused. */
const orNull = <T>(make: () => T) => { try { return make(); } catch { return null; } };

function itemEdits() {
  const current = ['A', 'B', ' C '], tagged = { ...library, items: [item(PDF, 'pdf', 1, { tags: current })] };
  const tags = (['add', 'remove', 'set'] as const).flatMap(mode =>
    [['B', 'D', 'D'], [' A\u3000'], ['a'], [' C '], ['A', 'B'], ['  '], ['x'.repeat(201)], ['\u{1F600}'.repeat(200)]].map(values => ({
      mode, tags: values, expected: orNull(() => {
        const [change] = updateLibraryTags(tagged, [PDF], mode === 'set'
          ? { mode: 'replace', tags: values, expectedTags: { [PDF]: current } } : { mode, tags: values });
        return change ? (change as { item: LibraryItem }).item.tags : current;
      }) })));
  const values = { author: ['  Lovelace, Ada ', '', 'x'.repeat(200), 'x'.repeat(201)], year: [' 2024 ', '24', '２０２４', '2024年'],
    venue: ['  IEEE   Transactions\ton  Control ', ' ', 'x'.repeat(301)],
    doi: ['https://doi.org/10.1000/xyz123.', 'doi: 10.1016/0021-9991(81)90145-5', '10.1000/a(b).)', '10.1000/abc def', 'doi:', 'abc'],
    arxiv_id: ['arXiv:2101.00001v2', 'https://arxiv.org/pdf/2101.00001v1.pdf', 'hep-th/9901001', '10.48550/arXiv.2101.00001',
      '２１０１.00001', '21.1', ' '] };
  const bibliography = BIBLIOGRAPHY_FIELDS.flatMap(field => values[field].map(value => (
    { field, value, expected: orNull(() => normalizeBibliographyField(field, value)) })));
  return { current, tags, bibliography };
}

// --- translation registration ---

const ORIGINAL = id('c0000000', 1), ELSEWHERE = id('c0000000', 2), PREVIOUS = id('c0000000', 3);
const bytes = (length: number) => Uint8Array.from({ length }, (_, index) => '%PDF'.charCodeAt(index % 4));
const files = new Map([[ORIGINAL, bytes(8)], [ELSEWHERE, bytes(9)], [PREVIOUS, bytes(10)]]);
const TRANSLATED = bytes(11);
const sizes = (length: number) => Array.from({ length: length === 9 ? 1 : 3 }, () => ({ widthPt: 300, heightPt: 400 }));
const sticky = { kind: 'sticky' as const, id: id('e0000000'), text: 'memo', quote: '', anchor: { x: 1, y: 1 }, color: null,
  metadata: { label: '', createdAt: null } };

async function translationCases() {
  const hashes = new Map<string, string>();
  for (const [resourceId, data] of files) hashes.set(resourceId, await resourceHash(data));
  const page = (pageId: string, resourceId: string | null, pdfPage = 1, annotations: Page['annotations'] = []): Page => ({
    id: pageId, backgroundRevision: REVISION, lifecycleVersion: REVISION, annotationVersion: REVISION, widthPt: 300, heightPt: 400,
    background: resourceId ? { kind: 'pdf', resourceId, sourceRevision: hashes.get(resourceId)!, pdfPage }
      : { kind: 'paper', spec: { template: 'blank', color: 'white' } }, annotations });
  const [first, paper, second, other, third] = Array.from({ length: 5 }, (_, index) => id('40000000', index + 1));
  const pages = [page(first, ORIGINAL, 1), page(paper, null), page(second, ORIGINAL, 2), page(other, ELSEWHERE), page(third, ORIGINAL, 3)];
  const translatedIds = [1, 2, 3].map(number => id('50000000', number));
  const existing = (originals: Page[], annotations: Page['annotations'] = []) => ({ revision: REVISION,
    pages: translatedIds.map((pageId, index) => page(pageId, PREVIOUS, index + 1, index === 0 ? annotations : [])),
    bindings: originals.map((original, index) => ({ original: { pageId: original.id, backgroundRevision: REVISION },
      candidates: [{ pageId: translatedIds[index], backgroundRevision: REVISION }] })) });
  const document = (more: Partial<DocumentSnapshot> = {}): DocumentSnapshot =>
    ({ kind: 'document', id: DOCUMENT, version: REVISION, pages, deletedPages: [], ...more });

  const cases = [
    { name: 'first', document: document(), translated: [1, 2] },
    { name: 'replace', document: document({ translation: existing([pages[0]]) }), translated: [1, 2] },
    { name: 'loses a page', document: document({ translation: existing([pages[0], pages[2]]) }), translated: [1] },
    { name: 'annotated', document: document({ translation: existing([pages[0]], [sticky]) }), translated: [1, 2] },
    { name: 'removed original', translated: [1],
      document: document({ pages: pages.filter(value => value.id !== second), deletedPages: [pages[2]],
        translation: existing([pages[0], pages[2]]) }) },
  ];
  return Promise.all(cases.map(async value => {
    const mapping = translationMapping(value.document.pages, ORIGINAL, value.translated, 3);
    const lostPages = lostTranslationPages(value.document, mapping);
    // The window's condition for leaving the registration to the user (DesktopAiControls).
    const needsConfirmation = !!(lostPages || value.document.translation?.pages.some(pageValue => pageValue.annotations.length));
    return { ...value, resourceId: ORIGINAL, count: 3, mapping, lostPages, needsConfirmation,
      registered: await registered(value.document, mapping) };
  }));
}

/** What TranslationPdfImportSession.submit makes of the mapping, without the new ids. */
async function registered(root: DocumentSnapshot, mapping: (string | null)[]) {
  const repository = new DurableEditRepository({ accountId: 'fixture', libraryId: LIBRARY, epoch: 'one' }, new EditMemoryDatabase(),
    { inspectPdf: async input => sizes(input.length) });
  for (const [resourceId, data] of files) {
    await repository.storeResource({ id: resourceId, sha256: await resourceHash(data), mediaType: 'application/pdf', bytes: data });
  }
  await repository.initialize(structuredClone(root));
  const document = new DocumentEditSession(repository, root.id);
  assert.equal(await document.refresh(), true);
  const session = new TranslationPdfImportSession({ repository, document, active: () => true, inputBlocked: () => false,
    makeId: () => crypto.randomUUID() });
  assert.equal(await session.stage(async () => TRANSLATED), true);
  mapping.forEach((pageId, index) => assert.equal(session.setMapping(index, pageId), true));
  assert.equal((await session.submit()).status, 'applied');
  const translation = document.getSnapshot().document!.translation!;
  return {
    pages: translation.pages.map(value => ({ widthPt: value.widthPt, heightPt: value.heightPt,
      pdfPage: value.background.kind === 'pdf' ? value.background.pdfPage : 0, annotations: value.annotations.length })),
    bindings: translation.bindings.map(binding => ({ original: binding.original,
      page: translation.pages.findIndex(value => value.id === binding.candidates[0].pageId) })),
  };
}

// --- summary registration ---

function summary() {
  const paperKey = 'ab'.repeat(16), other = 'cd'.repeat(16);
  const article = [
    '> 範囲 [p. 1]', '', `## 手法 [p.1](papeer://${paperKey}/1)`, '',
    `本文[1](papeer://${paperKey}/1)、[式_(1)* #2 $x$](papeer://${paperKey}/2)、[別の論文](papeer://${other}/1)、`
    + `[無いページ](papeer://${paperKey}/9) [残り](papeer://${paperKey}/abc) [3, 4] [p.2 & &amp;](papeer://${paperKey}/2)`,
    `[> 引用](papeer://${paperKey}/1) [12. 項目](papeer://${paperKey}/1)`,
    '![図 p.1](media/fig1.png)', '![表](./media/table-2.png) ![再掲](media/fig1.png)', '![無い](media/missing.png)',
  ].join('\n');
  const images = { 'fig1.png': { resourceId: id('60000000', 1), sha256: '1'.repeat(64) },
    'table-2.png': { resourceId: id('60000000', 2), sha256: '2'.repeat(64) } };
  const citations = Object.fromEntries([1, 2].map(number => [String(number), { libraryId: LIBRARY, documentId: DOCUMENT,
    pageId: id('40000000', number), backgroundRevision: REVISION, surface: 'original' as const }]));
  const expected = rewriteSummary(article, { paperKey, images: new Map(Object.entries(images)),
    citation: page => citations[String(page)] ?? null });
  return { article, paperKey, images, citations, imageNames: summaryImageNames(article), expected };
}

test('the rules shared with the CLI match the fixture', async () => {
  const value = JSON.parse(JSON.stringify({
    comment: 'Made by frontend/tests/libraryCommandFixtures.test.ts and checked by it and tests/commands/test_fixtures.py.',
    deletion: deletion(), itemEdits: itemEdits(), translation: await translationCases(), summary: summary(),
  }));
  if (process.env.UPDATE_FIXTURES) writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`);
  assert.deepEqual(value, JSON.parse(readFileSync(file, 'utf8')));
  // The original page is found by its PDF page, not by its place in the document.
  const [first] = value.translation;
  assert.equal(sourcePage(first.document.pages, ORIGINAL, 2)!.id, first.mapping[1]);
});
