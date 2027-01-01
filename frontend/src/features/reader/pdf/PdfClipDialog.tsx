import { useMemo, useState } from 'react';
import { Image, Table2, TextSelect } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import type { DocumentLibraryView } from '../DocumentLibraryView';
import { CaptureDestinationSelect } from '../output/DocumentOutputControls';
import type { CanonicalPdfTextBinding } from './canonicalPdfHighlight';
import type { CaptureBounds } from './canonicalPdfCapturePlan';
import { pdfBoxSelection, type PdfBoxSelection } from './pdfBoxSelection';
import { ClipText } from './ClipText';
import { ClipTable } from './ClipTable';
import { PdfClipPreview } from './PdfClipPreview';

export function PdfClipDialog({ bounds, binding, view, append, dismiss }: {
  bounds: CaptureBounds; binding: CanonicalPdfTextBinding | null; view: DocumentLibraryView;
  append: NonNullable<DocumentLibraryView['noteAppend']>; dismiss(): void;
}) {
  const [mode, setMode] = useState<'image' | 'text' | 'table'>('image'), [fallback, setFallback] = useState('');
  const { output } = view;
  // Resizing or loading math fonts can rebuild the text layer. Keep the preview,
  // clipboard window and edits available without reading from a stale text layer.
  const [initialBinding] = useState(binding);
  const preview = binding ?? initialBinding;
  const [selection, setSelection] = useState<PdfBoxSelection | null>(null);
  const clip = useMemo(() => selection ?? (binding && pdfBoxSelection(binding, bounds)), [selection, binding, bounds]);
  const choose = (value: typeof mode) => {
    if (value !== 'image') setSelection(clip);
    setFallback('');
    setMode(value);
  };
  const close = () => { dismiss(); view.editor.setTool('select'); };
  const copy = async (text: string) => {
    try {
      const clipboard = preview?.textLayer.ownerDocument.defaultView?.navigator.clipboard;
      if (!clipboard) { setFallback(text); return; }
      await clipboard.writeText(text);
      close();
    }
    catch { setFallback(text); }
  };
  const note = output.destination === 'note';
  const disabled = !append.canBegin || output.busy;
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className={'grid-cols-[minmax(0,1fr)] items-start gap-4 p-4 sm:p-6 ' +
      (preview ? 'sm:max-w-[min(76rem,calc(100vw-2rem))] md:grid-cols-2 md:gap-x-6 md:pt-3' : 'sm:max-w-lg')}
      onChangeCapture={() => setFallback('')}>
      <DialogHeader className="self-center"><DialogTitle>切り抜き</DialogTitle></DialogHeader>
      {preview && <PdfClipPreview binding={preview} bounds={bounds} />}
      <div role="group" aria-label="取り出す形式" className={'flex gap-1 rounded-lg bg-muted p-1 [&>button]:flex-1 [&>button]:px-2 ' +
        (preview ? 'md:col-start-2 md:row-start-1 md:mr-10' : '')}>
        <Button variant={mode === 'image' ? 'outline' : 'ghost'} aria-pressed={mode === 'image'} onClick={() => choose('image')}>
          <Image />画像</Button>
        <Button variant={mode === 'text' ? 'outline' : 'ghost'} aria-pressed={mode === 'text'} disabled={!clip} onClick={() => choose('text')}>
          <TextSelect />{clip?.math ? '文字・TeX' : '文字'}</Button>
        {clip?.table && <Button variant={mode === 'table' ? 'outline' : 'ghost'} aria-pressed={mode === 'table'} onClick={() => choose('table')}>
          <Table2 />表</Button>}
      </div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
        {selection && <div hidden={mode !== 'text'} className="space-y-4">
          <ClipText clip={selection} preference={output.texFormat} disabled={disabled} copy={copy}
            quote={value => { dismiss(); view.capture(bounds, value); }} />
        </div>}
        {selection?.table && <div hidden={mode !== 'table'} className="space-y-3">
          <ClipTable rows={selection.table} copy={copy} />
        </div>}
        {mode === 'image' && <>
          {!clip && <p className="text-xs text-muted-foreground">この範囲には取り出せるPDFの文字がありません。</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CaptureDestinationSelect output={output} />
            <label className="inline-flex min-h-8 items-center gap-1.5 text-xs">
              <input type="checkbox" className="size-4" disabled={disabled}
                checked={note ? append.includeInk : output.includeAnnotations}
                onChange={event => (note ? append.changeIncludeInk : output.setIncludeAnnotations)(event.target.checked)} />
              {note ? '手書き・図形を含める' : '注釈を含める'}
            </label>
          </div>
          {preview && (note ? append.includeInk : output.includeAnnotations) &&
            <p className="text-xs text-muted-foreground">プレビューはPDFのみです。{note ? '手書き・図形' : '注釈'}は出力画像に含まれます。</p>}
          <Button className="justify-self-end" disabled={disabled} onClick={() => { dismiss(); view.capture(bounds); }}>
            {note ? '画像をノートへ追加' : output.destination === 'clipboard' ? '画像をコピー' : '画像を保存'}
          </Button>
        </>}
        {fallback && <div role="alert" className="space-y-2 text-xs">
          <p>コピーできませんでした。下の文字を選んでコピーしてください。</p>
          <textarea aria-label="コピーする内容" className="w-full rounded-md border p-2 font-mono" readOnly value={fallback}
            onFocus={event => event.currentTarget.select()} />
        </div>}
      </div>
    </DialogContent>
  </Dialog>;
}
