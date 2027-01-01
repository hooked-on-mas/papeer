import { useState } from 'react';
import { Check, Pencil } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { NativeSelect } from '../../../components/ui/native-select';
import { formatClipTable, type TableFormat } from './pdfClipTable';

export function ClipTable({ rows, copy }: { rows: string[][]; copy(text: string): void }) {
  const [format, setFormat] = useState<TableFormat>('TSV');
  const [editing, setEditing] = useState(false);
  const [cells, setCells] = useState(rows);
  const change = (r: number, c: number, value: string) => {
    const updated = cells.slice();
    updated[r] = cells[r].slice();
    updated[r][c] = value;
    setCells(updated);
  };
  // Some PDFs encode digits and decimal points as unrelated math glyphs.
  const suspect = cells.some(row => row.some(cell => /[\p{Cc}�]|\d\p{L}+\d/u.test(cell)));
  return <>
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>{cells.length}行 × {cells[0].length}列{format === 'Markdown' && '（1行目が見出し）'}</span>
      <Button variant="ghost" size="icon-sm" aria-label={editing ? '表の編集を閉じる' : '表を編集'}
        title={editing ? '表の編集を閉じる' : '表を編集'} aria-pressed={editing} onClick={() => setEditing(!editing)}>
        {editing ? <Check /> : <Pencil />}
      </Button>
    </div>
    {suspect && <p role="status" className="text-xs text-muted-foreground">数字や記号が正しく読み取れていない可能性があります。元の表と照らし合わせてください。</p>}
    <div className="max-h-[30dvh] overflow-auto rounded-md border md:max-h-[clamp(10rem,calc(100dvh-20rem),60dvh)]">
      <table className="w-full border-collapse text-left text-xs whitespace-nowrap select-text" aria-label="取り出した表">
        <tbody>{cells.map((row, r) =>
          <tr key={r} className="border-b last:border-none even:bg-muted/50">
            {row.map((cell, c) => <td key={c} className="border-r px-2 py-2 last:border-none">
              {editing ? <input aria-label={r + 1 + '行' + (c + 1) + '列'} value={cell}
                className="min-w-14 rounded-sm border bg-background p-1" size={Math.min(32, Math.max(6, cell.length))}
                onChange={event => change(r, c, event.target.value)} /> : cell}
            </td>)}
          </tr>)}</tbody>
      </table>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <NativeSelect className="w-auto" aria-label="表のコピー形式" value={format}
        onChange={event => setFormat(event.target.value as TableFormat)}>
        <option value="TSV">TSV（タブ区切り）</option>
        <option value="CSV">CSV（カンマ区切り）</option>
        <option value="Markdown">Markdown</option>
      </NativeSelect>
      <Button onClick={() => copy(formatClipTable(cells, format))}>{format}でコピー</Button>
    </div>
  </>;
}
