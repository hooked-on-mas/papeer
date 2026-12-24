import { lazy, StrictMode, useCallback, useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { LibraryContentConnection } from '../features/reader/LibraryContentConnection';
import { BootstrapConnection } from '../features/bootstrap/BootstrapConnection';
import type { BootstrapSession } from '../features/bootstrap/BootstrapSession';
import type { DocumentLibraryBinding, LibraryScopeBinding } from '../features/reader/DocumentLibraryBinding';
import type { ContentNavigationSession } from '../features/reader/navigation/ContentNavigationSession';
import { BrowserHostContext, type BrowserHost } from '../features/reader/BrowserHostContext';
import { requestPersistentStorage } from '../features/workspace/deviceStorage';
import { createWebBootstrap } from './bootstrapComposition';
import { useWebPwaRuntime, WebPwaBanner, WebPwaInstallHint } from './WebPwaRuntime';
import './style.css';

const BrowserDocumentLibrary = lazy(() => import('../adapters/browser/DocumentLibraryView').then(module => ({ default: module.BrowserDocumentLibrary })));
const BrowserMarkdownLibrary = lazy(() => import('../adapters/browser/MarkdownLibraryView').then(module => ({ default: module.BrowserMarkdownLibrary })));
// The page's own history, tab title and storage: the reader keeps the tab name in step and ties browser back to its in-app back.
const browserHost: BrowserHost = { history: window.history, window, getTitle: () => document.title, setTitle: title => { document.title = title; }, storage: navigator.storage };
const renderDocument = (binding: DocumentLibraryBinding) => <BrowserDocumentLibrary binding={binding} />;
const renderMarkdown = (binding: DocumentLibraryBinding, embedded?: boolean) => <BrowserMarkdownLibrary binding={binding} embedded={embedded} />;

function WebBootstrapRoot({ session }: { session: BootstrapSession }) {
  const canReload = useCallback(() => {
    const snapshot = session.getSnapshot();
    const creation = snapshot.creation;
    const provider = session.getProviderConnection()?.getSnapshot();
    const offline = session.getOfflineConnection()?.getSnapshot();
    return !['checking', 'opening', 'creating'].includes(snapshot.phase)
      && !session.getRetainedRuntime()?.binding.sessions.needsExitConfirmation()
      && !provider?.busy && !provider?.pendingGuard
      && !offline?.pendingGuard && !offline?.busy
      && !(creation && ['preparing', 'unknown', 'pending'].includes(creation.stage));
  }, [session]);
  const pwa = useWebPwaRuntime(canReload, () => session.allowExit());
  // Once a library is open, ask the browser to keep its data (best effort, once per page load).
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const libraryOpen = state.phase === 'ready' && session.getRetainedRuntime() !== null;
  useEffect(() => { if (libraryOpen) void requestPersistentStorage(browserHost.storage); }, [libraryOpen]);
  return <BrowserHostContext.Provider value={browserHost}>
    <BootstrapConnection session={session} renderDocument={renderDocument} renderMarkdown={renderMarkdown}
      topNotice={<WebPwaBanner pwa={pwa} />} chooserFooter={<WebPwaInstallHint pwa={pwa} />} />
  </BrowserHostContext.Provider>;
}

export async function mountWebApp({ documentLibrary, libraryScope }: { documentLibrary?: DocumentLibraryBinding; libraryScope?: { binding: LibraryScopeBinding; navigation: ContentNavigationSession } } = {}) {
  const root = createRoot(document.getElementById('root')!);
  if (documentLibrary || libraryScope) {
    // Explicit composition for fixtures; it is not host admission evidence.
    root.render(<StrictMode><BrowserHostContext.Provider value={browserHost}><LibraryContentConnection binding={libraryScope?.binding ?? documentLibrary!} navigation={libraryScope?.navigation}
      renderDocument={renderDocument} renderMarkdown={renderMarkdown} /></BrowserHostContext.Provider></StrictMode>);
    return root;
  }
  // Normal entry: the host owns the session for the page lifetime; React effects never close it.
  const { session } = createWebBootstrap();
  root.render(<StrictMode><WebBootstrapRoot session={session} /></StrictMode>);
  return root;
}
