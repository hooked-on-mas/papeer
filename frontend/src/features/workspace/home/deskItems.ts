import type { LibraryItem } from '../../../runtime/edits/contracts';
import type { ReadingMark, ReadingShelf } from '../../reader/navigation/readingShelf';

export type DeskItem = Pick<LibraryItem, 'id' | 'kind' | 'title' | 'read' | 'metadata' | 'tags'>;

export function latestReading(items: readonly LibraryItem[], shelf?: Pick<ReadingShelf, 'elsewhere'>) {
  let latest: { item: DeskItem; mark: ReadingMark } | undefined;
  if (shelf) for (const item of items) {
    if (item.kind !== 'pdf' && item.kind !== 'notebook') continue;
    const mark = shelf.elsewhere(item.id);
    if (mark && (!latest || mark.time > latest.mark.time)) latest = { item, mark };
  }
  return latest;
}

/**
 * What lies on the desk: the papers and notes opened last.
 * Attached notes and files stay with their paper, so opening one counts as having opened the paper.
 */
export function deskItems(items: readonly LibraryItem[], recentIds: readonly string[], limit = 6): DeskItem[] {
  const byId = new Map(items.map(item => [item.id, item]));
  const recent: DeskItem[] = [], shown = new Set<string>();
  for (const id of recentIds) {
    const opened = byId.get(id), item = opened?.ownerId ? byId.get(opened.ownerId) : opened;
    if (!item || item.ownerId || shown.has(item.id)) continue;
    shown.add(item.id); recent.push(item);
    if (recent.length >= limit) break;
  }
  return recent;
}

/** A paper's reading state. Only 既読 is stored; a paper opened before and not marked read is being read. Notes have none. */
export function readingState(item: Pick<DeskItem, 'kind' | 'read'>, started: boolean): '未読' | '読みかけ' | '既読' | '' {
  return item.kind !== 'pdf' ? '' : item.read ? '既読' : started ? '読みかけ' : '未読';
}

/** The running head of a paper: where and when it appeared. */
export function deskRunningHead(item: Pick<DeskItem, 'kind' | 'metadata'>): string {
  if (item.kind === 'markdown') return 'ノート';
  if (item.kind === 'notebook') return '手書きノート';
  return [item.metadata.venue, item.metadata.year].filter(value => typeof value === 'string' && value.trim()).join('  ');
}
