import type { LibraryItem } from '../../../runtime/edits/contracts.ts';
import type { ContentRepository } from '../../../runtime/edits/ports.ts';
import { EditGraph } from '../../../runtime/edits/editGraph.ts';
import { snapshotResourceIds } from '../../../runtime/edits/contentPublication.ts';

type Item = Pick<LibraryItem, 'id' | 'kind' | 'ownerId' | 'resourceId'>;

/** The order in which files come by themselves: what was opened last, then the papers as listed, then what belongs to them. */
export function arrivalOrder(items: readonly Item[], recentIds: readonly string[]): string[] {
  const byId = new Map(items.map(item => [item.id, item])), papers = items.filter(item => item.kind === 'pdf'), rest = items.filter(item => item.kind !== 'pdf');
  const ordered = [...recentIds.flatMap(id => byId.get(id) ?? []), ...papers, ...rest];
  return [...new Set(ordered.flatMap(item => item.resourceId ? [item.resourceId] : []))];
}

/** Every file of these items: the originals first, then their attachments, then what their pages and notes show (translations, pictures). */
export async function itemFiles(repository: Pick<ContentRepository, 'read'>, ids: readonly string[], items: readonly Item[]): Promise<string[]> {
  const chosen = new Set(ids), own = items.filter(item => chosen.has(item.id)), theirs = items.filter(item => item.ownerId && chosen.has(item.ownerId) && !chosen.has(item.id));
  const files = [...own, ...theirs].flatMap(item => item.resourceId ? [item.resourceId] : []);
  for (const item of [...own, ...theirs]) {
    if (item.kind === 'attachment') continue;
    try {
      const { checkpoint, heads } = await repository.read(item.id), graph = new EditGraph(checkpoint);
      for (const head of heads) { const snapshot = graph.snapshot(head); if (snapshot) files.push(...snapshotResourceIds(snapshot)); }
    } catch { /* Its original and attachments still come first. */ }
  }
  return [...new Set(files)];
}
