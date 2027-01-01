import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PagePictures, untilAtRest, type PictureSpec } from '../../../src/features/reader/pdf/pagePictures.ts';

const spec = (pdfPage: number, width = 600): PictureSpec => ({ pdfPage, widthPt: 600, heightPt: 800, width, pixelRatio: 2 });
const wait = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

function setup() {
  const released: string[] = [], asked: string[] = [], jobs = new Map<string, (canvas: string | null) => void>(), cancelled: string[] = [];
  const state = { busy: false };
  const pictures = new PagePictures<string>({ release: canvas => { released.push(canvas); } });
  const draw = (value: PictureSpec) => {
    const name = `${value.pdfPage}@${value.width}`; asked.push(name);
    return { result: new Promise<string | null>(resolve => jobs.set(name, resolve)), cancel: () => { cancelled.push(name); } };
  };
  return { pictures, draw, released, asked, jobs, cancelled, state };
}

test('the pages beside the one being read are drawn one at a time, the likelier first, and only those are held', async () => {
  const { pictures, draw, released, asked, jobs } = setup();
  pictures.keep(spec(2), () => 'two'); pictures.prepare(2, [spec(3), spec(1)], draw, 0);
  await wait(); assert.deepEqual(asked, ['3@600']);
  jobs.get('3@600')!('three'); await wait(); assert.deepEqual(asked, ['3@600', '1@600']);
  jobs.get('1@600')!('one'); await wait();
  assert.deepEqual([1, 2, 3].map(page => pictures.at(page)), ['one', 'two', 'three']);
  // Turned to page 3: what is there is used, page 1 is let go and page 4 is drawn.
  pictures.pause(); assert.equal(pictures.at(3), 'three');
  pictures.keep(spec(3), () => assert.fail('it has a picture already')); pictures.prepare(3, [spec(4), spec(2)], draw, 0);
  assert.deepEqual(released, ['one']);
  await wait(); jobs.get('4@600')!('four'); await wait();
  assert.deepEqual(asked, ['3@600', '1@600', '4@600']);
  pictures.clear(); assert.deepEqual(released.sort(), ['four', 'one', 'three', 'two']);
  assert.equal(pictures.at(3), null);
});

test('a drawing that is no longer wanted is cancelled, and its late result is let go', async () => {
  const { pictures, draw, released, jobs, cancelled } = setup();
  pictures.prepare(1, [spec(2)], draw, 0); await wait();
  pictures.pause(); assert.deepEqual(cancelled, ['2@600']);
  jobs.get('2@600')!('late'); await wait();
  assert.equal(pictures.at(2), null); assert.deepEqual(released, ['late']);
});

test('a paper that is put aside holds the page that was being read and nothing else', async () => {
  const { pictures, draw, released, jobs } = setup();
  pictures.keep(spec(2), () => 'two'); pictures.prepare(2, [spec(3)], draw, 0); assert.equal(pictures.busy, true);
  await wait(); jobs.get('3@600')!('three'); await wait(); assert.equal(pictures.busy, false);
  pictures.rest(); assert.deepEqual(released, ['three']); assert.equal(pictures.at(2), 'two');
  // The other language is drawn for one page alone; the page read before goes.
  pictures.prepare(5, [spec(5)], draw, 0); assert.deepEqual(released, ['three', 'two']);
  await wait(); jobs.get('5@600')!('five'); await wait(); pictures.rest(); assert.equal(pictures.at(5), 'five');
});

test('another zoom keeps the old picture until the new one is drawn', async () => {
  const { pictures, draw, released, jobs } = setup();
  pictures.prepare(1, [spec(2)], draw, 0); await wait(); jobs.get('2@600')!('small'); await wait();
  pictures.prepare(1, [spec(2, 1200)], draw, 0); await wait(); assert.equal(pictures.at(2), 'small');
  jobs.get('2@1200')!('large'); await wait();
  assert.equal(pictures.at(2), 'large'); assert.deepEqual(released, ['small']);
});

test('nothing is drawn while a pen is down, and a page that cannot be drawn is not asked for again', async () => {
  const { pictures, draw, asked, jobs, state } = setup();
  state.busy = true; pictures.prepare(1, [spec(2), spec(3)], draw, 0, () => state.busy); await wait(); assert.deepEqual(asked, []);
  state.busy = false; await wait(); assert.deepEqual(asked, ['2@600']);
  jobs.get('2@600')!(null); await wait(); assert.deepEqual(asked, ['2@600', '3@600']);
  jobs.get('3@600')!('three'); await wait(); assert.deepEqual(asked, ['2@600', '3@600']);
});

test('drawing ahead waits through the gaps between strokes, not after a page was turned without one', () => {
  let time = 0, down = false; const busy = untilAtRest(() => down, 600, () => time);
  assert.equal(busy(), false);
  for (let stroke = 0; stroke < 5; stroke++) { down = true; assert.equal(busy(), true); time += 150; busy(); down = false; time += 90; assert.equal(busy(), true); }
  time += 500; assert.equal(busy(), true); time += 100; assert.equal(busy(), false);
});
