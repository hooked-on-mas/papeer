import assert from 'node:assert/strict';
import { test } from 'node:test';
import { savedStatus } from '../../../src/features/library/replication/saveStatus.ts';

const synced = { deleted: false, suspended: false, localOnly: false, error: '', running: false, pendingCount: 0 };

test('what is not known to be sent is never said to be synchronized', () => {
  assert.deepEqual(savedStatus(synced), { stage: 'rest', text: '保存・同期済み' });
  assert.deepEqual(savedStatus({ ...synced, pendingCount: null }), { stage: 'syncing', text: '保存済み・同期を確認中' });
  assert.deepEqual(savedStatus({ ...synced, pendingCount: 1 }), { stage: 'syncing', text: '保存済み・同期待ち' });
  assert.deepEqual(savedStatus({ ...synced, pendingCount: 1, running: true }), { stage: 'syncing', text: '保存済み・同期中…' });
  assert.deepEqual(savedStatus({ ...synced, pendingCount: 0, error: 'x' }), { stage: 'rest', text: '保存済み・同期できませんでした（「同期」で再試行）' });
});

test('a stopped or absent synchronization is an outcome, not something to wait for', () => {
  assert.deepEqual(savedStatus({ ...synced, pendingCount: null, suspended: true }), { stage: 'rest', text: '保存済み（同期は停止中）' });
  assert.deepEqual(savedStatus({ ...synced, pendingCount: null, suspended: true, localOnly: true }), { stage: 'rest', text: '保存済み' });
  assert.equal(savedStatus({ ...synced, deleted: true, suspended: true }).stage, 'now');
});
