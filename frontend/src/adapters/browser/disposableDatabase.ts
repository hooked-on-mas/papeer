/** A database of its own for what can be made again, with one store. Losing it, or failing to open it, costs time and no content. */
export function disposableDatabase(name: string, store: string): () => Promise<IDBDatabase> {
  let opening: Promise<IDBDatabase> | undefined;
  return () => opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(store);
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
}
