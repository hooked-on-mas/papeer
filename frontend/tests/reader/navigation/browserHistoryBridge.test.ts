import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserHistoryBridge, isHistoryGuard } from '../../../src/features/reader/navigation/browserHistoryBridge.ts';

/** A session history with the browser's behavior: traversal is asynchronous and ends in a popstate. */
function fakeBrowser(initialState: unknown = null) {
  const entries: unknown[] = [initialState];
  let index = 0;
  const listeners = new Set<() => void>();
  const queue: Array<() => void> = [];
  const history = {
    get state() { return entries[index]; },
    pushState(state: unknown) { entries.splice(index + 1); entries.push(state); index++; },
    replaceState(state: unknown) { entries[index] = state; },
    back() { if (index === 0) return; queue.push(() => { index--; listeners.forEach(listener => listener()); }); },
  };
  const window = { addEventListener: (_: 'popstate', l: () => void) => { listeners.add(l); }, removeEventListener: (_: 'popstate', l: () => void) => { listeners.delete(l); } };
  return {
    history, window, entries, listeners,
    get index() { return index; },
    /** The user presses the browser's back button; false when it would leave the app. */
    userBack() { if (index === 0) return false; history.back(); return true; },
    flush() { while (queue.length) queue.shift()!(); },
  };
}

function setup(initialState: unknown = null) {
  const browser = fakeBrowser(initialState);
  const app = { back: 0, version: 0, goBackCalls: 0, goBackResult: 'applied' as 'applied' | 'blocked', reason: 'current-blocked', pending: null as null | (() => void) };
  const bridge = createBrowserHistoryBridge({ history: browser.history, window: browser.window,
    canGoBack: () => app.back > 0, backStack: () => app.version,
    goBack: () => { app.goBackCalls++; return new Promise<unknown>(resolve => { app.pending = () => {
      if (app.goBackResult === 'applied') { app.back--; app.version++; }
      bridge.sync(); resolve(app.goBackResult === 'applied' ? { status: 'applied' } : { status: 'blocked', reason: app.reason }); }; }); } });
  const open = () => { app.back++; app.version++; bridge.sync(); };
  const settle = async () => { browser.flush(); app.pending?.(); app.pending = null; await new Promise(resolve => setTimeout(resolve, 0)); browser.flush(); };
  return { browser, app, bridge, open, settle };
}

test('nothing is pushed while the app has nowhere to go back to', () => {
  const { browser } = setup();
  assert.equal(browser.entries.length, 1);
  assert.equal(browser.userBack(), false);
});

test('a place to go back to puts one sentinel on top, once, without touching the URL state', () => {
  const { browser, open } = setup({ keep: 1 });
  open(); open(); open();
  assert.equal(browser.entries.length, 2);
  assert.deepEqual(browser.history.state, { keep: 1, papeerHistoryGuard: true });
  assert.equal(isHistoryGuard(browser.entries[0]), false);
});

test('browser back steps back one document and puts the sentinel up again while more remain', async () => {
  const { browser, app, open, settle } = setup();
  open(); open();
  browser.userBack();
  await settle();
  assert.equal(app.goBackCalls, 1);
  assert.equal(app.back, 1);
  assert.equal(isHistoryGuard(browser.history.state), true);
  assert.equal(browser.entries.length, 2);
});

test('browser back from the last place settles on the real entry and the next one leaves the app', async () => {
  const { browser, app, open, settle } = setup();
  open();
  browser.userBack();
  await settle();
  assert.equal(app.back, 0);
  assert.equal(browser.index, 0);
  assert.equal(isHistoryGuard(browser.history.state), false);
  assert.equal(browser.userBack(), false);
});

test('a refused back (blocked) keeps the places and puts the sentinel up again', async () => {
  const { browser, app, open, settle } = setup();
  open();
  app.goBackResult = 'blocked';
  browser.userBack();
  await settle();
  assert.equal(app.goBackCalls, 1);
  assert.equal(app.back, 1);
  assert.equal(isHistoryGuard(browser.history.state), true);
  assert.equal(browser.index, 1);
});

test('the in-app back button that empties the places removes the sentinel and its popstate is ignored', async () => {
  const { browser, app, bridge, open, settle } = setup();
  open();
  app.back = 0; bridge.sync();
  await settle();
  assert.equal(app.goBackCalls, 0);
  assert.equal(browser.index, 0);
  assert.equal(isHistoryGuard(browser.history.state), false);
});

test('in-app back with places remaining keeps the sentinel; new places while off the sentinel push it again', () => {
  const { browser, app, bridge, open } = setup();
  open(); open();
  app.back = 1; bridge.sync();
  assert.equal(browser.entries.length, 2);
  assert.equal(isHistoryGuard(browser.history.state), true);
});

test('state changes while the app back runs do not push a second sentinel', async () => {
  const { browser, app, bridge, open, settle } = setup();
  open(); open();
  browser.userBack();
  browser.flush();
  bridge.sync(); bridge.sync();
  assert.equal(browser.entries.length, 1 + 1, 'real entry plus the old sentinel still ahead; nothing new yet');
  app.pending?.(); app.pending = null;
  await settle();
  assert.equal(isHistoryGuard(browser.history.state), true);
  assert.equal(browser.index, 1);
});

test('a sentinel left by the previous page instance (reload) is cleared on creation', () => {
  const { browser, bridge } = setup({ other: true, papeerHistoryGuard: true });
  assert.deepEqual(browser.history.state, { other: true });
  bridge.dispose();
  assert.equal(browser.index, 0);
});

test('dispose takes the sentinel away and stops listening; React StrictMode style remounts leave one entry', async () => {
  const browser = fakeBrowser();
  let back = 0;
  const make = () => createBrowserHistoryBridge({ history: browser.history, window: browser.window, canGoBack: () => back > 0, backStack: () => back, goBack: () => undefined });
  const first = make(); first.dispose();
  const second = make();
  assert.equal(browser.listeners.size, 1);
  back = 1; second.sync();
  assert.equal(browser.entries.length, 2);
  second.dispose();
  browser.flush();
  assert.equal(browser.listeners.size, 0);
  assert.equal(browser.index, 0);
  assert.equal(isHistoryGuard(browser.history.state), false);
});

test('a library switch (dispose then a new bridge in the same turn) leaves no sentinel behind', () => {
  const browser = fakeBrowser();
  let back = 1;
  const first = createBrowserHistoryBridge({ history: browser.history, window: browser.window, canGoBack: () => back > 0, backStack: () => back, goBack: () => undefined });
  assert.equal(browser.entries.length, 2);
  first.dispose();
  back = 0;
  const second = createBrowserHistoryBridge({ history: browser.history, window: browser.window, canGoBack: () => back > 0, backStack: () => back, goBack: () => undefined });
  browser.flush();
  assert.equal(browser.index, 0);
  assert.equal(isHistoryGuard(browser.history.state), false);
  assert.equal(browser.userBack(), false);
  second.dispose();
});

test('a second quick browser back while the app is still moving does not leave the app', async () => {
  const { browser, app, open, settle } = setup();
  open(); open();
  assert.equal(browser.userBack(), true);
  browser.flush();
  assert.equal(browser.index, 1, 'sentinel is already up again before the app finished');
  assert.equal(browser.userBack(), true, 'a second back still has an entry to land on');
  browser.flush();
  assert.equal(app.goBackCalls, 1);
  assert.equal(browser.index, 1);
  await settle();
  assert.equal(app.back, 1);
  assert.equal(isHistoryGuard(browser.history.state), true);
});

test('quick double back that empties the places ends on the real entry', async () => {
  const { browser, app, open, settle } = setup();
  open();
  browser.userBack(); browser.flush();
  browser.userBack(); browser.flush();
  await settle();
  assert.equal(app.back, 0);
  assert.equal(browser.index, 0);
  assert.equal(isHistoryGuard(browser.history.state), false);
});

test('a place that cannot be opened (deleted, missing...) releases browser back until the places change', async () => {
  const { browser, app, open, settle } = setup();
  open();
  app.goBackResult = 'blocked'; app.reason = 'deleted';
  browser.userBack();
  await settle();
  assert.equal(app.goBackCalls, 1);
  assert.equal(app.back, 1);
  assert.equal(browser.index, 0);
  assert.equal(isHistoryGuard(browser.history.state), false);
  assert.equal(browser.userBack(), false, 'the next back leaves the app');
  open();
  assert.equal(isHistoryGuard(browser.history.state), true, 'new places capture browser back again');
});

test('transient refusals (input protection, busy) keep the sentinel', async () => {
  for (const reason of ['current-blocked', 'busy']) {
    const { browser, app, open, settle } = setup();
    open();
    app.goBackResult = 'blocked'; app.reason = reason;
    browser.userBack();
    await settle();
    assert.equal(isHistoryGuard(browser.history.state), true, reason);
    assert.equal(browser.index, 1, reason);
  }
});

test('a failing history call does not escape into the navigation listener loop', () => {
  const browser = fakeBrowser();
  let back = 0;
  const broken = { get state() { return browser.history.state; }, replaceState: browser.history.replaceState,
    pushState() { throw new Error('SecurityError'); }, back() { throw new Error('SecurityError'); } };
  const bridge = createBrowserHistoryBridge({ history: broken, window: browser.window, canGoBack: () => back > 0, backStack: () => back, goBack: () => undefined });
  back = 1;
  assert.doesNotThrow(() => bridge.sync());
  assert.doesNotThrow(() => bridge.dispose());
});
