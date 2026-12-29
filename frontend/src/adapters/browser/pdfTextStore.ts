import type { EditScope } from '../../runtime/edits/ports.ts';
import type { PdfTextStore } from '../../features/library/query/canonicalLibraryCorpus.ts';

/** Disposable local index. It contains PDF text only. An unavailable/full database never prevents a search. */
export function createBrowserPdfTextStore(scope: EditScope, run: <T>(operation: () => Promise<T>) => Promise<T>): PdfTextStore {
  const key = (sha: string) => JSON.stringify([scope.accountId, scope.libraryId, scope.epoch, sha]);
  const prefix = JSON.stringify([scope.accountId, scope.libraryId, scope.epoch]).slice(0, -1) + ',';
  let opening: Promise<IDBDatabase> | undefined;
  const open = () => opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('papeer.pdf-text.v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('text');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      db.onclose = () => { opening = undefined; };
      resolve(db);
    };
  }).catch(error => {
    // A temporary failure must not leave a rejected promise installed for the whole session.
    opening = undefined;
    throw error;
  });
  const store: PdfTextStore = {
    async read(sha) {
      const db = await open();
      const value = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction('text').objectStore('text').get(key(sha));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      if (value instanceof Map && [...value].every(([n, text]) => Number.isSafeInteger(n) && n > 0 && typeof text === 'string')) return value;
    },
    async write(sha, pages) {
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('text', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.objectStore('text').put(pages, key(sha));
      });
    },
  };
  return {
    async keys() {
      return run(async () => {
        const db = await open();
        // Only keys from this account, library and epoch. Never load the text to inspect space.
        return new Promise<string[]>((resolve, reject) => {
          const request = db.transaction('text').objectStore('text').getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'));
          request.onsuccess = () => resolve(request.result.map(value => JSON.parse(String(value))[3]));
          request.onerror = () => reject(request.error);
        });
      });
    },
    async remove(hashes) {
      return run(async () => {
        const db = await open();
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('text', 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          const text = tx.objectStore('text');
          for (const hash of hashes) text.delete(key(hash));
        });
      });
    },
    async lowSpace() {
      const estimate = await globalThis.navigator?.storage?.estimate?.();
      if (!estimate?.quota || estimate.usage === undefined) return false;
      // Reserve space for edits even before the browser starts refusing writes.
      return estimate.quota - estimate.usage < Math.min(64 * 1024 * 1024, estimate.quota * .1);
    },
    read: sha => run(() => store.read(sha)),
    write: (sha, pages) => run(() => store.write(sha, pages)),
  };
}
