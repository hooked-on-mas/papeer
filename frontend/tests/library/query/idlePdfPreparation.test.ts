import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { startIdlePdfPreparation } from '../../../src/features/library/query/idlePdfPreparation.ts';

test('a held pen, a page turn and a pending save take priority over idle PDF work', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const win = Object.assign(new EventTarget(), { setTimeout, clearTimeout }), doc = { hidden: false };
  const globals = globalThis as unknown as Record<string, unknown>;
  const before = { window: globals.window, document: globals.document };
  globals.window = win; globals.document = doc;
  const runs: AbortSignal[] = [];
  let saving = false;
  const stop = startIdlePdfPreparation(async signal => {
    runs.push(signal);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return 0;
  }, () => saving, true);
  t.after(() => { stop(); Object.assign(globals, before); });
  const input = (name: string) => win.dispatchEvent(Object.assign(new Event(name), { pointerId: 7 }));
  const idle = async () => {
    t.mock.timers.tick(10_000); await settle();
    t.mock.timers.tick(120); await settle();
  };
  input('pointerdown'); await idle(); assert.equal(runs.length, 0);
  input('pointerup'); await idle(); assert.equal(runs.length, 1);
  input('keydown'); assert.equal(runs[0].aborted, true); await settle();
  saving = true; await idle(); assert.equal(runs.length, 1);
  saving = false; await idle(); assert.equal(runs.length, 2);
  input('pointerdown'); assert.equal(runs[1].aborted, true);
  input('pointerup'); doc.hidden = true; input('visibilitychange'); await idle(); assert.equal(runs.length, 2);
  doc.hidden = false; input('visibilitychange'); await idle(); assert.equal(runs.length, 3);
  stop(); assert.equal(runs[2].aborted, true);
});
