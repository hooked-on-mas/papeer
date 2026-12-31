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
  const desk = { ...mark, pageId: crypto.randomUUID(), device: 'PC' as const, time: 10, number: 1 };
  pc.remember(desk); ipad.remember(mark);
  const stop = pc.connect(replication); await pc.flush();
  const reopened = new ReadingShelf(scope, store), close = reopened.connect(replication); await reopened.flush(true);
  await pc.flush();
  assert.deepEqual(pc.here(mark.documentId), desk); assert.deepEqual(pc.elsewhere(mark.documentId), mark);
  pc.remember({ ...desk, number: 7, time: 14 }); await pc.flush(true); await reopened.flush();
  assert.equal(pc.elsewhere(mark.documentId), undefined); assert.equal(reopened.elsewhere(mark.documentId)?.number, 7);
  pc.reconcilePages(mark.documentId, 26, item => item.pageId === desk.pageId ? 8 : 4);
  assert.deepEqual(pc.here(mark.documentId), { ...desk, number: 8, total: 26, time: 14 });
  await pc.flush(true); await reopened.flush();
  reopened.reconcilePages(mark.documentId, 26, item => item.pageId === desk.pageId ? 8 : 4);
  assert.equal(reopened.here(mark.documentId)?.number, 4);
  assert.equal(reopened.elsewhere(mark.documentId)?.number, 8);
  reopened.remember({ ...desk, number: 8, total: 26, device: 'iPad', time: 15 });
  await reopened.flush(true); await pc.flush();
  assert.equal(pc.elsewhere(mark.documentId), undefined, 'a newer timestamp alone is not a reason to resume');
  const edge = { ...desk, place: null, time: 16 };
  pc.remember(edge);
  reopened.remember({ ...edge, device: 'iPad', time: 17, toEnd: true });
  await reopened.flush(true); await pc.flush();
  assert.equal(pc.elsewhere(mark.documentId)?.toEnd, true);
  pc.remember({ ...edge, toEnd: true, time: 18 });
  assert.equal(pc.here(mark.documentId)?.toEnd, true);
  const desk2 = new ReadingShelf(scope); assert.equal(desk2.started(mark.documentId), false);
  assert.equal(pc.started(mark.documentId), true); assert.equal(pc.started(crypto.randomUUID()), false);
  pc.reconcilePages(mark.documentId, 24, () => null);
  assert.equal(pc.here(mark.documentId), undefined);
  assert.equal(pc.elsewhere(mark.documentId), undefined); assert.equal(pc.started(mark.documentId), false);
  assert.equal(files.size, 2); stop(); close();
});
