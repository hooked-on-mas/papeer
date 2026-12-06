import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rewriteSummary, summaryImageNames } from '../../../src/adapters/desktop/ai/summaryMarkdown.ts';
import { lostTranslationPages, translationMapping } from '../../../src/adapters/desktop/ai/translationMapping.ts';
import { analyzeMarkdownImages } from '../../../src/runtime/markdown/markdownImages.ts';
import { parseMarkdownCitationUri } from '../../../src/runtime/markdown/markdownCitations.ts';
import type { DocumentSnapshot, Page } from '../../../src/runtime/edits/contracts.ts';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const page = (n: number, resourceId: string, pdfPage: number) => ({ id: uuid(n), background: { kind: 'pdf', resourceId, sourceRevision: 'x', pdfPage } }) as Page;

test('only translated pages are mapped, to the original page of the same source', () => {
  const pages = [page(1, 'source', 1), page(2, 'inserted', 2), page(3, 'source', 2)];
  assert.deepEqual(translationMapping(pages, 'source', [2], 3), [null, uuid(3), null]);
});

test('registering counts the translated pages it would drop', () => {
  const document = { pages: [page(1, 'source', 1), page(2, 'source', 2)],
    translation: { bindings: [{ original: { pageId: uuid(1) } }, { original: { pageId: uuid(2) } }] } } as unknown as DocumentSnapshot;
  assert.equal(lostTranslationPages(document, [null, uuid(2)]), 1);
  assert.equal(lostTranslationPages(document, [uuid(1), uuid(2)]), 0);
});

test('the summary gets library images and citations to its own paper; other links become text', () => {
  const key = 'a'.repeat(32), other = 'b'.repeat(32), sha = 'c'.repeat(64);
  const article = `![図 p.2](media/figure-1.png) [p.2](papeer://${key}/2) [p.9](papeer://${key}/9) [他](papeer://${other}/1)`;
  assert.deepEqual(summaryImageNames(article), ['figure-1.png']);
  const content = rewriteSummary(article, { paperKey: key, images: new Map([['figure-1.png', { resourceId: uuid(5), sha256: sha }]]),
    citation: n => n === 2 ? { libraryId: uuid(1), documentId: uuid(2), pageId: uuid(3), backgroundRevision: uuid(4), surface: 'original' } : null });
  assert.deepEqual(analyzeMarkdownImages(content), { imageResources: [{ resourceId: uuid(5), sha256: sha }], problems: [] });
  const uri = /\[p\.2\]\((papeer:\/\/citation\/[^)]+)\)/.exec(content);
  assert.equal(uri && parseMarkdownCitationUri(uri[1])?.pageId, uuid(3));
  assert.ok(content.endsWith(' p.9 他'), content);
});
