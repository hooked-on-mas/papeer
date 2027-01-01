import type { LibraryItem } from '../edits/contracts.ts';

/** A generated summary of a paper. It is stored as a Markdown item the paper owns, but it is no note of the reader's. */
export const SUMMARY_METADATA_KEY = 'papeer.summary';
export const SUMMARY_METADATA_VALUE = 'v1';

export const SUMMARY_TITLE = '要約';

/** What a summary is called where its paper is not in view; its own title is the same for every paper. */
export const summaryLabel = (paperTitle: string) => `${paperTitle} の要約`;

export function isSummary(item: Pick<LibraryItem, 'kind' | 'metadata'>): boolean {
  return item.kind === 'markdown' && item.metadata[SUMMARY_METADATA_KEY] === SUMMARY_METADATA_VALUE;
}

/** The one that is shown as the paper's summary; an earlier one is there only after it was restored. */
export function newestSummary<T extends Pick<LibraryItem, 'kind' | 'metadata' | 'ownerId' | 'position'>>(items: readonly T[], ownerId: string): T | undefined {
  return items.filter(item => item.ownerId === ownerId && isSummary(item)).sort((a, b) => b.position - a.position)[0];
}
