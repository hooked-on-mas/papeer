import { useMemo, useState } from 'react';
import { Check, Pencil, RotateCcw } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { formulaPreview } from '../../../components/ui/FormulaPreview';
import { NativeSelect } from '../../../components/ui/native-select';
import { formatTex, type TexFormat, type TexFormatPreference } from '../../../lib/texCopy';
import type { PdfBoxSelection } from './pdfBoxSelection';

export function ClipText({ clip, preference, disabled, copy, quote }: {
  preference?: TexFormatPreference;
  clip: PdfBoxSelection; disabled: boolean; copy(text: string): void; quote(value: PdfBoxSelection): void;
}) {
  const [format, setFormat] = useState<TexFormat>(() => preference?.read() ?? 'inline');
  const [editing, setEditing] = useState(false);
  const [changes, setChanges] = useState<Record<number, string>>({});
  const parts = useMemo(() => clip.math?.parts.map((part, i) => typeof part === 'string'
    ? part : { tex: (changes[i] ?? part.tex).replace(/[\r\n]+/g, ' ').trim() }), [changes, clip.math]);
  const preview = useMemo(() => parts && formulaPreview(parts, format === 'display' || format === 'brackets'), [parts, format]);
  const standalone = parts?.every(part => typeof part !== 'string' || !part.trim());
  const choose = (value: TexFormat) => {
    setFormat(value);
    if (value === 'inline' || value === 'display') preference?.write(value);
  };
  const append = () => {
    // Markdown notes keep their inline math syntax regardless of the clipboard target.
    quote({ text: clip.text, math: parts && { parts, text: formatTex(parts) } });
  };
  return <>
    {parts && preview ? <>
      <div className="space-y-2">
        <div className="flex min-h-9 items-center justify-between touch:min-h-11">
          <span className="text-sm font-medium">数式プレビュー</span>
          <div className="flex gap-1">
            {editing && <Button variant="ghost" size="icon-sm" aria-label="元のTeXに戻す" title="元のTeXに戻す"
              disabled={!Object.keys(changes).length} onClick={() => setChanges({})}><RotateCcw /></Button>}
            <Button variant="ghost" size="icon-sm" aria-label={editing ? '編集を閉じる' : 'TeXを編集'}
              title={editing ? '編集を閉じる' : 'TeXを編集'} aria-expanded={editing} onClick={() => setEditing(!editing)}>
              {editing ? <Check /> : <Pencil />}
            </Button>
          </div>
        </div>
        <div aria-label="数式プレビュー" className={'max-h-[28dvh] overflow-auto rounded-md bg-muted/50 px-4 py-3 leading-loose whitespace-pre-wrap select-text [&_.katex-display]:my-1 ' +
          (editing ? '' : 'md:max-h-[clamp(10rem,calc(100dvh-18rem),65dvh)] ') +
          (standalone ? 'text-center text-[1.375rem]' : 'text-sm break-words')}>{preview.content}</div>
        {clip.math?.partial && <p role="status" className="text-xs text-muted-foreground">
          一部の数式を復元できませんでした。その部分はPDFの文字のまま残ります。
        </p>}
        {editing && <div className="max-h-[26dvh] space-y-2 overflow-auto">
          <p className="text-xs text-muted-foreground">数式の部分だけを区切り記号なしで編集します。</p>
          {parts.map((part, i) => typeof part === 'string' ? null : (
            <textarea key={i} rows={2} className="block w-full resize-y rounded-md border bg-background px-3 py-2 font-mono text-sm leading-5 wrap-anywhere focus-visible:-outline-offset-2 focus-visible:outline-primary"
              aria-label={'TeXの数式 ' + ((i + 1) / 2)} autoComplete="off" autoCapitalize="off" spellCheck={false}
              maxLength={4096} value={changes[i] ?? part.tex}
              onChange={event => setChanges({ ...changes, [i]: event.target.value })} />
          ))}
        </div>}
        {!preview.valid && <p role="alert" className="text-xs text-destructive">数式を表示できません。TeXの記号や括弧を確認してください。</p>}
      </div>
      <label className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        TeXのコピー形式
        <NativeSelect className="h-8 w-auto text-xs" value={format}
          title="$…$ と $$…$$ は次回も使います。他の形式は今回だけです。" onChange={event => choose(event.target.value as TexFormat)}>
          <option value="inline">文中　$…$</option>
          <option value="display">独立　$$…$$</option>
          <option value="none">記号なし</option>
          <option value="parentheses">{'文中　\\(…\\)'}</option>
          <option value="brackets">{'独立　\\[…\\]'}</option>
        </NativeSelect>
      </label>
    </> : <>
      <p className="max-h-[28dvh] overflow-auto rounded-md bg-muted/50 p-3 text-sm break-words whitespace-pre-wrap select-text md:max-h-[60dvh]">{clip.text}</p>
      {clip.missingMathInfo && <p role="status" className="text-xs text-muted-foreground">
        この訳文PDFにはTeX情報がありません。原文で切り抜くか、TeX情報付きの訳文PDFに差し替えてください。
      </p>}
    </>}
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button variant="outline" disabled={disabled || preview?.valid === false} onClick={append}>ノートへ追加</Button>
      <Button variant={parts ? 'outline' : 'default'} title="PDFの文字をそのままコピー" onClick={() => copy(clip.text)}>コピー</Button>
      {parts && <Button disabled={!preview?.valid} onClick={() => copy(formatTex(parts, format))}>TeXでコピー</Button>}
    </div>
  </>;
}
