import { useCallback, useMemo, useState } from 'react';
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

export function PdfClipDialog({ bounds, binding, view, append, dismiss }: {
  bounds: CaptureBounds; binding: CanonicalPdfTextBinding | null; view: DocumentLibraryView;
  append: NonNullable<DocumentLibraryView['noteAppend']>; dismiss(): void;
}) {
  const [mode, setMode] = useState<'image' | 'text' | 'table'>('image'), [fallback, setFallback] = useState('');
  const { output } = view;
  // Loading a math font can rebuild the PDF text layer. Keep the content the
  // user chose so that a transient missing binding never resets their edits.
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
      const clipboard = binding?.textLayer.ownerDocument.defaultView?.navigator.clipboard;
      if (!clipboard) { setFallback(text); return; }
      await clipboard.writeText(text);
      close();
    }
    catch { setFallback(text); }
  };
  // Just a preview of the underlying PDF. Image export still renders the
  // original resource and selected annotations independently of screen zoom.
  const preview = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas || !binding?.isCurrent()) return;
    const source = binding.canvas, w = source.width * bounds.width, h = source.height * bounds.height;
    const scale = Math.min(2, 960 / w, 360 / h);
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d')?.drawImage(source, source.width * bounds.x, source.height * bounds.y,
      w, h, 0, 0, canvas.width, canvas.height);
  }, [binding, bounds]);
  const note = output.destination === 'note';
  const disabled = !append.canBegin || output.busy;
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className="grid-cols-[minmax(0,1fr)] gap-4 sm:max-w-lg" onChangeCapture={() => setFallback('')}>
      <DialogHeader><DialogTitle>切り抜き</DialogTitle></DialogHeader>
      {binding && <div className="flex min-h-16 items-center justify-center overflow-hidden rounded-md border bg-white p-2">
        <canvas ref={preview} aria-label="切り抜くPDFの範囲" className="max-h-36 max-w-full object-contain" />
      </div>}
      <div role="group" aria-label="取り出す形式" className="grid auto-cols-fr grid-flow-col gap-1 rounded-lg bg-muted p-1">
        <Button variant={mode === 'image' ? 'outline' : 'ghost'} aria-pressed={mode === 'image'} onClick={() => choose('image')}>
          <Image />画像</Button>
        <Button variant={mode === 'text' ? 'outline' : 'ghost'} aria-pressed={mode === 'text'} disabled={!clip} onClick={() => choose('text')}>
          <TextSelect />{clip?.math ? '文字・TeX' : '文字'}</Button>
        {clip?.table && <Button variant={mode === 'table' ? 'outline' : 'ghost'} aria-pressed={mode === 'table'} onClick={() => choose('table')}>
          <Table2 />表</Button>}
      </div>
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
        <Button className="justify-self-end" disabled={disabled} onClick={() => { dismiss(); view.capture(bounds); }}>
          {note ? '画像をノートへ追加' : output.destination === 'clipboard' ? '画像をコピー' : '画像を保存'}
        </Button>
      </>}
      {fallback && <div role="alert" className="space-y-2 text-xs">
        <p>コピーできませんでした。下の文字を選んでコピーしてください。</p>
        <textarea aria-label="コピーする内容" className="w-full rounded-md border p-2 font-mono" readOnly value={fallback}
          onFocus={event => event.currentTarget.select()} />
      </div>}
    </DialogContent>
  </Dialog>;
}
