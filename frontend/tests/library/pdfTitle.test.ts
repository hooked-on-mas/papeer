import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choosePdfTitle, titleFromMetadata, titleFromTextItems, type PdfTextItem } from '../../src/features/library/pdfTitle.ts';

const item = (str: string, size: number, y: number, hasEOL = false): PdfTextItem => ({ str, transform: [size, 0, 0, size, 40, y], height: size, hasEOL });
const body = (y: number) => item('Lorem ipsum dolor sit amet, consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore.', 9, y, true);

test('metadata Title is used when it reads like a title', () => {
  assert.equal(titleFromMetadata('  Task planner design\n for an excavator ', 'a.pdf'), 'Task planner design for an excavator');
});
test('metadata Title that is empty, short, a file name or application residue is rejected', () => {
  for (const bad of ['', '   ', 'Short', 'untitled', 'Untitled document', 'Microsoft Word - report.docx', 'paper final.docx', 'Halbach2018', 'Halbach 2018.pdf', 'a'.repeat(250), '1234567890 -- --', undefined, 42]) {
    assert.equal(titleFromMetadata(bad, 'Halbach 2018.pdf'), null, String(bad));
  }
  assert.equal(titleFromMetadata('Material grade-based planning', 'Material grade-based planning.pdf'), null);
});

test('a Japanese metadata Title without spaces is used', () => {
  assert.equal(titleFromMetadata('掘削機の作業計画に関する研究', 'a.pdf'), '掘削機の作業計画に関する研究');
  assert.equal(titleFromMetadata('Halbach2018', 'a.pdf'), null);
});

test('the largest consecutive lines on page 1 are the title, even over a journal header in near-equal type', () => {
  const items = [
    item('Contents lists available at ScienceDirect', 8, 726, true), item('Automation in Construction', 13.9, 696, true),
    item('Task planning strategy and path similarity analysis for an autonomous', 13.4, 618, true), item('excavator', 13.4, 601, true),
    item('Jeonghwan Kim', 10.6, 579, true), body(500), body(488), body(476),
  ];
  assert.equal(titleFromTextItems(items), 'Task planning strategy and path similarity analysis for an autonomous excavator');
});
test('a title split into several text items on one baseline, with a trailing footnote mark', () => {
  const items = [item('Planning Dragline Positioning ', 17, 700), item('Sequence', 17, 700, true), item('⋆', 12, 704, true), body(600), body(588), body(576)];
  assert.equal(titleFromTextItems(items), 'Planning Dragline Positioning Sequence');
});
test('banners that are not titles are skipped for the next size down', () => {
  const items = [item('Preprint not peer reviewed', 70, 61, true), item('Risk-Aware Scheduling under Geological Uncertainty', 20, 700, true), item('Roberto Noriega and Jeff Boisvert', 12, 650, true), body(500), body(488)];
  assert.equal(titleFromTextItems(items), 'Risk-Aware Scheduling under Geological Uncertainty');
});
test('nothing larger than body text, or only too short or too long text, gives null', () => {
  assert.equal(titleFromTextItems([body(700), body(688), body(676)]), null);
  assert.equal(titleFromTextItems([item('Title', 20, 700, true), body(600), body(588), body(576)]), null);
  assert.equal(titleFromTextItems([item('word '.repeat(60), 20, 700, true), body(600), body(588), body(576)]), null);
  assert.equal(titleFromTextItems([]), null);
});
test('the metadata Title wins over the page text, which is used otherwise', () => {
  const items = [item('A title that comes from the page text', 18, 700, true), body(600), body(588), body(576)];
  assert.equal(choosePdfTitle({ title: 'A title from the metadata of the file', firstPageItems: items }, 'x.pdf'), 'A title from the metadata of the file');
  assert.equal(choosePdfTitle({ title: 'untitled', firstPageItems: items }, 'x.pdf'), 'A title that comes from the page text');
  assert.equal(choosePdfTitle({}, 'x.pdf'), null);
});
