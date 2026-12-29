/**
 * Idle delay between periodic passes. One person uses one device at a time, and a pass runs at once when the page
 * comes back to the foreground or the network returns, so this only has to catch edits made while the page stays open.
 */
export const REPLICATION_POLL_MS = 30_000;

type PageGlobals = {
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
};

/**
 * Each view schedules the next periodic pass after its own pass settles. Nothing runs while the page is hidden;
 * showing the page again, focusing the window or regaining the network starts a pass immediately.
 */
export function startReplicationPolling(isRunning: () => boolean, synchronize: () => Promise<unknown>, delayMs = REPLICATION_POLL_MS): () => void {
  let stopped = false, inFlight = false, timer: ReturnType<typeof setTimeout> | undefined;
  // The page is reached through globalThis so a host without a document (a unit test, a worker) simply has nothing to listen to.
  const hidden = () => (globalThis as PageGlobals).document?.visibilityState === 'hidden';
  const schedule = () => { if (!stopped) timer = setTimeout(tick, delayMs); };
  const tick = (foreground = false) => {
    timer = undefined;
    if (stopped) return;
    if (hidden() || inFlight) { schedule(); return; }
    inFlight = true;
    void Promise.resolve().then(() => { if (!stopped && (foreground || !isRunning())) return synchronize(); })
      .catch(() => { /* The owning replication exposes its own errors. */ }).finally(() => { inFlight = false; schedule(); });
  };
  const wake = () => {
    if (stopped || inFlight || hidden()) return;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    // A foreground refresh joins an automatic transfer through flush(), then reloads the open document.
    tick(true);
  };
  (globalThis as PageGlobals).document?.addEventListener('visibilitychange', wake);
  (globalThis as PageGlobals).window?.addEventListener('focus', wake);
  (globalThis as PageGlobals).window?.addEventListener('online', wake);
  schedule();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    (globalThis as PageGlobals).document?.removeEventListener('visibilitychange', wake);
    (globalThis as PageGlobals).window?.removeEventListener('focus', wake);
    (globalThis as PageGlobals).window?.removeEventListener('online', wake);
  };
}
