import { lazy, StrictMode, Suspense, useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { BootstrapConnection } from '../../features/bootstrap/BootstrapConnection';
import { createDesktopBootstrapHost, type DesktopBootstrapHost } from './bootstrapEntry';
import { installTauriCloseRequests } from './desktopWindowClose';

const DesktopDocumentLibrary = lazy(() => import('./DocumentLibraryView').then(module => ({ default: module.DesktopDocumentLibrary })));
const DesktopMarkdownLibrary = lazy(() => import('./MarkdownLibraryView').then(module => ({ default: module.DesktopMarkdownLibrary })));

/**
 * The webview's own zoom stays enabled only so touchpad pinch reaches the reader as Ctrl+wheel;
 * everywhere else it must not scale the whole app (same rule as the previous shell).
 */
function useBlockWebviewZoom(): void {
  useEffect(() => {
    const onWheel = (event: WheelEvent) => { if (event.ctrlKey || event.metaKey) event.preventDefault(); };
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && ['+', '-', '=', '0', ';'].includes(event.key)) event.preventDefault();
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    return () => { window.removeEventListener('wheel', onWheel); window.removeEventListener('keydown', onKeyDown); };
  }, []);
}

const LAST_LOCAL = 'papeer.last-library-local';
// Only a convenience: without storage the app just starts at the list.
const lastLocal = {
  read() { try { const value = window.localStorage.getItem(LAST_LOCAL); return value === '1' ? true : value === '0' ? false : null; } catch { return null; } },
  write(local: boolean) { try { window.localStorage.setItem(LAST_LOCAL, local ? '1' : '0'); } catch { /* start at the list */ } },
};

export function DesktopBootstrapApp({ host }: { host: DesktopBootstrapHost }) {
  useBlockWebviewZoom();
  const closeState = useSyncExternalStore(host.close.subscribe, host.close.getSnapshot, host.close.getSnapshot);
  return <div className="h-dvh w-full">
    <Suspense fallback={<p role="status">編集画面を起動しています…</p>}>
      <BootstrapConnection session={host.session} lastLocal={lastLocal}
        renderDocument={binding => <DesktopDocumentLibrary binding={binding} />}
        renderMarkdown={(binding, embedded) => <DesktopMarkdownLibrary binding={binding} embedded={embedded} />} />
    </Suspense>
    <Dialog open={closeState === 'confirm-unsynced'} onOpenChange={open => { if (!open) host.close.dismiss(); }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>同期できていません。このまま閉じますか？</DialogTitle>
          <DialogDescription>まだ送っていない変更はこの端末に保存されています。次に開いて Google にログインしたときに同期します。</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => host.close.dismiss()}>キャンセル</Button>
          <Button type="button" onClick={() => { void host.close.confirm(); }}>このまま閉じる</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {closeState === 'refused' && <div role="alert" className="fixed bottom-2 left-2 z-[60] flex items-center gap-2 rounded-lg bg-popover p-2.5 pl-4 text-sm shadow-float">
      <span>入力を確定または取り消し、保存を確認してから終了してください。</span>
      <button type="button" className="rounded-md border border-input px-2.5 py-1 hover:bg-muted" onClick={() => host.close.dismiss()}>閉じる</button>
    </div>}
    {closeState === 'failed' && <div role="alert" className="fixed bottom-2 left-2 z-[60] flex items-center gap-2 rounded-lg bg-popover p-2.5 pl-4 text-sm shadow-float">
      <span>終了を完了できませんでした。もう一度お試しください。</span>
      <button type="button" className="rounded-md border border-input px-2.5 py-1 hover:bg-muted" onClick={() => host.close.dismiss()}>閉じる</button>
    </div>}
  </div>;
}

/** Normal PC entry: no arguments, no window binding. The host and its close handlers live as long as the window. */
export async function mountDesktopBootstrapApp(container: HTMLElement = document.getElementById('root')!) {
  const host = createDesktopBootstrapHost();
  const root = createRoot(container);
  root.render(<StrictMode><DesktopBootstrapApp host={host} /></StrictMode>);
  // Failing to listen must not stop the editor; the page lifecycle guards still apply.
  void installTauriCloseRequests(host.close).catch(() => undefined);
  return root;
}
