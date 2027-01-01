/**
 * 縦に続けて表示: the geometry of a document's pages laid one under another in one scrolling pane, and which of them
 * is the page being read. Kept apart from React and the DOM so that the rules can be tested.
 */
import { pageWidthFor, ZOOM_FIT_PAGE } from '../zoomLevels.ts';

/** Space between two pages; the same as the padding around them. */
export const STACK_GAP = 16;

export type PageSize = { widthPt: number; heightPt: number };
/** `beside` is the same page on the other side of 左右, in a pane of the same size: the two stand level, in a row as tall as the taller. */
export type StackEntry = PageSize & { id: string; beside?: PageSize };
/** A page's box within the stack, border included. `pageWidth` is the page itself, `row` the height kept for it. */
export type StackBox = { id: string; top: number; left: number; width: number; height: number; pageWidth: number; ratio: number; row: number };
export type StackLayout = { boxes: readonly StackBox[]; width: number; height: number;
  /** The narrowest a whole page is drawn: one smallest zoom for the document, however its pages differ in shape. */
  fitPageWidth: number };

export function stackLayout(pages: readonly StackEntry[], { zoom, fitWidth, fitHeight, border }: {
  zoom: number; fitWidth: number; fitHeight: number; border: number;
}): StackLayout {
  let top = 0, width = 0, fitPageWidth = Infinity;
  const measure = (page: PageSize) => {
    const ratio = page.heightPt / page.widthPt, pageWidth = pageWidthFor(zoom, fitWidth, fitHeight, ratio);
    width = Math.max(width, pageWidth + border * 2);
    fitPageWidth = Math.min(fitPageWidth, pageWidthFor(ZOOM_FIT_PAGE, fitWidth, fitHeight, ratio));
    return { width: pageWidth + border * 2, height: pageWidth * ratio + border * 2, pageWidth, ratio };
  };
  const boxes = pages.map(page => {
    const own = measure(page), row = Math.max(own.height, page.beside ? measure(page.beside).height : 0);
    const box = { id: page.id, top, left: 0, ...own, row };
    top += row + STACK_GAP;
    return box;
  });
  for (const box of boxes) box.left = (width - box.width) / 2;
  return { boxes, width, height: Math.max(0, top - STACK_GAP), fitPageWidth };
}

/**
 * Where the view's top edge comes in another layout of the same pages: as far into the same row, or into the gap after
 * it. The two panes of 左右 can be a pixel apart in width, which a long document would add up to a visible step.
 */
export function levelTop(from: StackLayout, to: StackLayout, top: number): number {
  if (!from.boxes.length || from.boxes.length !== to.boxes.length || top <= 0) return top;
  let index = 0;
  while (index < from.boxes.length - 1 && from.boxes[index + 1].top <= top) index++;
  const here = from.boxes[index], there = to.boxes[index], into = top - here.top;
  return there.top + (into <= here.row ? into * there.row / here.row : there.row + into - here.row);
}

/** The view in the stack's own coordinates. */
export type StackView = { top: number; height: number; atStart: boolean; atEnd: boolean };

/** The first and last page within `margin` of the view; null for an empty stack. */
export function pagesNear(boxes: readonly StackBox[], view: Pick<StackView, 'top' | 'height'>, margin: number): { first: number; last: number } | null {
  if (!boxes.length) return null;
  const from = view.top - margin, to = view.top + view.height + margin;
  let first = 0;
  while (first < boxes.length - 1 && boxes[first].top + boxes[first].height <= from) first++;
  let last = first;
  while (last < boxes.length - 1 && boxes[last + 1].top < to) last++;
  return { first, last };
}

/**
 * The page being read: the one that shows most of itself, or that fills most of the view. Among pages that show
 * equally much (several short ones at once) the present one stays, except at either end of the document, where the
 * first or the last page would otherwise never be reached.
 */
export function pageInView(boxes: readonly StackBox[], view: StackView, currentId: string): string | null {
  const near = pagesNear(boxes, view, 0);
  if (!near) return null;
  const shown = boxes.slice(near.first, near.last + 1).map(box => ({ id: box.id,
    share: Math.max(0, Math.min(box.top + box.height, view.top + view.height) - Math.max(box.top, view.top)) / Math.min(box.height, view.height) }));
  const most = Math.max(...shown.map(page => page.share));
  const candidates = shown.filter(page => page.share >= most - 0.02);
  if (view.atStart) return candidates[0].id;
  if (view.atEnd) return candidates[candidates.length - 1].id;
  return candidates.find(page => page.id === currentId)?.id ?? candidates[0].id;
}
