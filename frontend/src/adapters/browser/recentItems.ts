import type { EditScope } from '../../runtime/edits/ports.ts';
import type { RecentItemsPort } from '../../features/workspace/home/recentItems.ts';

/** What was opened last in this library on this device. Never synced. */
export class BrowserRecentItems implements RecentItemsPort {
  readonly scope: Readonly<EditScope>;
  private readonly key: string;
  private readonly storage?: Pick<Storage, 'getItem' | 'setItem'>;
  constructor(scope: EditScope, storage?: Pick<Storage, 'getItem' | 'setItem'>) {
    this.scope = Object.freeze({ ...scope }); this.storage = storage;
    this.key = `paper-desk.recent.v1:${JSON.stringify([scope.accountId, scope.libraryId, scope.epoch])}`;
  }
  read(): unknown {
    const raw = (this.storage ?? globalThis.localStorage).getItem(this.key);
    return raw === null ? null : JSON.parse(raw);
  }
  write(ids: readonly string[]): void {
    (this.storage ?? globalThis.localStorage).setItem(this.key, JSON.stringify(ids));
  }
}
