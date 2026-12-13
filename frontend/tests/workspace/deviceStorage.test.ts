import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPersistentStorageRequest, describeDeviceStorage, readDeviceStorage } from '../../src/features/workspace/deviceStorage.ts';

function fake(persisted: boolean) {
  const calls = { persisted: 0, persist: 0 };
  return { calls, storage: {
    persisted: async () => { calls.persisted += 1; return persisted; },
    persist: async () => { calls.persist += 1; return true; },
  } };
}

test('persist is requested only when the browser does not already protect the data', async () => {
  const granted = fake(true);
  await createPersistentStorageRequest(granted.storage)();
  assert.deepEqual(granted.calls, { persisted: 1, persist: 0 });
  const missing = fake(false);
  await createPersistentStorageRequest(missing.storage)();
  assert.deepEqual(missing.calls, { persisted: 1, persist: 1 });
});

test('a request instance asks only once however often it is called', async () => {
  const { storage, calls } = fake(false);
  const request = createPersistentStorageRequest(storage);
  await Promise.all([request(), request()]);
  await request();
  assert.deepEqual(calls, { persisted: 1, persist: 1 });
});

test('missing API or throwing API never rejects', async () => {
  await createPersistentStorageRequest(undefined)();
  await createPersistentStorageRequest({})();
  await createPersistentStorageRequest({ persisted: async () => { throw new Error('no'); }, persist: async () => true })();
  await createPersistentStorageRequest({ persisted: async () => false, persist: async () => { throw new Error('no'); } })();
  assert.deepEqual(await readDeviceStorage(undefined), { persisted: null, usageBytes: null });
  assert.deepEqual(await readDeviceStorage({ persisted: async () => { throw new Error('no'); }, estimate: async () => { throw new Error('no'); } }), { persisted: null, usageBytes: null });
});

test('readDeviceStorage reports persisted and usage', async () => {
  assert.deepEqual(await readDeviceStorage({ persisted: async () => true, estimate: async () => ({ usage: 12_345_678 }) }), { persisted: true, usageBytes: 12_345_678 });
});

test('describeDeviceStorage words the state and usage', () => {
  assert.equal(describeDeviceStorage({ persisted: true, usageBytes: null }), '保護あり（ブラウザが自動で消すことはありません）');
  assert.equal(describeDeviceStorage({ persisted: false, usageBytes: 12_345_678 }), '保護なし（空き容量が少ないとブラウザが消すことがあります）・使用量 約 12 MB');
  assert.equal(describeDeviceStorage({ persisted: null, usageBytes: null }), '確認できません');
  assert.equal(describeDeviceStorage({ persisted: null, usageBytes: 500_000 }), '確認できません・使用量 1 MB 未満');
  assert.equal(describeDeviceStorage({ persisted: true, usageBytes: 1_234_000_000 }), '保護あり（ブラウザが自動で消すことはありません）・使用量 約 1.2 GB');
});
