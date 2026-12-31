import { assertResourceMetadata } from '../../../runtime/edits/contentPublication.ts';
import type { EditScope } from '../../../runtime/edits/ports.ts';
import type { ReceivedDriveFile, ReceivedDriveFiles } from '../../drive/editTransfer.ts';
import { canonicalHostTransaction } from '../canonicalHostTransaction.ts';
import { disposableDatabase } from '../disposableDatabase.ts';
import type { HostOperation, LocalHostAuthority } from '../localHostAuthority.ts';

export type StoredIds = { edits: ReadonlySet<string>; resources: ReadonlySet<string> };

/** What this scope has stored, by id. Reads keys only. */
export function readStoredIds(authority: LocalHostAuthority, operation: HostOperation, scope: EditScope): Promise<StoredIds> {
  const namespace = JSON.stringify([scope.accountId, scope.libraryId, scope.epoch]);
  return canonicalHostTransaction<StoredIds>(authority, operation, ['edits', 'resources'], 'readonly', (tx, _tuple, finish) => {
    const keys = (['edits', 'resources'] as const).map(name => tx.objectStore(name).index('scope').getAllKeys(namespace));
    const ids = (request: IDBRequest<IDBValidKey[]>) => new Set(request.result.map(key => String((JSON.parse(String(key)) as unknown[])[1])));
    let pending = keys.length;
    const ready = () => { if (!--pending) finish({ edits: ids(keys[0]), resources: ids(keys[1]) }); };
    keys.forEach(request => { request.onsuccess = ready; });
  });
}

const received = (id: string, value: unknown): ReceivedDriveFile | undefined => {
  const row = value as ReceivedDriveFile | undefined;
  if (!row || row.id !== id || typeof row.version !== 'string' || !/^[0-9a-f]{64}$/.test(row.digest)) return undefined;
  if (row.kind === 'edit-record') return typeof row.batchId === 'string' ? row : undefined;
  if (row.kind !== 'resource' || typeof row.blobId !== 'string') return undefined;
  try { assertResourceMetadata(row.metadata); return row; } catch { return undefined; }
};

/**
 * The Drive files whose contents this browser has stored, kept beside the library and never instead of it: a row counts only
 * while the library really holds what the file carried (`stored`). `owner` names the copy: its scope, folder and device peer.
 */
export function createReceivedDriveFiles(owner: readonly string[], stored: () => Promise<StoredIds>,
  open = disposableDatabase('papeer.drive-received.v1', 'files')): ReceivedDriveFiles {
  const key = (id: string) => JSON.stringify([...owner, id]), prefix = JSON.stringify(owner).slice(0, -1) + ',';
  return {
    async load() {
      const db = await open(), rows = await new Promise<ReceivedDriveFile[]>((resolve, reject) => {
        const files = db.transaction('files').objectStore('files'), range = IDBKeyRange.bound(prefix, prefix + '\uffff');
        const keys = files.getAllKeys(range), values = files.getAll(range);
        keys.onerror = () => reject(keys.error); values.onerror = () => reject(values.error);
        values.onsuccess = () => resolve(keys.result.flatMap((saved, index) =>
          received(String((JSON.parse(String(saved)) as unknown[])[owner.length]), values.result[index]) ?? []));
      });
      if (!rows.length) return rows;
      const ids = await stored();
      return rows.filter(row => row.kind === 'resource' ? ids.resources.has(row.metadata.id) : ids.edits.has(row.batchId));
    },
    async save(files) {
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('files', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        for (const file of files) tx.objectStore('files').put(file, key(file.id));
      });
    },
  };
}
