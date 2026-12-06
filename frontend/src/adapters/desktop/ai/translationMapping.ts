import type { DocumentSnapshot, Page } from '../../../runtime/edits/contracts.ts';

export const sourcePage = (pages: readonly Page[], resourceId: string, pdfPage: number) =>
  pages.find(page => page.background.kind === 'pdf' && page.background.resourceId === resourceId && page.background.pdfPage === pdfPage);

/** For each page of the translated PDF (the same page count as the original): the original page it belongs to. */
export const translationMapping = (pages: readonly Page[], resourceId: string, translated: readonly number[], count: number) =>
  Array.from({ length: count }, (_, index) => translated.includes(index + 1) ? sourcePage(pages, resourceId, index + 1)?.id ?? null : null);

/** How many original pages have a translation now but would have none after registering this mapping. */
export const lostTranslationPages = (document: DocumentSnapshot | null, mapping: readonly (string | null)[]) =>
  new Set(document?.translation?.bindings.map(binding => binding.original.pageId)
    .filter(id => !mapping.includes(id) && document.pages.some(page => page.id === id))).size;
