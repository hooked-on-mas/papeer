import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startGuardedApplication } from '../src/app/startup.ts';

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function fakeDom(t) {
  const previous = globalThis.document;
  const element = () => ({ dataset: {}, children: [], listeners: {}, textContent: '',
    append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
    setAttribute() {}, addEventListener(name, callback) { this.listeners[name] = callback; } });
  globalThis.document = { createElement: element };
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  const root = element();
  const click = text => { const button = root.children[0].children.find(child => child.textContent === text); assert.ok(button, text); button.listeners.click(); };
  return { root, click };
}

test('an unresponsive inquiry times out, aborts and retries; stale success cannot mount', async t => {
  const { root, click } = fakeDom(t), first = deferred(), second = deferred();
  const signals = []; let loads = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const initial = startGuardedApplication(root, { readHold(signal) { signals.push(signal); return signals.length === 1 ? first.promise : second.promise; },
    async load() { loads++; } });
  assert.equal(root.dataset.startupState, 'loading');
  t.mock.timers.tick(10_000); await initial;
  assert.equal(root.dataset.startupState, 'unavailable'); assert.equal(signals[0].aborted, true); assert.equal(loads, 0);
  click('起動を再試行');
  first.resolve(null); await flush();
  assert.equal(root.dataset.startupState, 'loading'); assert.equal(loads, 0);
  second.resolve(null); await flush();
  assert.equal(root.dataset.startupState, 'running'); assert.equal(loads, 1);
});

test('cancel and held/invalid responses stay closed and allow another inquiry', async t => {
  const { root, click } = fakeDom(t), first = deferred();
  const responses = [first.promise, Promise.resolve({ version: 1, runId: '11111111-1111-4111-8111-111111111111' }), Promise.resolve({ version: 2 }), Promise.resolve(null)];
  let loads = 0, signal;
  const initial = startGuardedApplication(root, { readHold(value) { signal = value; return responses.shift(); }, async load() { loads++; } });
  click('確認を中止'); await initial;
  assert.equal(signal.aborted, true); assert.equal(root.dataset.startupState, 'unavailable');
  click('起動を再試行'); await flush(); assert.equal(root.dataset.startupState, 'held');
  first.resolve(null); await flush(); assert.equal(loads, 0); assert.equal(root.dataset.startupState, 'held');
  click('起動を再試行'); await flush(); assert.equal(root.dataset.startupState, 'unavailable'); assert.equal(loads, 0);
  click('起動を再試行'); await flush(); assert.equal(root.dataset.startupState, 'running'); assert.equal(loads, 1);
});

test('cancellation wins even when the inquiry has resolved before its continuation runs', async t => {
  const { root, click } = fakeDom(t); let loads = 0;
  const initial = startGuardedApplication(root, { readHold: async () => null, async load() { loads++; } });
  click('確認を中止'); await initial;
  assert.equal(root.dataset.startupState, 'unavailable'); assert.equal(loads, 0);
  click('起動を再試行'); await flush();
  assert.equal(root.dataset.startupState, 'running'); assert.equal(loads, 1);
});
