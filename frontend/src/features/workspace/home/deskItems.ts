import type { LibraryItem } from '../../../runtime/edits/contracts';

export type DeskItem = Pick<LibraryItem, 'id' | 'kind' | 'title' | 'read' | 'metadata' | 'tags'>;
export type DeskItems = { recent: DeskItem[]; unread: DeskItem[]; unreadCount: number };

/**
 * What lies on the desk: the papers and notes opened last, then the papers not read yet that are not already among them.
 * Attached notes and files stay with their paper, so opening one counts as having opened the paper.
 */
export function deskItems(items: readonly LibraryItem[], recentIds: readonly string[], limits = { recent: 6, unread: 12 }): DeskItems {
  const byId = new Map(items.map(item => [item.id, item]));
  const recent: DeskItem[] = [], shown = new Set<string>();
  for (const id of recentIds) {
    const opened = byId.get(id), item = opened?.ownerId ? byId.get(opened.ownerId) : opened;
    if (!item || item.ownerId || shown.has(item.id)) continue;
    shown.add(item.id); recent.push(item);
    if (recent.length >= limits.recent) break;
  }
  const waiting = items.filter(item => item.kind === 'pdf' && !item.ownerId && !item.read);
  return { recent, unread: waiting.filter(item => !shown.has(item.id)).slice(0, limits.unread), unreadCount: waiting.length };
}

/** The running head of a paper: where and when it appeared. */
export function deskRunningHead(item: Pick<DeskItem, 'kind' | 'metadata'>): string {
  if (item.kind === 'markdown') return 'ノート';
  if (item.kind === 'notebook') return '手書きノート';
  return [item.metadata.venue, item.metadata.year].filter(value => typeof value === 'string' && value.trim()).join('  ');
}
