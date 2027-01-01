import type { LibraryItem, LibrarySnapshot } from '../../../runtime/edits/contracts.ts';
import { deletedItemIds } from '../../../runtime/edits/editModel.ts';
import { isNoteTemplate } from '../../../runtime/markdown/noteTemplates.ts';
import { isSummary } from '../../../runtime/markdown/summaries.ts';

/** How a note stands to the paper a quote is from: attached or linked to it, already citing it, in its folder, or none of these. */
export type AppendNearness = 'own' | 'cited' | 'folder' | 'other';
export type AppendDestination = { id: string; title: string; ownerId: string | null; near: AppendNearness;
  /** What tells notes of the same name apart: the paper it belongs to, or its folder. */
  detail: string };
export const APPEND_NEARNESS: readonly AppendNearness[] = ['own', 'cited', 'folder', 'other'];

/** The reader's own live Markdown notes: neither generated summaries nor templates. */
export function appendNotes(library: LibrarySnapshot): LibraryItem[] {
  const deleted = deletedItemIds(library);
  return library.items.filter(item => item.kind === 'markdown' && !isSummary(item) && !isNoteTemplate(item) && !deleted.has(item.id));
}

/** The notes a quote can be added to, those nearest to its paper first. */
export function appendDestinations(library: LibrarySnapshot, sourceIds: readonly string[], cited: ReadonlySet<string> = new Set()): AppendDestination[] {
  const items = new Map(library.items.map(item => [item.id, item])), folders = new Map(library.folders.map(folder => [folder.id, folder]));
  /** From the top folder down to the one given. */
  const path = (id: string | null) => {
    const ids: string[] = [];
    while (id && folders.has(id) && !ids.includes(id)) { ids.unshift(id); id = folders.get(id)!.parentId; }
    return ids;
  };
  const sources = new Set(sourceIds), linked = new Set(library.links.filter(link => sources.has(link.pdfId)).map(link => link.noteId));
  const papers = sourceIds.flatMap(id => items.get(id) ?? []), paperPaths = papers.map(paper => path(paper.folderId));
  const tags = new Set(papers.flatMap(paper => paper.tags));
  return appendNotes(library).map(note => {
    const owner = note.ownerId ? items.get(note.ownerId) : undefined, place = owner ?? note, folder = path(place.folderId);
    const near: AppendNearness = note.ownerId && sources.has(note.ownerId) || linked.has(note.id) ? 'own' : cited.has(note.id) ? 'cited'
      : place.folderId && papers.some(paper => paper.folderId === place.folderId) ? 'folder' : 'other';
    const shared = Math.max(0, ...paperPaths.map(other => { const end = folder.findIndex((id, index) => id !== other[index]); return end < 0 ? folder.length : end; }));
    const folderName = folder.map(id => folders.get(id)!.title).join(' / ');
    return { shared, tags: new Set([...note.tags, ...place.tags].filter(tag => tags.has(tag))).size,
      note: { id: note.id, title: note.title, ownerId: note.ownerId, near,
        detail: owner ? sources.has(owner.id) && sources.size === 1 ? '' : owner.title : folderName } };
  }).sort((a, b) => APPEND_NEARNESS.indexOf(a.note.near) - APPEND_NEARNESS.indexOf(b.note.near) || b.shared - a.shared || b.tags - a.tags
    || a.note.title.localeCompare(b.note.title, 'ja', { numeric: true }) || (a.note.id < b.note.id ? -1 : 1)).map(value => value.note);
}

/** The one note that is plainly meant: the last destination, else the only one attached to the paper, linked to it, or citing it. */
export function suggestedDestination(notes: readonly AppendDestination[], lastId?: string | null, sourceId?: string): string {
  if (lastId && notes.some(note => note.id === lastId)) return lastId;
  const own = notes.filter(note => note.near === 'own'), attached = own.filter(note => note.ownerId === sourceId);
  const nearest = [attached, own, notes.filter(note => note.near === 'cited')].find(group => group.length > 0);
  return nearest?.length === 1 ? nearest[0].id : '';
}
