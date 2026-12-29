import { useEffect, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';

/** How long a page may take to be drawn before a press on it is given up. */
const WAIT_MS = 2000;
/** After a page can be read, its links may take a moment more. */
const LINKS_MS = 150;
/** A finger that comes down while the page is still gliding only stops it. */
const GLIDING_MS = 80;
/** A finger held still on another page this long is about to select a word there. */
const HOLD_MS = 220;
const SLOP_PX = 6;

// A pen lifted before the new page became writable has no live pointer to capture.
const releasedPens = new WeakSet<PointerEvent>();
export function isReleasedPen(event: PointerEvent) { return releasedPens.has(event); }

type Press = { id: number; type: string; pageId: string; start: PointerEvent; last: PointerEvent; moves: PointerEvent[]; moved: boolean; up: PointerEvent | null };

/** The same press or movement again, for the page that has just taken over. */
function again(type: string, event: PointerEvent): PointerEvent {
  return new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, view: event.view,
    pointerId: event.pointerId, pointerType: event.pointerType, isPrimary: event.isPrimary, width: event.width, height: event.height,
    pressure: event.pressure, tiltX: event.tiltX, tiltY: event.tiltY, twist: event.twist,
    clientX: event.clientX, clientY: event.clientY, screenX: event.screenX, screenY: event.screenY,
    button: type === 'pointermove' ? -1 : event.button, buttons: type === 'pointerup' ? 0 : event.buttons || 1,
    ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey });
}

/**
 * A press on a page that is only being looked at. That page becomes the one being read, and the press is made again on
 * it, so that a stroke begun there is a stroke there and not a lost one. Writing needs nothing but the page itself and
 * goes on at once; selecting text and following a link wait until its text has been laid out.
 * A finger that scrolls is left alone: only a tap, or a finger held still, picks the page.
 */
export function usePageHandoff(options: {
  paneRef: RefObject<HTMLDivElement | null>; currentId: string;
  ready: { write: boolean; read(): boolean };
  writes(pointerType: string): boolean;
  follow(id: string, pointer?: { id: number; type: string }): boolean;
}) {
  const latest = useRef(options); latest.current = options;
  const { paneRef } = options;
  useEffect(() => {
    const pane = paneRef.current; if (!pane) return;
    let press: Press | null = null, frame: number | undefined;
    let finger: { event: PointerEvent; pageId: string; timer: ReturnType<typeof setTimeout> } | null = null;
    /** The browser's own click of a press that is being made again here. */
    let ownClick = false, scrolledAt = -Infinity;
    const link = (event: PointerEvent) => under(event)?.closest<HTMLElement>('a, button') ?? null;
    const stop = () => {
      press = null;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    };
    const leaveFinger = () => { if (finger) clearTimeout(finger.timer); finger = null; };
    const under = (event: PointerEvent) => {
      const element = pane.ownerDocument.elementFromPoint(event.clientX, event.clientY);
      return element && pane.contains(element) ? element : null;
    };
    const handOver = (held: Press, writing: boolean) => {
      stop();
      if (held.up && !held.moved && !writing) {
        const target = link(held.up);
        // A note or a highlight is not an element of its own: the page itself hears where it was tapped.
        if (target) target.click();
        else under(held.up)?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, clientX: held.up.clientX, clientY: held.up.clientY }));
        return;
      }
      // Deliver a completed pen stroke to the same surface from down through up.
      // The physical pointer has left, so browser capture cannot route these events.
      if (held.up && writing && held.type === 'pen') {
        const layer = under(held.start)?.closest('[data-ink-surface]');
        if (!layer || latest.current.currentId !== held.pageId) return;
        const press = again('pointerdown', held.start);
        releasedPens.add(press);
        layer.dispatchEvent(press);
        for (const move of held.moves) layer.dispatchEvent(again('pointermove', move));
        layer.dispatchEvent(again('pointerup', held.up));
        return;
      }
      if (held.up && held.type !== 'mouse') return;
      const from = held.type === 'touch' && !writing ? held.last : held.start;
      under(from)?.dispatchEvent(again('pointerdown', from));
      for (const move of from === held.last ? [] : writing ? held.moves : held.moved ? [held.last] : []) under(move)?.dispatchEvent(again('pointermove', move));
      if (held.up) under(held.up)?.dispatchEvent(again('pointerup', held.up));
    };
    const take = (event: PointerEvent, pageId: string, up: PointerEvent | null) => {
      const writing = latest.current.writes(event.pointerType);
      let followed = false;
      // The page takes over within this very event, before the pointer moves on.
      flushSync(() => { followed = latest.current.follow(pageId, up ? undefined : { id: event.pointerId, type: event.pointerType }); });
      if (!followed) return;
      ownClick = !writing;
      const held: Press = press = { id: event.pointerId, type: event.pointerType, pageId, start: event, last: event, moves: [], moved: false, up };
      let readable: number | undefined;
      const ready = () => {
        if (writing) return latest.current.ready.write;
        // A stationary mouse press still needs its click. The original click belongs to
        // the old canvas, so keep the press until release (or the start of a drag).
        if (held.type === 'mouse' && !held.up && !held.moved) return false;
        if (!latest.current.ready.read()) return false;
        readable ??= performance.now();
        return !held.up || held.moved || !!link(held.up) || performance.now() - readable > LINKS_MS;
      };
      if (ready()) { handOver(held, writing); return; }
      const until = performance.now() + WAIT_MS;
      const wait = () => {
        frame = undefined;
        if (press !== held || latest.current.currentId !== pageId || performance.now() > until) { if (press === held) stop(); return; }
        if (ready()) handOver(held, writing); else frame = requestAnimationFrame(wait);
      };
      frame = requestAnimationFrame(wait);
    };
    const down = (event: PointerEvent) => {
      if (!event.isTrusted) return;
      stop(); leaveFinger(); ownClick = false;
      const page = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-stacked-page]') : null;
      const pageId = page?.dataset.stackedPage;
      if (!pageId || pageId === latest.current.currentId || (event.button !== 0 && !(event.pointerType === 'pen' && event.button === 5 && latest.current.writes('pen')))) return;
      // The second finger of a pinch belongs with the first, whichever page it is on.
      if (event.pointerType === 'touch' && !event.isPrimary) return;
      if (event.pointerType === 'touch' && !latest.current.writes('touch')) {
        if (performance.now() - scrolledAt > GLIDING_MS) finger = { event, pageId, timer: setTimeout(() => { finger = null; take(event, pageId, null); }, HOLD_MS) };
        return;
      }
      event.preventDefault(); event.stopPropagation();
      take(event, pageId, null);
    };
    const move = (event: PointerEvent) => {
      if (!event.isTrusted) return;
      if (finger?.event.pointerId === event.pointerId
        && Math.hypot(event.clientX - finger.event.clientX, event.clientY - finger.event.clientY) > SLOP_PX) leaveFinger();
      if (press?.id !== event.pointerId || press.up) return;
      press.last = event; press.moves.push(event);
      press.moved ||= Math.hypot(event.clientX - press.start.clientX, event.clientY - press.start.clientY) > SLOP_PX;
    };
    const up = (event: PointerEvent) => {
      if (!event.isTrusted) return;
      if (press?.id === event.pointerId) { if (event.type === 'pointerup') press.up = event; else stop(); }
      if (finger?.event.pointerId !== event.pointerId) return;
      const tapped = finger; leaveFinger();
      // Every other listener first lets go of the finger.
      if (event.type === 'pointerup') setTimeout(() => { if (pane.isConnected && !press) take(tapped.event, tapped.pageId, event); }, 0);
    };
    const leave = () => { stop(); leaveFinger(); };
    const scrolled = () => { scrolledAt = performance.now(); };
    const click = (event: MouseEvent) => { if (event.isTrusted && ownClick) { ownClick = false; event.preventDefault(); event.stopPropagation(); } };
    pane.addEventListener('scroll', scrolled, { passive: true }); pane.addEventListener('click', click, true);
    const another = (event: PointerEvent) => { if (finger && event.pointerId !== finger.event.pointerId) leaveFinger(); };
    pane.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerdown', another, true); window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true); window.addEventListener('pointercancel', up, true);
    window.addEventListener('blur', leave); window.addEventListener('pagehide', leave);
    return () => {
      leave(); pane.removeEventListener('pointerdown', down, true); pane.removeEventListener('scroll', scrolled); pane.removeEventListener('click', click, true);
      window.removeEventListener('pointerdown', another, true); window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true); window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('blur', leave); window.removeEventListener('pagehide', leave);
    };
  }, [paneRef]);
}
