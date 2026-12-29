import type { Snapshot } from './contracts.ts';
import type { ContentRepository } from './ports.ts';
import { EditGraph } from './editGraph.ts';

/** What an item reads as now. Shared by all who ask, so nobody may change it. `snapshots` has one for each head, in the order of the heads. */
export type DocumentHeads = {
  readonly libraryId: string; readonly root: Snapshot; readonly heads: readonly string[]; readonly waiting: readonly string[];
  readonly snapshots: readonly (Snapshot | undefined)[];
};
const kept = new WeakMap<object, Map<string, { stamp: string; value: DocumentHeads }>>();

/**
 * For lists over the whole library, which look again every few seconds. Asks once what has changed; an item that has not is given
 * as it was read before, the very same object. Where the repository cannot tell, each one is read.
 */
export async function openDocumentHeads(repository: Pick<ContentRepository, 'read' | 'contentStamps'>, signal?: AbortSignal): Promise<(id: string) => Promise<DocumentHeads>> {
  // Asked before anything is read: a change in between is read already, and read once more the next time.
  const stamps = await repository.contentStamps?.().catch(() => undefined);
  let known = kept.get(repository); if (!known) kept.set(repository, known = new Map());
  const items = known;
  return async id => {
    const stamp = stamps?.[id], last = items.get(id);
    if (stamp !== undefined && last?.stamp === stamp) return last.value;
    const read = await repository.read(id);
    // Input can resume during the asynchronous read. Avoid rebuilding a graph after a cancelled scan.
    signal?.throwIfAborted();
    const graph = new EditGraph(read.checkpoint);
    const value: DocumentHeads = { libraryId: read.checkpoint.libraryId, root: read.checkpoint.root, heads: read.heads, waiting: read.waiting,
      snapshots: read.heads.map(head => graph.peek(head)) };
    if (stamp !== undefined) items.set(id, { stamp, value }); else items.delete(id);
    return value;
  };
}
