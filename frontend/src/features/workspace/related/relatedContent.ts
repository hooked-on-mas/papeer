import type { LibraryItem, LibrarySnapshot } from '../../../runtime/edits/contracts';
import { isNoteTemplate } from '../../../runtime/markdown/noteTemplates.ts';

type RelatedItem = Pick<LibraryItem, 'id' | 'kind' | 'title'> & { summary?: true };
export type RelatedContent = { status: 'unavailable' } | { status: 'ready'; ownerId: string; owner: RelatedItem; items: ReadonlyArray<RelatedItem>;
  /** The newest generated summary of the owner, shown beside its body. */
  summaryId?: string };
/** Read only the explicitly accepted catalog; never infer a relation from titles. */
export function projectRelatedContent(snapshot: LibrarySnapshot | null | undefined, currentId: string | null): RelatedContent {
  if (!snapshot || !currentId) return { status: 'unavailable' };
  const deleted = new Set(snapshot.deletions.filter(item => item.active).flatMap(item => item.itemIds));
  const available = snapshot.items.filter(item => !deleted.has(item.id) && !isNoteTemplate(item));
  const current = available.filter(item => item.id === currentId);
  if (current.length !== 1) return { status: 'unavailable' };
  const ownerId = current[0].ownerId ?? currentId;
  const owners = available.filter(item => item.id === ownerId && item.ownerId === null);
  if (owners.length !== 1) return { status: 'unavailable' };
  const rows = available.filter(item => item.ownerId === ownerId && ['markdown', 'notebook', 'attachment'].includes(item.kind));
  if (new Set(rows.map(item => item.id)).size !== rows.length) return { status: 'unavailable' };
  const { id, kind, title } = owners[0];
  const isSummary = (item: LibraryItem) => item.kind === 'markdown' && item.metadata['papeer.summary'] === 'v1';
  const newest = rows.filter(isSummary).sort((a, b) => b.position - a.position)[0];
  return { status: 'ready', ownerId, owner: { id, kind, title },
    items: rows.map(item => ({ id: item.id, kind: item.kind, title: item.title, ...(isSummary(item) ? { summary: true as const } : {}) })),
    ...(newest ? { summaryId: newest.id } : {}) };
}
