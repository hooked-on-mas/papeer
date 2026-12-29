import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageInView, pagesNear, STACK_GAP, stackLayout } from '../../../src/features/reader/stack/stackLayout.ts';
import { createGlideMeter, GLIDE_TIME_MS, glideDistance, glideEnded } from '../../../src/features/reader/stack/touchGlide.ts';
import { ZOOM_FIT_PAGE } from '../../../src/features/reader/zoomLevels.ts';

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
