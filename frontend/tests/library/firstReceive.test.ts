import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstReceivePhase, firstReceiveText, RECEIVE_INTERRUPTED, type FirstReceivePhase } from '../../src/features/library/firstReceive.ts';
import type { ReplicationState } from '../../src/runtime/edits/replication.ts';

const idle: ReplicationState = { running: false, suspended: false, error: '' }, running = { ...idle, running: true };
const loading = 'ライブラリを読み込んでいます…';
/** What a screen without items says after each state in turn. */
const say = (...states: ReplicationState[]) => { let phase: FirstReceivePhase = 'waiting'; return states.map(state => firstReceiveText(phase = firstReceivePhase(phase, state), state)); };

test('the first receive says how far it is, and an empty list is an empty library only after it ended well', () => {
  assert.deepEqual(say({ ...idle, suspended: true, starting: true }, running,
    { ...running, receiving: { done: 320, total: 1535 } },
    { ...running, receiving: null, received: 1 }, { ...idle, receiving: null, received: 1 }, running), [loading, loading,
    'Google Driveの記録を読んでいます（320 / 1,535件）', loading, '', '']);
});

test('a first receive that failed or was cut off is not an empty library, and its retry says what it does', () => {
  assert.deepEqual(say(running, { ...idle, error: 'x' }, running, idle), [loading, RECEIVE_INTERRUPTED, loading, '']);
  assert.deepEqual(say(running, { ...idle, suspended: true }, { ...idle, suspended: true, starting: true }, running, idle),
    [loading, RECEIVE_INTERRUPTED, loading, loading, '']);
});

test('a copy used without Google is taken at its word', () => { assert.deepEqual(say({ ...idle, suspended: true }), ['']); });
