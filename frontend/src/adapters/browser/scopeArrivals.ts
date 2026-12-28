import type { ContentRepository, EditScope } from '../../runtime/edits/ports.ts';
import { FileArrivals, isResourceBytesMissing, type ArrivalsPreference } from '../../runtime/edits/fileArrivals.ts';

/** Whether this device receives files only when they are opened. Never synced: a tablet may be short of space, a PC not. */
export class BrowserArrivalsPreference implements ArrivalsPreference {
  private readonly key: string;
  private readonly storage?: Pick<Storage, 'getItem' | 'setItem'>;
  constructor(scope: EditScope, storage?: Pick<Storage, 'getItem' | 'setItem'>) {
    this.storage = storage; this.key = `paper-desk.files-on-demand.v1:${JSON.stringify([scope.accountId, scope.libraryId, scope.epoch])}`;
  }
  read(): boolean { return (this.storage ?? globalThis.localStorage).getItem(this.key) === 'true'; }
  write(paused: boolean): void { (this.storage ?? globalThis.localStorage).setItem(this.key, String(paused)); }
}

const known = new WeakMap<object, Map<string, FileArrivals>>();
/** One per scope of a host, shared by the screens that read files and each login's sync that receives them. */
export function scopeArrivals(host: object, scope: EditScope): FileArrivals {
  const key = JSON.stringify([scope.accountId, scope.libraryId, scope.epoch]), scopes = known.get(host) ?? new Map<string, FileArrivals>();
  known.set(host, scopes);
  let arrivals = scopes.get(key); if (!arrivals) { arrivals = new FileArrivals(new BrowserArrivalsPreference(scope)); scopes.set(key, arrivals); }
  return arrivals;
}

/** The repository for screens: reading a file that is still to arrive asks for it first in line and waits. */
export function withArrivals(repository: ContentRepository, arrivals: FileArrivals): ContentRepository {
  return Object.freeze({ ...repository, arrivals, readResource: async (id: string, options?: { wait?: boolean }) => {
    try { return await repository.readResource(id); }
    catch (error) {
      if (!isResourceBytesMissing(error) || options?.wait === false) throw error;
      await arrivals.want(id); return repository.readResource(id);
    }
  } });
}
