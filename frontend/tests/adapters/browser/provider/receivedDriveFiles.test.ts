import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createReceivedDriveFiles, type StoredIds } from '../../../../src/adapters/browser/provider/receivedDriveFiles.ts';
import type { ReceivedDriveFile } from '../../../../src/adapters/drive/editTransfer.ts';

const fixture = JSON.parse(readFileSync(new URL('../../../../../tests/fixtures/shared-edits.json', import.meta.url), 'utf8'));

/** One store of a database, as far as the notes use it: rows in key order, read by a range of keys. */
function database(rows: Map<string, unknown>) {
  const answer = <T>(result: T) => { const request = { result, onsuccess: null as (() => void) | null }; setTimeout(() => request.onsuccess?.()); return request; };
  const within = (range: { lower: string; upper: string }) => [...rows].filter(([key]) => key >= range.lower && key <= range.upper).sort(([a], [b]) => a < b ? -1 : 1);
  return async () => ({ transaction: () => {
    const tx = { oncomplete: null as (() => void) | null, objectStore: () => ({
      getAllKeys: (range: { lower: string; upper: string }) => answer(within(range).map(([key]) => key)),
      getAll: (range: { lower: string; upper: string }) => answer(within(range).map(([, value]) => structuredClone(value))),
      put: (value: unknown, key: string) => { rows.set(key, structuredClone(value)); },
    }) };
    setTimeout(() => tx.oncomplete?.()); return tx;
  } }) as unknown as IDBDatabase;
}

test('what is noted of a Drive file counts only while the library holds it, and only for the copy it was noted for', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
  Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: { bound: (lower: string, upper: string) => ({ lower, upper }) } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'IDBKeyRange', original); else Reflect.deleteProperty(globalThis, 'IDBKeyRange'); });

  const digest = 'a'.repeat(64), metadata = fixture.resource.metadata, rows = new Map<string, unknown>(), open = database(rows);
  const files: ReceivedDriveFile[] = [
    { id: 'edit', version: '1', digest, kind: 'edit-record', batchId: 'batch' },
    { id: 'lost-edit', version: '1', digest, kind: 'edit-record', batchId: 'lost' },
    { id: 'paper', version: '1', digest, kind: 'resource', metadata, blobId: 'blob' }];
  const owner = ['account', 'library', 'epoch', 'folder', 'peer'];
  const holds = (edits: string[], resources: string[] = []) => async (): Promise<StoredIds> => ({ edits: new Set(edits), resources: new Set(resources) });
  const ids = async (who: string[], stored: () => Promise<StoredIds>) => (await createReceivedDriveFiles(who, stored, open).load()).map(file => file.id).sort();
  await createReceivedDriveFiles(owner, holds([]), open).save(files);

  assert.deepEqual(await ids(owner, holds(['batch'], [metadata.id])), ['edit', 'paper']);
  assert.deepEqual(await ids(owner, holds(['batch', 'lost'])), ['edit', 'lost-edit']);
  assert.deepEqual(await ids(owner, holds([])), [], 'an emptied or restored library reads everything again');
  const everything = holds(['batch', 'lost'], [metadata.id]);
  for (let part = 0; part < owner.length; part++)
    assert.deepEqual(await ids(owner.map((value, index) => index === part ? value + '2' : value), everything), [], `another ${owner[part]}`);

  // A row that cannot be understood is read again, and does not take the others with it.
  rows.set(JSON.stringify([...owner, 'edit']), { ...files[0], digest: 'short' });
  assert.deepEqual(await ids(owner, everything), ['lost-edit', 'paper']);
});
