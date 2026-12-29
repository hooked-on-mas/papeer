/**
 * 縦に続けて表示: the geometry of a document's pages laid one under another in one scrolling pane, and which of them
 * is the page being read. Kept apart from React and the DOM so that the rules can be tested.
 */
import { pageWidthFor, ZOOM_FIT_PAGE } from '../zoomLevels.ts';

/** Space between two pages; the same as the padding around them. */
export const STACK_GAP = 16;

export type StackEntry = { id: string; widthPt: number; heightPt: number };
/** A page's box within the stack, border included. `pageWidth` is the page itself. */
export type StackBox = { id: string; top: number; left: number; width: number; height: number; pageWidth: number; ratio: number };
export type StackLayout = { boxes: readonly StackBox[]; width: number; height: number;
  /** The narrowest a whole page is drawn: one smallest zoom for the document, however its pages differ in shape. */
  fitPageWidth: number };

export function stackLayout(pages: readonly StackEntry[], { zoom, fitWidth, fitHeight, border }: {
  zoom: number; fitWidth: number; fitHeight: number; border: number;
}): StackLayout {
  let top = 0, width = 0, fitPageWidth = Infinity;
  const boxes = pages.map(page => {
    const ratio = page.heightPt / page.widthPt, pageWidth = pageWidthFor(zoom, fitWidth, fitHeight, ratio);
    const box = { id: page.id, top, left: 0, width: pageWidth + border * 2, height: pageWidth * ratio + border * 2, pageWidth, ratio };
    top += box.height + STACK_GAP;
    width = Math.max(width, box.width);
    fitPageWidth = Math.min(fitPageWidth, pageWidthFor(ZOOM_FIT_PAGE, fitWidth, fitHeight, ratio));
    return box;
  });
  for (const box of boxes) box.left = (width - box.width) / 2;
  return { boxes, width, height: Math.max(0, top - STACK_GAP), fitPageWidth };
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
