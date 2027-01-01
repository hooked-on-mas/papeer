import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Page } from '../../../runtime/edits/contracts';
import type { ReadingPlace } from '../navigation/readingPlace';
import { READER_SCROLL_INTENT } from '../navigation/readerCommands';
import { levelTop, pageInView, pagesNear, STACK_GAP, type StackBox, type StackLayout } from './stackLayout';
import type { PageStackEntry } from './stackedPages';
import type { StackLink } from './useLevelStacks';
import { usePageHandoff, type PenSettings } from './usePageHandoff';

/** The pages of the shown document one under another. Null while it is shown a page at a time. */
export type PageStackPort = {
  /** In reading order. */
  entries: readonly PageStackEntry[];
  currentId: string;
  /** The row whose page is held ready for input; another than the one being read only where that has no page on this side. */
  heldId?: string;
  /** 左右, the side not being read: it only shows its pages, and a tap on one asks for this side with `follow`. */
  passive?: boolean;
  /** 左右: keeps this stack level with the one beside it. */
  link?: StackLink;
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
  const heldId = stack.heldId ?? stack.currentId, link = stack.link;
  /** The page being read is not there on this side: the reader keeps no place on it, so the stack keeps the view's. */
  const absent = !stack.passive && heldId !== stack.currentId;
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
  // Read while the old layout still stands: in a shorter one the browser has already moved the view up by then.
  const stood = useRef(0);
  if (absent && drawn.current && drawn.current !== layout && paneRef.current) stood.current = paneRef.current.scrollTop;
  useLayoutEffect(() => {
    const before = drawn.current, pane = paneRef.current, { currentId, landing } = latest.current.stack;
    drawn.current = layout;
    if (!before || before === layout) { look.current(); return; }
    // Pages have come, gone or moved above the one being read: it stays where it was in the view.
    const box = layout.boxes.find(value => value.id === currentId), old = before.boxes.find(value => value.id === currentId);
    if (pane && absent) pane.scrollTop = levelTop(before, layout, stood.current - STACK_GAP) + STACK_GAP;
    else if (pane && box && old && shown.current.id === currentId && shown.current.landing === landing.id && box.pageWidth === old.pageWidth) pane.scrollTop += box.top - old.top;
    const timer = setTimeout(() => look.current(), 120);
    return () => clearTimeout(timer);
  }, [layout, paneRef]); // eslint-disable-line react-hooks/exhaustive-deps -- a new layout only
  useLayoutEffect(() => { shown.current = { id: stack.currentId, landing: stack.landing.id }; });
  useLayoutEffect(() => {
    if (!link) return;
    link.laidOut(layout);
    return () => link.laidOut(null);
  }, [layout, link]);
  const placed = useRef(false);
  useLayoutEffect(() => {
    const pane = paneRef.current, view = measure(), box = layout.boxes.find(value => value.id === stack.currentId);
    // A new stack would start at the top. The place within the page is put back a moment later, but not where there is
    // none to put back, or where a wheel that is still running has called it off.
    const fresh = !placed.current; placed.current = true;
    if ((fresh || absent && !stack.landing.still) && pane && view && box && pageInView(layout.boxes, view, stack.currentId) !== box.id) pane.scrollTop = box.top + STACK_GAP / 2;
  }, [stack.landing.id]); // eslint-disable-line react-hooks/exhaustive-deps -- once for every page gone to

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
    if (!view || !moved.current || stack.passive) return true;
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
      latest.current.stack.link?.scrolled();
      frame ??= requestAnimationFrame(() => { frame = undefined; look.current(); });
      const now = performance.now(); since ||= now;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(run, Math.max(0, Math.min(SETTLE_MS, since + SETTLE_AT_MOST_MS - now)));
    };
    const input = (event: Event) => { moved.current = true; latest.current.stack.link?.moved(event); };
    pane.addEventListener('scroll', scroll, { passive: true });
    for (const name of ['pointerdown', 'wheel', 'keydown', READER_SCROLL_INTENT]) pane.addEventListener(name, input, { capture: true, passive: true });
    let width = pane.clientWidth, height = pane.clientHeight;
    const resize = new ResizeObserver(() => {
      if (pane.clientWidth !== width || pane.clientHeight !== height) { width = pane.clientWidth; height = pane.clientHeight; latest.current.stack.link?.resized(); }
      look.current();
    });
    resize.observe(pane);
    return () => {
      if (timer !== undefined) clearTimeout(timer); if (frame !== undefined) cancelAnimationFrame(frame);
      resize.disconnect(); pane.removeEventListener('scroll', scroll);
      for (const name of ['pointerdown', 'wheel', 'keydown', READER_SCROLL_INTENT]) pane.removeEventListener(name, input, true);
    };
  }, [paneRef]);
  usePageHandoff({ paneRef, ready, passive: !!stack.passive, writes: stack.writes, currentId: stack.currentId, pen: stack.pen, border,
    follow: (id, pointer) => {
      const at = placeOf(id), followed = !!at && stack.follow(id, at, pointer);
      // A page that was picked stays, even if another shows more of itself, until the view moves again.
      if (followed) moved.current = false;
      return followed;
    } });

  const held = layout.boxes.find(box => box.id === heldId);
  return <div ref={root} data-page-stack="" className="relative mx-auto" style={{ width: layout.width, height: layout.height }}>
    {near && layout.boxes.slice(near.first, near.last + 1).map((box, index) => {
      const { page, missing } = stack.entries[near.first + index], style = { top: box.top, left: box.left, width: box.width, height: box.height };
      return page ? <div key={box.id} data-stacked-page={box.id} className="absolute" style={style}>{renderPage(page, box, box.id === heldId)}</div>
        : <div key={box.id} data-missing-page={box.id} className="absolute border border-dashed border-foreground/20 pt-16 text-center text-xs text-muted-foreground" style={style}>
          {/* Stays in view however large the page would be. */}
          <span className="sticky inset-x-6 top-16 inline-block">{missing}</span>
        </div>;
    })}
    {held && <div key="reading" data-reading-page={held.id} className="absolute" style={{ top: held.top, left: held.left }}>{children}</div>}
  </div>;
}
