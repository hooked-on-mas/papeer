import assert from 'node:assert/strict';
import { test } from 'node:test';
import { levelTop, pageInView, pagesNear, STACK_GAP, stackLayout } from '../../../src/features/reader/stack/stackLayout.ts';
import { nearestPage, stackedPages, stackSizes, type StackRow } from '../../../src/features/reader/stack/stackedPages.ts';
import { createGlideMeter, GLIDE_TIME_MS, glideDistance, glideEnded } from '../../../src/features/reader/stack/touchGlide.ts';
import { ZOOM_FIT_PAGE } from '../../../src/features/reader/zoomLevels.ts';
import type { Page } from '../../../src/runtime/edits/contracts.ts';

const A4 = { widthPt: 600, heightPt: 800 }, WIDE = { widthPt: 800, heightPt: 400 };
const layout = (zoom: number, fitHeight = 600) =>
  stackLayout([{ id: 'a', ...A4 }, { id: 'b', ...WIDE }, { id: 'c', ...A4 }], { zoom, fitWidth: 600, fitHeight, border: 1 });

test('pages of different shapes stand one under another, centred, with one smallest zoom for them all', () => {
  const { boxes, width, height, fitPageWidth } = layout(1);
  assert.deepEqual(boxes.map(box => [box.id, box.top, box.left, box.width, box.height]),
    [['a', 0, 0, 602, 802], ['b', 802 + STACK_GAP, 0, 602, 302], ['c', 802 + 302 + STACK_GAP * 2, 0, 602, 802]]);
  assert.equal(width, 602); assert.equal(height, 802 * 2 + 302 + STACK_GAP * 2);
  assert.equal(fitPageWidth, 450);
  const whole = layout(ZOOM_FIT_PAGE).boxes;
  assert.deepEqual(whole.map(box => box.pageWidth), [450, 600, 450]);
  assert.deepEqual(whole.map(box => box.left), [75, 0, 75]);
});

test('only pages near the view are drawn', () => {
  const { boxes } = layout(1);
  assert.deepEqual(pagesNear(boxes, { top: 0, height: 500 }, 0), { first: 0, last: 0 });
  assert.deepEqual(pagesNear(boxes, { top: 0, height: 500 }, 400), { first: 0, last: 1 });
  assert.deepEqual(pagesNear(boxes, { top: 900, height: 500 }, 0), { first: 1, last: 2 });
  assert.deepEqual(pagesNear(boxes, { top: 99999, height: 500 }, 0), { first: 2, last: 2 });
  assert.equal(pagesNear([], { top: 0, height: 500 }, 0), null);
});

test('the page being read is the one that shows most, and either end of the document can be reached', () => {
  const { boxes } = layout(1), view = (top: number, height = 600) => ({ top, height, atStart: false, atEnd: false });
  assert.equal(pageInView(boxes, view(0), 'a'), 'a');
  assert.equal(pageInView(boxes, view(640), 'a'), 'b');
  assert.equal(pageInView(boxes, view(1100), 'b'), 'c');
  // Three short pages in view at once: the present one stays, except at the start and the end.
  const small = layout(ZOOM_FIT_PAGE, 200).boxes, all = { top: 0, height: 900, atStart: false, atEnd: false };
  assert.equal(pageInView(small, all, 'b'), 'b');
  assert.equal(pageInView(small, { ...all, atStart: true }, 'b'), 'a');
  assert.equal(pageInView(small, { ...all, atEnd: true }, 'b'), 'c');
  assert.equal(pageInView([], all, 'a'), null);
});

const pdfPage = (resourceId: string, number: number, size = A4): Page => ({ id: `${resourceId}${number}`, backgroundRevision: 'r', lifecycleVersion: 'v', annotationVersion: 'a', ...size,
  background: { kind: 'pdf', resourceId, sourceRevision: 's', pdfPage: number }, annotations: [] });
const row = (number: number, translated: Page | null = pdfPage('ja', number)): StackRow =>
  ({ id: `en${number}`, original: pdfPage('en', number), translated, missing: 'none' });

test('in 左右 both sides have every row, and a page without a translation leaves its place empty', () => {
  const rows = [row(1), row(2, null), row(3)], both = stackedPages(rows, 'split')!;
  assert.deepEqual(both.original!.map(entry => [entry.id, entry.page?.id, entry.beside?.id]), [['en1', 'en1', 'ja1'], ['en2', 'en2', undefined], ['en3', 'en3', 'ja3']]);
  assert.deepEqual(both.translated!.map(entry => [entry.id, entry.page?.id, entry.missing]), [['en1', 'ja1', undefined], ['en2', undefined, 'none'], ['en3', 'ja3', undefined]]);
  // One side alone has only its own pages.
  const alone = stackedPages(rows, 'translated')!;
  assert.deepEqual(alone.translated!.map(entry => entry.id), ['en1', 'en3']); assert.equal(alone.original, null);
  // Pages from two files cannot be drawn in one pane, and there is nothing to pair without a translation.
  assert.equal(stackedPages([row(1), row(2, pdfPage('other', 2))], 'split'), null);
  assert.ok(stackedPages([row(1), row(2, pdfPage('other', 2))], 'original'));
  assert.equal(stackedPages([row(1, null), row(2, null)], 'split'), null);
  assert.equal(nearestPage(both.translated!, 'en2')!.id, 'en1');
  assert.equal(nearestPage([...both.translated!].slice(1), 'en2')!.id, 'en3');
});

test('pages of different shapes stand level in 左右, each row as tall as the taller page', () => {
  const both = stackedPages([row(1, pdfPage('ja', 1, WIDE)), row(2, null), row(3)], 'split')!;
  const of = (surface: 'original' | 'translated', fitWidth = 600) => stackLayout(stackSizes(both[surface]!), { zoom: 1, fitWidth, fitHeight: 600, border: 1 });
  const original = of('original'), translated = of('translated');
  assert.deepEqual(translated.boxes.map(box => box.top), original.boxes.map(box => box.top));
  assert.deepEqual(translated.boxes.map(box => box.height), [302, 802, 802]);
  assert.deepEqual([translated.width, translated.height, translated.fitPageWidth], [original.width, original.height, original.fitPageWidth]);
  assert.equal(levelTop(original, translated, 1234), 1234);
  // The panes may differ by a pixel: the same part of the same row is found, not the same number of pixels.
  const narrower = of('translated', 599), third = original.boxes[2], same = narrower.boxes[2];
  for (const [top, expected] of [[third.top, same.top], [third.top + third.row / 2, same.top + same.row / 2], [third.top - 4, same.top - 4], [-16, -16]])
    assert.ok(Math.abs(levelTop(original, narrower, top) - expected) < 1e-6);
});

test('a finger that leaves in motion throws the page, and one that has rested does not', () => {
  const meter = createGlideMeter();
  for (let i = 0; i <= 5; i++) meter.add({ x: 100, y: 500 - i * 16, time: i * 16 });
  assert.deepEqual(meter.release(84), { x: 0, y: -1 });
  assert.equal(meter.release(85), null);
  for (let i = 0; i <= 5; i++) meter.add({ x: 100, y: 500 - i * 16, time: i * 16 });
  assert.equal(meter.release(80 + 200), null);
  // Only the end of the movement counts: a quick start that slows down leaves slowly.
  meter.add({ x: 0, y: 0, time: 0 }); meter.add({ x: 0, y: 400, time: 100 });
  for (let i = 1; i <= 10; i++) meter.add({ x: 0, y: 400 + i, time: 100 + i * 20 });
  assert.deepEqual(meter.release(300), { x: 0, y: .05 });
  meter.add({ x: 0, y: 0, time: 0 }); meter.reset(); assert.equal(meter.release(1), null);
  assert.equal(glideDistance(2, 0), 0); assert.ok(Math.abs(glideDistance(2, 1e6) - 2 * GLIDE_TIME_MS) < 1e-6);
  assert.equal(glideEnded({ x: 0, y: 2 }, 100), false); assert.equal(glideEnded({ x: 0, y: 2 }, 5000), true);
});
