import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import type { Page } from '../../../runtime/edits/contracts';
import type { ReaderSession, ReaderState } from '../ReaderSession';
import type { ReaderSurface } from '../readerSurfaceModel';
import { READER_SCROLL_INTENT } from '../navigation/readerCommands';
import { readingPlace } from '../navigation/readingPlace';
import { measureReaderPane } from '../navigation/useDocumentReadingPlace';
import { levelTop, STACK_GAP, type StackLayout } from './stackLayout';

/** What a stack tells of itself, so that the one beside it can be kept level. */
export type StackLink = {
  laidOut(layout: StackLayout | null): void;
  /** The reader has taken hold of this pane: a press, the wheel, a key. */
  moved(event: Event): void;
  scrolled(): void; resized(): void;
};
const across = (surface: ReaderSurface): ReaderSurface => surface === 'original' ? 'translated' : 'original';

/**
 * 縦に続けて表示 in 左右: both stacks have the same rows and scroll as one. The pane that is being moved leads and the
 * other is put level with it, so either can be scrolled. Which page is being read, and where, is still decided by the
 * active side alone: it is told of the other's scrolling as if it were its own.
 */
export function useLevelStacks({ reader, enabled, active, page, landing, originalPaneRef, translatedPaneRef }: {
  reader: ReaderSession; enabled: boolean; active: ReaderSurface; landing: ReaderState['landing'];
  /** The page beside the one being read; null where there is none. */
  page: Pick<Page, 'id' | 'backgroundRevision'> | null;
  originalPaneRef: RefObject<HTMLDivElement | null>; translatedPaneRef: RefObject<HTMLDivElement | null>;
}) {
  const latest = useRef({ enabled, active, page }); latest.current = { enabled, active, page };
  const leader = useRef<ReaderSurface>(active), passing = useRef(false);
  const layouts = useRef<Record<ReaderSurface, StackLayout | null>>({ original: null, translated: null });
  const paneOf = useCallback((surface: ReaderSurface) => (surface === 'original' ? originalPaneRef : translatedPaneRef).current, [originalPaneRef, translatedPaneRef]);
  const level = useCallback(() => {
    const from = paneOf(leader.current), to = paneOf(across(leader.current));
    const here = layouts.current[leader.current], there = layouts.current[across(leader.current)];
    if (!latest.current.enabled || !from || !to || !here || !there) return;
    const most = to.scrollHeight - to.clientHeight, atEnd = from.scrollTop + from.clientHeight >= from.scrollHeight - 1;
    const top = atEnd ? most : Math.min(most, levelTop(here, there, from.scrollTop - STACK_GAP) + STACK_GAP);
    if (Math.abs(to.scrollTop - top) >= 1) to.scrollTop = top;
    if (Math.abs(to.scrollLeft - from.scrollLeft) >= 1) to.scrollLeft = from.scrollLeft;
  }, [paneOf]);
  // Going to a page, or to the other side, is done in the pane being read. Coming to a page by scrolling is not.
  // Nor does a pane go on leading once the pages are shown one at a time: it is somewhere else when they stand in a stack again.
  useLayoutEffect(() => { if (!enabled || !landing.still) leader.current = active; }, [enabled, active, landing]);
  const links = useMemo(() => {
    const link = (surface: ReaderSurface): StackLink => ({
      laidOut: layout => { layouts.current[surface] = layout; if (layout) level(); },
      moved: event => {
        if (passing.current) return;
        const { active } = latest.current, zooming = (event instanceof WheelEvent || event instanceof KeyboardEvent) && (event.ctrlKey || event.metaKey);
        leader.current = zooming ? active : surface;
        if (leader.current === active) return;
        passing.current = true;
        try { paneOf(active)?.dispatchEvent(new Event(READER_SCROLL_INTENT, { bubbles: true })); } finally { passing.current = false; }
      },
      scrolled: level,
      // The pane being read puts itself back at its place after a change of size.
      resized: () => { leader.current = latest.current.active; },
    });
    return { original: link('original'), translated: link('translated') };
  }, [level, paneOf]);
  /** Before leaving for the other side: it stands level, so that is the place to come back to there. */
  const capturePlace = useCallback(() => {
    const { enabled, active, page } = latest.current, pane = paneOf(across(active));
    if (!enabled || !page || !pane || !layouts.current.original || !layouts.current.translated) return;
    const view = measureReaderPane(pane), at = view && readingPlace(view);
    if (at) reader.rememberSurface(page.id, { ...at, backgroundRevision: page.backgroundRevision });
  }, [reader, paneOf]);
  /** A zoom is anchored in the pane being read: a point over the other one counts as the same spot there. */
  const zoomPoint = useCallback((point?: { x: number; y: number }) => {
    const { enabled, active } = latest.current, own = paneOf(active)?.getBoundingClientRect(), other = paneOf(across(active))?.getBoundingClientRect();
    if (!enabled) return point;
    leader.current = active;
    return point && own && other && point.x >= other.left && point.x <= other.right ? { x: point.x - other.left + own.left, y: point.y } : point;
  }, [paneOf]);
  return { links, capturePlace, zoomPoint };
}
