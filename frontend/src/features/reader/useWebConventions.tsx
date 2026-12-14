import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { BrowserHostContext } from './BrowserHostContext';
import type { ContentNavigationSession } from './navigation/ContentNavigationSession';
import { createBrowserHistoryBridge } from './navigation/browserHistoryBridge';
import { hasOpenOverlay, isPlainEscape, isSaveShortcut, isSearchShortcut, type EscapeAction } from './webConventionKeys';

const APP_NAME = 'Papeer';
const NOTICE_MS = 2500;
const page = { querySelectorAll: (selector: string) => document.querySelectorAll(selector) };

/** "<title> — Papeer" while a document is open; the title from before the mount comes back on unmount. */
export function useDocumentTitle(title: string | null): void {
  const host = useContext(BrowserHostContext);
  useEffect(() => {
    if (!host) return;
    const previous = host.getTitle();
    return () => host.setTitle(previous);
  }, [host]);
  useEffect(() => { host?.setTitle(title?.trim() ? `${title.trim()} — ${APP_NAME}` : APP_NAME); }, [host, title]);
}

/** The browser's back button steps back through the opened documents instead of leaving the app. */
export function useBrowserHistoryBridge(navigation: ContentNavigationSession): void {
  const host = useContext(BrowserHostContext);
  useEffect(() => {
    if (!host) return;
    const bridge = createBrowserHistoryBridge({
      history: host.history, window: host.window,
      canGoBack: () => navigation.getSnapshot().back.length > 0,
      backStack: () => navigation.getSnapshot().back,
      goBack: () => navigation.back(),
    });
    const release = navigation.subscribe(bridge.sync);
    return () => { release(); bridge.dispose(); };
  }, [host, navigation]);
}

/** Ctrl/Cmd+S shows where saving is reported instead of the browser's "save page" dialog. */
export function useSaveShortcutNotice(): ReactNode {
  const [visible, setVisible] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSaveShortcut(event)) return;
      event.preventDefault();
      setVisible(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setVisible(false), NOTICE_MS);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => { window.removeEventListener('keydown', onKeyDown, true); window.clearTimeout(timer.current); };
  }, []);
  return visible
    ? <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex justify-center px-4">
      <p role="status" className="rounded-md border bg-background px-3 py-2 text-sm text-foreground shadow-md">自動で保存しています。保存・同期の状態は右上に表示されます。</p>
    </div>
    : null;
}

/** "/" moves to the library search box, unless text is being typed or a dialog or menu is open. */
export function useSearchShortcut(run: () => void): void {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSearchShortcut(event) || hasOpenOverlay(page)) return;
      event.preventDefault();
      latest.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}

/**
 * Esc closes the narrow-screen catalog overlay, else leaves the focus display, after everything that
 * closes with Esc on its own (dialogs, menus, text selection, inputs). The overlay check is taken before
 * any handler runs, because a menu closed by its own Esc handler is already gone when this one runs.
 */
export function useEscapeToCloseChrome(current: () => EscapeAction, run: (action: Exclude<EscapeAction, null>) => void): void {
  const latest = useRef({ current, run });
  latest.current = { current, run };
  useEffect(() => {
    let seen: { event: Event; overlay: boolean } | null = null;
    const capture = (event: KeyboardEvent) => { if (event.key === 'Escape') seen = { event, overlay: hasOpenOverlay(page) }; };
    const bubble = (event: KeyboardEvent) => {
      if (!isPlainEscape(event)) return;
      const overlay = seen?.event === event ? seen.overlay : hasOpenOverlay(page);
      if (overlay) return;
      // Handlers registered after this one (the reader's) may still claim the key; look once dispatch is over.
      window.setTimeout(() => {
        if (event.defaultPrevented) return;
        const action = latest.current.current();
        if (action) latest.current.run(action);
      }, 0);
    };
    window.addEventListener('keydown', capture, true);
    window.addEventListener('keydown', bubble);
    return () => { window.removeEventListener('keydown', capture, true); window.removeEventListener('keydown', bubble); };
  }, []);
}
