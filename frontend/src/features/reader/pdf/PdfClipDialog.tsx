import { useCallback, useMemo, useState } from 'react';
import { Image, TextSelect } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import type { DocumentLibraryView } from '../DocumentLibraryView';
import { CaptureDestinationSelect } from '../output/DocumentOutputControls';
import type { CanonicalPdfTextBinding } from './canonicalPdfHighlight';
import type { CaptureBounds } from './canonicalPdfCapturePlan';
import { pdfBoxSelection } from './pdfBoxSelection';

export function PdfClipDialog({ bounds, binding, view, append, dismiss }: {
  bounds: CaptureBounds; binding: CanonicalPdfTextBinding | null; view: DocumentLibraryView;
  append: NonNullable<DocumentLibraryView['noteAppend']>; dismiss(): void;
}) {
  const [asText, setAsText] = useState(false), [error, setError] = useState('');
  const { output } = view;
  const clip = useMemo(() => binding && pdfBoxSelection(binding, bounds), [binding, bounds]);
  const close = () => { dismiss(); view.editor.setTool('select'); };
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); close(); }
    catch { setError('コピーできませんでした。下の文字を選んでコピーしてください。'); }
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
    <DialogContent className="gap-4 sm:max-w-lg">
      <DialogHeader><DialogTitle>切り抜き</DialogTitle></DialogHeader>
      {binding && <div className="flex min-h-16 items-center justify-center overflow-hidden rounded-md border bg-white p-2">
        <canvas ref={preview} aria-label="切り抜くPDFの範囲" className="max-h-36 max-w-full object-contain" />
      </div>}
      <div role="group" aria-label="取り出す形式" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
        <Button variant={asText ? 'ghost' : 'outline'} aria-pressed={!asText} onClick={() => setAsText(false)}>
          <Image />画像</Button>
        <Button variant={asText ? 'outline' : 'ghost'} aria-pressed={asText} disabled={!clip} onClick={() => setAsText(true)}>
          <TextSelect />{clip?.math ? '文字・TeX' : '文字'}</Button>
      </div>
      {asText && clip ? <>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <div className="grid max-h-[28dvh] gap-2 overflow-y-auto rounded-md bg-muted/50 p-3 text-sm break-all select-text">
          <p className="whitespace-pre-wrap">{clip.text}</p>
          {clip.math && <pre className="border-t pt-2 font-mono text-xs leading-5 whitespace-pre-wrap">{clip.math.text}</pre>}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="outline" disabled={disabled} onClick={() => { dismiss(); view.capture(bounds, clip); }}>ノートへ追加</Button>
          <Button variant={clip.math ? 'outline' : 'default'} onClick={() => void copy(clip.text)}>コピー</Button>
          {clip.math && <Button onClick={() => void copy(clip.math!.text)}>TeXでコピー</Button>}
        </div>
      </> : <>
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
    </DialogContent>
  </Dialog>;
}
