import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ToolbarItems } from '../../workspace/WorkspaceHeaderSlot';
import { Button } from '../../../components/ui/button';
import { MarkdownEditor } from './MarkdownEditor';
import { noteSaveStatus } from '../useNoteAutosave';

export type MarkdownEditorPanelProps = {
  content: string; dirty: boolean; saving: boolean; durable: boolean; error: string;
  externalVersion?: number; revealEnd?: number;
  statePort?: ComponentProps<typeof MarkdownEditor>['statePort'];
  onChange(content: string): void; onBlur(): void; onRetry(): void;
  renderPreview(content: string): ReactNode;
  renderTemplates?: (content: string, insert: (text: string) => void) => ReactNode;
  showStatus?: boolean; recoveredDrafts?: readonly string[]; onClearRecovered?: () => void;
  /** For notes that are mostly read, such as a generated summary. */
  startInPreview?: boolean;
  /** The connection reports failures through error; rejection suppresses the success notice. */
  saveCopy?: () => Promise<void>;
};

/** Presentation shared by Markdown connections; persistence and editor ownership stay with the caller. */
export function MarkdownEditorPanel({ content, dirty, saving, durable, error, externalVersion, revealEnd,
  statePort, onChange, onBlur, onRetry, renderPreview, renderTemplates, showStatus = true,
  recoveredDrafts = [], onClearRecovered, saveCopy, startInPreview = false }: MarkdownEditorPanelProps) {
  const [preview, setPreview] = useState(startInPreview);
  const [copyNotice, setCopyNotice] = useState('');
  const [searchRequest, setSearchRequest] = useState(0);
  useEffect(() => { if (revealEnd) setPreview(false); }, [revealEnd]);
  return <div className="flex min-h-0 flex-1 flex-col bg-card">
    {recoveredDrafts.length > 0 && <details className="mx-3 mt-3 rounded-lg bg-muted p-3 text-xs"><summary className="cursor-pointer font-medium">以前の下書きを復元しました</summary>
      <p className="mt-1 text-muted-foreground">元の版が記録されていない下書きです。内容を確認し、必要な部分をノートへコピーしてください。</p>
      {recoveredDrafts.map((draft, index) => <textarea key={index} readOnly aria-label={`復元した下書き ${index + 1}`} value={draft} className="mt-2 min-h-28 w-full rounded-md border bg-card p-2" />)}
      {onClearRecovered && <Button type="button" variant="outline" size="xs" className="mt-2" onClick={onClearRecovered}>確認した下書きを削除</Button>}
    </details>}
    <ToolbarItems>
      {renderTemplates?.(content, value => { onChange(`${content.trimEnd()}\n\n${value}\n`); setPreview(false); })}
      {!preview && <Button type="button" variant="ghost" size="sm" aria-label="検索・置換" title="検索・置換" onClick={() => setSearchRequest(value => value + 1)}>
        <Search /><span className="hidden @min-[44rem]/note:inline">検索・置換</span></Button>}
      {showStatus && <span role="status" className="text-xs text-muted-foreground">{noteSaveStatus({ saving, dirty, durable })}</span>}
      <div className="ml-auto inline-flex shrink-0 items-center rounded-lg bg-muted p-0.5 text-xs">
        {([[false, '編集'], [true, 'プレビュー']] as const).map(([value, label]) => (
          <button key={label} type="button" aria-pressed={preview === value} onClick={() => setPreview(value)}
            className={cn('h-7 rounded-md px-3 whitespace-nowrap transition-colors touch:h-9',
              preview === value ? 'bg-card font-semibold text-primary shadow-[0_1px_2px_oklch(0.2_0.03_168/0.16)]' : 'text-muted-foreground hover:text-foreground')}>{label}</button>
        ))}
      </div>
    </ToolbarItems>
    {error && <div role="alert" className="mx-3 flex flex-wrap items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <span>{error}</span><Button type="button" variant="outline" size="xs" onClick={onRetry}>再試行</Button>
      {saveCopy && <Button type="button" variant="outline" size="xs" onClick={() => { void saveCopy().then(() => setCopyNotice('下書きを別ノートに保存しました。')).catch(() => undefined); }}>下書きを別ノートとして保存</Button>}
    </div>}
    {copyNotice && <p role="status" className="px-3 text-xs text-muted-foreground">{copyNotice}</p>}
    {preview ? <div className="min-h-0 flex-1 overflow-auto px-5 pt-3 pb-16">{renderPreview(content)}</div>
      : <MarkdownEditor statePort={statePort} externalVersion={externalVersion} revealEnd={revealEnd} searchRequest={searchRequest} value={content} onChange={onChange} onBlur={onBlur} />}
  </div>;
}
