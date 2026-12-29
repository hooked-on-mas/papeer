/** Yield between pages even on browsers without requestIdleCallback. No deadline forces work during input. */
function pauseForPage(signal: AbortSignal, delay: number) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    let idle: number | undefined;
    const done = () => { signal.removeEventListener('abort', cancel); resolve(); };
    const timer = window.setTimeout(() => {
      if (window.requestIdleCallback) idle = window.requestIdleCallback(done);
      else done();
    }, delay);
    function cancel() {
      window.clearTimeout(timer);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

type Prepare = (signal: AbortSignal, pause: () => Promise<void>) => Promise<number>;

/** One cancellable run per library. No state updates, polling or pointermove work on the drawing path. */
export function startIdlePdfPreparation(prepare: Prepare, busy: () => boolean, touch: boolean) {
  const delay = touch ? 10_000 : 5_000;
  let timer: number | undefined, current: AbortController | undefined, stopped = false;
  const contacts = new Set<number>();
  const arm = (ms = delay) => {
    window.clearTimeout(timer);
    if (!stopped && !contacts.size && !document.hidden) timer = window.setTimeout(start, ms);
  };
  const start = async () => {
    if (stopped || document.hidden || contacts.size) return;
    if (current || busy()) { arm(); return; }
    const controller = current = new AbortController(), signal = controller.signal;
    const pause = async () => {
      await pauseForPage(signal, touch ? 120 : 32);
      if (busy() || document.hidden) { controller.abort(); arm(); }
      signal.throwIfAborted();
    };
    try {
      await pause();
      const retry = await prepare(signal, pause);
      if (!signal.aborted) {
        if (retry > 0) arm(Math.max(delay, retry));
        else listen.abort(); // Nothing outstanding until the library, current document or sync changes.
      }
    } catch { if (!signal.aborted) arm(60_000); }
    finally { current = undefined; }
  };
  const activity = (event: Event) => {
    if (event.type === 'pointerdown') contacts.add((event as PointerEvent).pointerId);
    if (event.type === 'pointerup' || event.type === 'pointercancel') contacts.delete((event as PointerEvent).pointerId);
    if (event.type === 'blur' || document.hidden) contacts.clear();
    current?.abort();
    arm();
  };
  const events = ['pointerdown', 'pointerup', 'pointercancel', 'keydown', 'input', 'scroll', 'wheel', 'visibilitychange', 'pagehide', 'pageshow'];
  const listen = new AbortController();
  for (const name of events) window.addEventListener(name, activity, { passive: true, capture: true, signal: listen.signal });
  window.addEventListener('blur', activity, { signal: listen.signal });
  arm();
  return () => { stopped = true; listen.abort(); window.clearTimeout(timer); current?.abort(); };
}
