import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTex } from '../../../src/lib/texCopy.ts';
import { formatClipTable, pdfClipTable } from '../../../src/features/reader/pdf/pdfClipTable.ts';

test('TeX copy wraps each formula, keeping nested scripts and surrounding text', () => {
  const equation = '\\mathbb{R}^{n_{\\theta}}';
  const parts = ['空間', { tex: equation }, 'の点', { tex: 'x' }, '。'];
  assert.equal(formatTex(parts), '空間$' + equation + '$の点$x$。');
  assert.equal(formatTex(parts, 'display'), '空間$$' + equation + '$$の点$$x$$。');
  assert.equal(formatTex(parts, 'none'), '空間' + equation + 'の点x。');
  assert.equal(formatTex(parts, 'parentheses'), '空間\\(' + equation + '\\)の点\\(x\\)。');
  assert.equal(formatTex(parts, 'brackets'), '空間\\[' + equation + '\\]の点\\[x\\]。');
});

const run = (text: string, left: number, y: number, width = 12) => ({ text, left, right: left + width, y, height: 10 });

test('table extraction follows visual columns, joins decimals and preserves a blank cell', () => {
  const runs = [run('A', 5, 0), run('a', 5, 16), run('b', 5, 32),
    run('B', 55, 0), run('2', 55, 33, 5), run('.', 60, 32, 2), run('5', 62, 32, 5),
    run('C', 115, 0), run('1', 115, 16), run('3', 115, 32)];
  assert.deepEqual(pdfClipTable(runs), [['A', 'B', 'C'], ['a', '', '1'], ['b', '2.5', '3']]);
  assert.equal(pdfClipTable(runs.filter(r => r.y === 0)), undefined);
  assert.equal(pdfClipTable([run('Same', 1, 0), run('sentence', 16, 0), run('next', 1, 14), run('line', 17, 14)]), undefined);
});

test('table copy escapes delimiters for CSV and Markdown and retains Unicode', () => {
  const cells = [['種類', '値'], ['a|b', '1,200'], ['"x"', 'β']];
  assert.equal(formatClipTable(cells, 'TSV'), '種類\t値\na|b\t1,200\n"x"\tβ');
  assert.equal(formatClipTable(cells, 'CSV'), '種類,値\r\na|b,"1,200"\r\n"""x""",β');
  assert.equal(formatClipTable(cells, 'Markdown'), '| 種類 | 値 |\n| --- | --- |\n| a\\|b | 1,200 |\n| "x" | β |');
});

test('raised signs and digits in a numeric table stay in the exponent', () => {
  const runs = [run('A', 5, 0), run('B', 40, 0), run('a', 5, 14), run('10', 40, 14),
    { ...run('−', 52, 11, 4), height: 7 }, { ...run('3', 56, 11, 4), height: 7 }];
  assert.deepEqual(pdfClipTable(runs), [['A', 'B'], ['a', '10⁻³']]);
});
