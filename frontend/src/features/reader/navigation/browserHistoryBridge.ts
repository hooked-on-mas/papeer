/**
 * Connects the browser's own back button (mouse button, Alt+Left, swipe gestures) to the in-app
 * "back" of the content navigation, with one sentinel history entry that sits above the page's real entry.
 *
 * Invariant: while the app can go back, the browser is standing on the sentinel entry. A browser back
 * then lands on the real entry below it (popstate); the app moves back one step and the sentinel is
 * pushed again. When the app has nothing to go back to, there is no sentinel and the next browser back
 * leaves the app as usual. The URL never changes. Whether the current entry is the sentinel is read from
 * `history.state`, never inferred from a variable of our own.
 * This file imports nothing, so that node:test can load it.
 */
export const HISTORY_GUARD_KEY = 'papeerHistoryGuard';

export type HistoryPort = {
  readonly state: unknown;
  pushState(state: unknown, unused: string): void;
  replaceState(state: unknown, unused: string): void;
  back(): void;
};
export type HistoryWindowPort = {
  addEventListener(type: 'popstate', listener: () => void): void;
  removeEventListener(type: 'popstate', listener: () => void): void;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
export const isHistoryGuard = (state: unknown): boolean => isRecord(state) && state[HISTORY_GUARD_KEY] === true;
const withGuard = (state: unknown) => ({ ...(isRecord(state) ? state : {}), [HISTORY_GUARD_KEY]: true });
const withoutGuard = (state: unknown) => {
  const rest: Record<string, unknown> = { ...(isRecord(state) ? state : {}) };
  delete rest[HISTORY_GUARD_KEY];
  return Object.keys(rest).length ? rest : null;
};

export type BrowserHistoryBridge = {
  /** Re-evaluate the invariant. Call whenever the navigation state changes. */
  sync(): void;
  /** Stop listening and take the sentinel away if this bridge left it on top. */
  dispose(): void;
};

/** Refusals that pass by themselves (typing in progress, another move running); any other refusal means the place cannot be opened. */
const TRANSIENT_REFUSALS = new Set(['current-blocked', 'busy', 'stale']);
const isPermanentRefusal = (result: unknown) => isRecord(result) && result.status === 'blocked'
  && !(typeof result.reason === 'string' && TRANSIENT_REFUSALS.has(result.reason));

export function createBrowserHistoryBridge(options: {
  history: HistoryPort;
  window: HistoryWindowPort;
  /** True while the app has somewhere to go back to. */
  canGoBack(): boolean;
  /** Identity of the places behind us: it changes whenever they do, and lifts a refusal's hold (see goBack). */
  backStack(): unknown;
  /**
   * The same route as the in-app back button; its failures are shown by the app itself. A permanent refusal
   * (the place was deleted, the catalog cannot be read...) means browser back must stop being captured
   * until the places change, or the user could never leave the app.
   */
  goBack(): Promise<unknown> | unknown;
}): BrowserHistoryBridge {
  const { history, window } = options;
  let disposed = false;
  // A sentinel removal we started with history.back(): its popstate is ours, and the entry is still on top until it arrives.
  let removing = false;
  // The app's own back is running after a browser back; the sentinel is already up again, so wait for the result.
  let handling = false;
  // The places behind us when back was refused for good.
  let refusedStack: { stack: unknown } | null = null;

  // A reload keeps history.state, so a sentinel left by the previous page instance must not outlive its owner.
  if (isHistoryGuard(history.state)) history.replaceState(withoutGuard(history.state), '');

  const canBack = () => {
    if (refusedStack && refusedStack.stack !== options.backStack()) refusedStack = null;
    return !refusedStack && options.canGoBack();
  };
  // These run inside the navigation's listener loop and on popstate: a failing history call must not escape.
  const push = () => { try { history.pushState(withGuard(history.state), ''); } catch { /* the sentinel is only a convenience */ } };
  const sync = () => {
    if (disposed || removing || handling) return;
    const onGuard = isHistoryGuard(history.state), wanted = canBack();
    if (wanted && !onGuard) push();
    else if (!wanted && onGuard) {
      removing = true;
      try { history.back(); } catch { removing = false; }
    }
  };

  const onPopState = () => {
    if (disposed) return;
    if (removing) { removing = false; sync(); return; }
    // Landed on a sentinel (browser forward): nothing to give up; sync() settles whether it should stay.
    if (isHistoryGuard(history.state) || !canBack()) { sync(); return; }
    // Stepped down from the sentinel: put it up again at once, so that a second quick back (while the app
    // is still moving) lands here again instead of leaving the app. sync() takes it away if nothing remains.
    push();
    if (handling) return;
    handling = true;
    let result: Promise<unknown>;
    try { result = Promise.resolve(options.goBack()); } catch (error) { result = Promise.reject(error); }
    void result.then(value => { if (isPermanentRefusal(value)) refusedStack = { stack: options.backStack() }; },
      () => { refusedStack = { stack: options.backStack() }; })
      .finally(() => { handling = false; sync(); });
  };

  window.addEventListener('popstate', onPopState);
  sync();
  return {
    sync,
    dispose() {
      if (disposed) return;
      disposed = true;
      window.removeEventListener('popstate', onPopState);
      if (isHistoryGuard(history.state) && !removing) { try { history.back(); } catch { /* nothing to take away */ } }
    },
  };
}
