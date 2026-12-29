import type { EditScope } from '../../runtime/edits/ports.ts';
import type { PdfTextStore } from '../../features/library/query/canonicalLibraryCorpus.ts';

/** Disposable local index. It contains PDF text only. An unavailable/full database never prevents a search. */
export function createBrowserPdfTextStore(scope: EditScope, run: <T>(operation: () => Promise<T>) => Promise<T>): PdfTextStore {
  const key = (sha: string) => JSON.stringify([scope.accountId, scope.libraryId, scope.epoch, sha]);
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
    read: sha => run(() => store.read(sha)),
    write: (sha, pages) => run(() => store.write(sha, pages)),
  };
}
