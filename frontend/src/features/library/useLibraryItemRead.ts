import { useMemo, useSyncExternalStore } from 'react';
import type { DocumentLibraryBinding } from '../reader/DocumentLibraryBinding';

/** The open paper's reading state, or undefined where it has none (a note, an attached file) or it cannot be changed now. */
export function useLibraryItemRead(binding: DocumentLibraryBinding): { read: boolean; setRead(read: boolean): Promise<boolean> } | undefined {
  const library = useMemo(() => binding.sessions.getLibrary(), [binding.sessions]);
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const { documentId, catalogVersion } = binding;
  const current = state.ready && state.heads.length === 1 && (catalogVersion ? state.selectedVersion === catalogVersion : true)
    && !state.deletions.some(record => record.active && record.itemIds.includes(documentId));
  const item = current ? state.items.find(value => value.id === documentId) : undefined;
  const read = item?.kind === 'pdf' && !item.ownerId ? item.read : undefined;
  return useMemo(() => read === undefined ? undefined : { read, setRead: async value => {
    const now = library.getSnapshot();
    if (!now.ready || now.busy || now.pendingId || now.heads.length !== 1) return false;
    return library.setRead([documentId], value);
  } }, [read, library, documentId]);
}
