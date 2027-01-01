import type { LibraryItem } from '../edits/contracts.ts';

/** A generated summary of a paper. It is stored as a Markdown item the paper owns, but it is no note of the reader's. */
export const SUMMARY_METADATA_KEY = 'papeer.summary';
export const SUMMARY_METADATA_VALUE = 'v1';

export function isSummary(item: Pick<LibraryItem, 'kind' | 'metadata'>): boolean {
  return item.kind === 'markdown' && item.metadata[SUMMARY_METADATA_KEY] === SUMMARY_METADATA_VALUE;
}
