import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReadingShelf, type ReadingMark } from '../../../src/features/reader/navigation/readingShelf.ts';
import type { ProviderReplication } from '../../../src/features/bootstrap/bootstrapPorts.ts';

test('each device keeps its own place, sends a later offline change after reopening and gets the other place on demand', async () => {
  const scope = { accountId: 'user', libraryId: crypto.randomUUID(), epoch: '1' };
  const files = new Map<string, string>(), saved = new Map<string, string>();
  const store = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); } };
  const replication: ProviderReplication = {
    scope, getSnapshot: () => ({ suspended: false, running: false, error: '' }), subscribe: () => () => {},
    resume: async () => {}, suspend: () => {}, flush: async () => {}, suspendAndWait: async () => {},
    async exchangeReading(device, payload) {
      if (payload) files.set(device, payload);
      return [...files].filter(([key]) => key !== device).map(([, value]) => value);
    },
  };
  const ipad = new ReadingShelf(scope, store), pc = new ReadingShelf(scope);
  const mark: ReadingMark = { documentId: crypto.randomUUID(), pageId: crypto.randomUUID(), revision: crypto.randomUUID(),
    surface: 'translated', number: 3, total: 25, place: { x: .48, y: .23 }, device: 'iPad', time: 12 };
  const desk = { ...mark, device: 'PC' as const, time: 10, number: 1 };
  pc.remember(desk); ipad.remember(mark);
  const stop = pc.connect(replication); await pc.flush();
  const reopened = new ReadingShelf(scope, store), close = reopened.connect(replication); await reopened.flush(true);
  await pc.flush();
  assert.deepEqual(pc.here(mark.documentId), desk); assert.deepEqual(pc.elsewhere(mark.documentId), mark);
  pc.remember({ ...desk, number: 7, time: 14 }); await pc.flush(true); await reopened.flush();
  assert.equal(pc.elsewhere(mark.documentId), undefined); assert.equal(reopened.elsewhere(mark.documentId)?.number, 7);
  assert.equal(files.size, 2); stop(); close();
});
