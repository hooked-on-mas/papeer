/** 縦に続けて表示: which pages stand in the stack of each side. Kept apart from React so that the rules can be tested. */
import type { Page } from '../../../runtime/edits/contracts.ts';
import type { ReaderDisplay, ReaderSurface } from '../readerSurfaceModel.ts';
import type { StackEntry } from './stackLayout.ts';

/** `id` names the row to the reader; `page` is what is shown in it on this side, and `beside` on the other. */
export type PageStackEntry = { id: string; page: Page | null; beside?: Page | null;
  /** What to say in the row of a page that this side does not have. */
  missing?: string };
export type StackRow = { id: string; original: Page | null; translated: Page | null; missing?: string };
export type StackedPages = Record<ReaderSurface, readonly PageStackEntry[] | null>;

/** One pane draws the pages of one PDF, or paper. */
function ofOneFile(pages: readonly Page[]): boolean {
  const first = pages[0]?.background;
  return !!first && pages.every(({ background }) => background.kind === 'paper' ? first.kind === 'paper'
    : first.kind === 'pdf' && background.resourceId === first.resourceId && background.sourceRevision === first.sourceRevision);
}

/**
 * The entries of each side that is shown, or null where the document has to be shown a page at a time. One side alone
 * leaves out the pages it does not have; in 左右 both sides have every row, so that the same pages stand side by side.
 */
export function stackedPages(rows: readonly StackRow[], display: ReaderDisplay): StackedPages | null {
  const own = (surface: ReaderSurface) => rows.flatMap(row => row[surface] ?? []);
  if (display !== 'split') {
    if (!ofOneFile(own(display))) return null;
    const entries = rows.flatMap(row => row[display] ? [{ id: row.id, page: row[display] }] : []);
    return { original: null, translated: null, [display]: entries };
  }
  for (const pages of [own('original'), own('translated')]) if (!ofOneFile(pages) || pages[0].background.kind !== 'pdf') return null;
  const side = (surface: ReaderSurface, other: ReaderSurface) => rows.flatMap(row => row[surface] || row[other]
    ? [{ id: row.id, page: row[surface], beside: row[other], ...(row[surface] ? {} : { missing: row.missing }) }] : []);
  return { original: side('original', 'translated'), translated: side('translated', 'original') };
}

/** The sizes to lay the stack out by: a page that is not there keeps the room of the one beside it. */
export function stackSizes(entries: readonly PageStackEntry[]): StackEntry[] {
  return entries.flatMap(({ id, page, beside }) => {
    const own = page ?? beside;
    return own ? [{ id, widthPt: own.widthPt, heightPt: own.heightPt,
      ...(beside ? { beside: { widthPt: beside.widthPt, heightPt: beside.heightPt } } : {}) }] : [];
  });
}

/** The nearest row that has a page on its own side: what the pane holds ready while the page being read is not there. */
export function nearestPage(entries: readonly PageStackEntry[], id: string): { id: string; page: Page } | null {
  const at = entries.findIndex(entry => entry.id === id);
  let found: { id: string; page: Page } | null = null, distance = Infinity;
  entries.forEach((entry, index) => {
    if (entry.page && Math.abs(index - at) < distance) { found = { id: entry.id, page: entry.page }; distance = Math.abs(index - at); }
  });
  return found;
}
