import type { LibraryItem, LibrarySnapshot } from '../../../runtime/edits/contracts';
import { isNoteTemplate } from '../../../runtime/markdown/noteTemplates.ts';
import { isSummary, newestSummary } from '../../../runtime/markdown/summaries.ts';

type RelatedItem = Pick<LibraryItem, 'id' | 'kind' | 'title'>;
export type RelatedContent = { status: 'unavailable' } | { status: 'ready'; ownerId: string; owner: RelatedItem;
  /** The reader's own notes and the attached files; a generated summary is not among them. */
  items: ReadonlyArray<RelatedItem>;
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
  const newest = newestSummary(rows, ownerId);
  return { status: 'ready', ownerId, owner: { id, kind, title },
    items: rows.filter(item => !isSummary(item)).map(item => ({ id: item.id, kind: item.kind, title: item.title })),
    ...(newest ? { summaryId: newest.id } : {}) };
}
