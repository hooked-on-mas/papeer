import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Page } from '../../../runtime/edits/contracts';
import type { ReadingPlace } from '../navigation/readingPlace';
import { READER_SCROLL_INTENT } from '../navigation/readerCommands';
import { pageInView, pagesNear, type StackBox, type StackLayout } from './stackLayout';
import { usePageHandoff, type PenSettings } from './usePageHandoff';

/** The pages of the shown document one under another. Null while it is shown a page at a time. */
export type PageStackPort = {
  /** In reading order. `id` names the page to the reader; `page` is what is shown for it (its translation, say). */
  entries: readonly { id: string; page: Page }[];
  currentId: string;
  pen: PenSettings | null;
  landing: { id: number; still?: boolean };
  /** Makes a page the one being read, where it stands. Refused while a pointer or an input holds the present one. */
  follow(id: string, place: ReadingPlace, pointer?: { id: number; type: string }): boolean;
  /** A page with what has been written on it and is still being saved. */
  displayed(page: Page): Page;
  /** Whether a press with this kind of pointer writes on the page rather than reads it. */
  writes(pointerType: string): boolean;
};

/** After this long without scrolling the page in view becomes the one being read… */
const SETTLE_MS = 110;
/** …and after this long in any case, so that the page number keeps up with a long scroll. */
const SETTLE_AT_MOST_MS = 450;
/** While it may not change (a finger is down, a note is being written), it is tried again. */
const RETRY_MS = 300;

/**
 * Lays the pages out and draws those near the view with `renderPage`. The page being read is `children`, which stands
 * over its own place: only that one takes ink, text selection and links. Scrolling to another page, or pressing on
 * one, makes it the page being read without moving the view.
 */
export function PageStack({ stack, layout, border, paneRef, ready, renderPage, children }: {
  stack: PageStackPort; layout: StackLayout; border: number; paneRef: RefObject<HTMLDivElement | null>;
  /** Whether the page being read takes a press now: to write, or to read (select text). */
  ready: { write: boolean; read(): boolean };
  renderPage(page: Page, box: StackBox, current: boolean): ReactNode; children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState<{ first: number; last: number } | null>(null);
  const latest = useRef({ stack, layout }); latest.current = { stack, layout };
  const measure = () => {
    const pane = paneRef.current, element = root.current;
    if (!pane || !element) return null;
    const top = pane.getBoundingClientRect().top + pane.clientTop - element.getBoundingClientRect().top;
    return { top, height: pane.clientHeight, atStart: pane.scrollTop <= 1, atEnd: pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1 };
  };
  const placeOf = (id: string): ReadingPlace | null => {
    const pane = paneRef.current, element = root.current, box = latest.current.layout.boxes.find(value => value.id === id);
    if (!pane || !element || !box) return null;
    const frame = pane.getBoundingClientRect(), own = element.getBoundingClientRect();
    return { y: (frame.top + pane.clientTop - own.top - box.top - border) / (box.pageWidth * box.ratio),
      x: (frame.left + pane.clientLeft + pane.clientWidth / 2 - own.left - box.left - border) / box.pageWidth };
  };
  const look = useRef(() => {});
  look.current = () => {
    const view = measure(); if (!view) return;
    const next = pagesNear(layout.boxes, view, view.height / 2);
    setNear(previous => previous?.first === next?.first && previous?.last === next?.last ? previous : next);
  };
  // A new layout is drawn before the view has been put back on it, so the pages that are there stay until it has been:
  // the scroll that puts it back looks again, and so does the timer where nothing had to be scrolled.
  const drawn = useRef<StackLayout | null>(null), shown = useRef({ id: stack.currentId, landing: stack.landing.id });
  useLayoutEffect(() => {
    const before = drawn.current, pane = paneRef.current, { currentId, landing } = latest.current.stack;
    drawn.current = layout;
    if (!before) { look.current(); return; }
    // Pages have come, gone or moved above the one being read: it stays where it was in the view.
    const box = layout.boxes.find(value => value.id === currentId), old = before.boxes.find(value => value.id === currentId);
    if (pane && box && old && shown.current.id === currentId && shown.current.landing === landing.id && box.pageWidth === old.pageWidth) pane.scrollTop += box.top - old.top;
    const timer = setTimeout(() => look.current(), 120);
    return () => clearTimeout(timer);
  }, [layout, paneRef]);
  useLayoutEffect(() => { shown.current = { id: stack.currentId, landing: stack.landing.id }; });

  // Only the reader's own scrolling changes the page: going to a page also scrolls, and stays with the page gone to.
  const moved = useRef(false);
  const landed = useRef(stack.landing.id);
  if (landed.current !== stack.landing.id) {
    landed.current = stack.landing.id;
    if (!stack.landing.still) moved.current = false;
  }
  const settle = useRef<() => boolean>(() => true);
  /** False when the page in view should be the one being read and could not become it yet. */
  settle.current = () => {
    const view = measure();
    if (!view || !moved.current) return true;
    const id = pageInView(layout.boxes, view, stack.currentId), at = id && id !== stack.currentId ? placeOf(id) : null;
    return !id || !at || stack.follow(id, at);
  };
  useEffect(() => {
    const pane = paneRef.current; if (!pane) return;
    let timer: ReturnType<typeof setTimeout> | undefined, frame: number | undefined, since = 0;
    const run = () => {
      timer = undefined; since = 0;
      if (!settle.current()) timer = setTimeout(run, RETRY_MS);
    };
    const scroll = () => {
      frame ??= requestAnimationFrame(() => { frame = undefined; look.current(); });
      const now = performance.now(); since ||= now;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(run, Math.max(0, Math.min(SETTLE_MS, since + SETTLE_AT_MOST_MS - now)));
    };
    const input = () => { moved.current = true; };
    pane.addEventListener('scroll', scroll, { passive: true });
    for (const name of ['pointerdown', 'wheel', 'keydown', READER_SCROLL_INTENT]) pane.addEventListener(name, input, { capture: true, passive: true });
    const resize = new ResizeObserver(() => look.current()); resize.observe(pane);
    return () => {
      if (timer !== undefined) clearTimeout(timer); if (frame !== undefined) cancelAnimationFrame(frame);
      resize.disconnect(); pane.removeEventListener('scroll', scroll);
      for (const name of ['pointerdown', 'wheel', 'keydown', READER_SCROLL_INTENT]) pane.removeEventListener(name, input, true);
    };
  }, [paneRef]);
  usePageHandoff({ paneRef, ready, writes: stack.writes, currentId: stack.currentId, pen: stack.pen, border,
    follow: (id, pointer) => {
      const at = placeOf(id), followed = !!at && stack.follow(id, at, pointer);
      // A page that was picked stays, even if another shows more of itself, until the view moves again.
      if (followed) moved.current = false;
      return followed;
    } });

  const active = layout.boxes.find(box => box.id === stack.currentId);
  return <div ref={root} data-page-stack="" className="relative mx-auto" style={{ width: layout.width, height: layout.height }}>
    {near && layout.boxes.slice(near.first, near.last + 1).map((box, index) => <div key={box.id} data-stacked-page={box.id}
      className="absolute" style={{ top: box.top, left: box.left, width: box.width, height: box.height }}>
      {renderPage(stack.entries[near.first + index].page, box, box.id === stack.currentId)}
    </div>)}
    {active && <div key="reading" data-reading-page={active.id} className="absolute" style={{ top: active.top, left: active.left }}>{children}</div>}
  </div>;
}
