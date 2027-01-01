import { useMemo, useSyncExternalStore } from 'react';
import type { DocumentLibraryBinding } from '../reader/DocumentLibraryBinding';
import type { LibraryItem } from '../../runtime/edits/contracts';
import { isSummary } from '../../runtime/markdown/summaries';

/** Metadata may change while an editor holds a draft; updating the title must not reload that editor. */
export function useLibraryItemTitle(binding: DocumentLibraryBinding, fallback: string): string {
  const library = useMemo(() => binding.sessions.getLibrary(), [binding.sessions]);
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const current = binding.catalogVersion ? state.selectedVersion === binding.catalogVersion : state.heads.length === 1;
  return current ? state.items.find(item => item.id === binding.documentId)?.title ?? fallback : fallback;
}

/** The paper a generated summary belongs to, whose title it is shown under; null for any other item. */
export function summaryPaperTitle(items: readonly LibraryItem[], item: LibraryItem): string | null {
  return isSummary(item) ? items.find(value => value.id === item.ownerId)?.title ?? item.title : null;
}
export function useSummaryPaperTitle(binding: DocumentLibraryBinding, fallback: string | null): string | null {
  const library = useMemo(() => binding.sessions.getLibrary(), [binding.sessions]);
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const item = state.items.find(value => value.id === binding.documentId);
  return item ? summaryPaperTitle(state.items, item) : fallback;
}

/**
 * Renames the open item through the library, or undefined while that is impossible (not ready, a conflict, another
 * catalog version, a deleted item). Busy/pending is checked when the rename is attempted, so an edit in progress
 * keeps its controls while its own save is running.
 */
export function useLibraryItemRename(binding: DocumentLibraryBinding): ((title: string) => Promise<boolean>) | undefined {
  const library = useMemo(() => binding.sessions.getLibrary(), [binding.sessions]);
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const { documentId } = binding;
  const current = state.ready && state.heads.length === 1 && (binding.catalogVersion ? state.selectedVersion === binding.catalogVersion : true);
  const exists = current && state.items.some(item => item.id === documentId)
    && !state.deletions.some(record => record.active && record.itemIds.includes(documentId));
  return useMemo(() => !exists ? undefined : async (title: string) => {
    const now = library.getSnapshot(), item = now.items.find(value => value.id === documentId);
    if (!item || !now.ready || now.busy || now.pendingId || now.heads.length !== 1) return false;
    return library.rename(documentId, title, item.title);
  }, [exists, library, documentId]);
}

export function useLibraryItemDeleted(binding: DocumentLibraryBinding, fallback = false): boolean {
  const library = useMemo(() => binding.sessions.getLibrary(), [binding.sessions]);
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const current = state.ready && (binding.catalogVersion ? state.selectedVersion === binding.catalogVersion : state.heads.length === 1);
  return current ? state.deletions.some(record => record.active && record.itemIds.includes(binding.documentId)) : fallback;
}
