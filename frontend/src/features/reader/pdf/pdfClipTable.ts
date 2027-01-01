export type TableRun = { text: string; left: number; right: number; y: number; height: number };
export type TableFormat = 'TSV' | 'CSV' | 'Markdown';

function cellRun(run: TableRun, baseline: TableRun) {
  const text = run.text.trim();
  if (run.height >= baseline.height * .9 || baseline.y - run.y < baseline.height * .14 || !/^[0-9+−-]+$/.test(text)) return text;
  return Array.from(text, c => '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻'['0123456789+−-'.indexOf(c)]).join('');
}

/** Use whitespace shared by all rows as column boundaries. PDF.js may split
 * a single number into several runs or paint an entire column at a time. */
export function pdfClipTable(runs: TableRun[]): string[][] | undefined {
  if (runs.length < 4) return;
  const em = runs.map(run => run.height).sort((a, b) => a - b)[Math.floor(runs.length / 2)];
  if (!em) return;
  const edges: number[] = [];
  let right = -Infinity;
  for (const run of [...runs].sort((a, b) => a.left - b.left)) {
    if (run.left - right > .75 * em) edges.push(run.left);
    right = Math.max(right, run.right);
  }
  if (edges.length < 2 || edges.length > runs.length / 2) return;

  const rows: { base: TableRun; runs: TableRun[] }[] = [];
  for (const run of [...runs].sort((a, b) => a.y - b.y)) {
    const row = rows[rows.length - 1];
    if (!row || run.y - row.base.y > .55 * em) rows.push({ base: run, runs: [run] });
    else {
      row.runs.push(run);
      // A footnote marker can be the first item encountered in the row.
      if (run.height > row.base.height) row.base = run;
    }
  }
  if (rows.length < 2 || rows.length * edges.length > runs.length * 2) return;
  const counts = edges.map(() => 0);
  const cells = rows.map(({ base, runs }) => {
    const values = edges.map(() => '');
    let column = 0, last: TableRun | undefined;
    for (const run of runs.sort((a, b) => a.left - b.left)) {
      while (column + 1 < edges.length && run.left >= edges[column + 1]) column++;
      if (!values[column]) counts[column]++;
      else if (last && (run.left - last.right > .15 * em || /\s$/.test(last.text) || /^\s/.test(run.text))) values[column] += ' ';
      values[column] += cellRun(run, base);
      last = run;
    }
    return values;
  });
  // Don't promote a paragraph with an indented line or a stray label to a
  // table. Preserve empty cells when surrounding rows establish the grid.
  if (counts.some(count => count < 2) || cells.filter(row => row.filter(Boolean).length >= 2).length < 2) return;
  return cells;
}

export function formatClipTable(rows: string[][], format: TableFormat): string {
  if (format === 'Markdown') {
    const line = (row: string[]) => '| ' + row.map(value => value.replace(/[\\|]/g, '\\$&').replace(/\r?\n/g, '<br>')).join(' | ') + ' |';
    return [line(rows[0]), line(rows[0].map(() => '---')), ...rows.slice(1).map(line)].join('\n');
  }
  if (format === 'TSV') return rows.map(row => row.map(value => value.replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
  return rows.map(row => row.map(value => /[",\r\n]/.test(value)
    ? '"' + value.replace(/"/g, '""') + '"' : value).join(',')).join('\r\n');
}
