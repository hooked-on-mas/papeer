import type { PageQueuePort } from '../../features/reader/edit/pageQueue.ts';
import type { EditScope } from '../../runtime/edits/ports.ts';

/** A short, synchronous backup survives termination while the repository is busy. */
export function createPageQueue(scope: EditScope, sync: <T>(action: () => T) => T, storage?: Storage): PageQueuePort {
  const prefix = 'papeer.page-queue.v1:' + JSON.stringify([scope.accountId, scope.libraryId, scope.epoch]) + ':';
  const local = () => storage ?? globalThis.localStorage;
  return {
    scope: Object.freeze({ ...scope }),
    targets: () => sync(() => {
      const store = local(), targets: string[] = [];
      if (store) for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key?.startsWith(prefix)) targets.push(key.slice(prefix.length));
      }
      return targets;
    }),
    read: id => sync(() => {
      const raw = local()?.getItem(prefix + id);
      return raw == null ? undefined : JSON.parse(raw);
    }),
    write: (id, writes) => sync(() => local().setItem(prefix + id, JSON.stringify(writes))),
    remove: id => sync(() => local().removeItem(prefix + id)),
  };
}
