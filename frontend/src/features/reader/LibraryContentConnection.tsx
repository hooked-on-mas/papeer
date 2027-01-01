import { Suspense, type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { ArrowLeft, ArrowLeftRight, ArrowRight, LayoutGrid, Loader2, Maximize2, Minimize2, PanelLeft, PanelLeftClose, PanelRight } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { WorkspaceHeader, WorkspaceRoot, WorkspaceSidebar } from '../../components/WorkspaceChrome';
import { assertLibraryScopeBinding, type LibraryScopeBinding, type DocumentLibraryBinding } from './DocumentLibraryBinding';
import { ContentNavigationSession } from './navigation/ContentNavigationSession';
import { ContentNavigationContext, useContentNavigation } from './navigation/ContentNavigationContext';
import { LibraryCatalogPanel } from '../library/catalog/LibraryCatalogPanel';
import { useFirstReceive } from '../library/useFirstReceive';
import { AnnotationBrowserConnection } from '../library/annotations/AnnotationBrowserConnection';
import { resolveLibraryContentKind } from './libraryContentKind';
import { openPdfs } from './pdf/openPdfs';
import { AttachmentLibraryView } from './AttachmentLibraryView';
import { WorkspaceCommandSession } from '../workspace/WorkspaceCommandSession';
import { WorkspaceCommandContext, useWorkspaceFocusGuard } from '../workspace/WorkspaceCommandContext';
import { WorkspaceSelectionSession } from '../workspace/WorkspaceSelectionSession';
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from '../workspace/WorkspaceSession';
import { WorkspacePreferencesProvider, WorkspaceSettings, useWorkspacePreferences } from '../workspace/WorkspacePreferences';
import { RelatedContentPanel } from '../workspace/related/RelatedContentPanel';
import { SummaryTabs } from '../workspace/related/SummaryTabs';
import { WorkspaceHeaderSlotContext } from '../workspace/WorkspaceHeaderSlot';
import { useArrivalOrder } from '../library/files/useArrivalOrder';
import { DeskHome } from '../workspace/home/DeskHome';
import { rememberRecent } from '../workspace/home/recentItems';
import { escapeAction } from './webConventionKeys';
import { useBrowserHistoryBridge, useDocumentTitle, useEscapeToCloseChrome, useSaveShortcutNotice, useSearchShortcut } from './useWebConventions';

const emptySubscribe = () => () => {};

const SEARCH_INPUT_ID = 'library-search-input';
/** Focus the library search box with its text selected. The sidebar may still be opening, so a few frames are tried. */
function focusLibrarySearch(framesLeft = 3): void {
  const input = document.getElementById(SEARCH_INPUT_ID);
  if (input instanceof HTMLInputElement) {
    input.focus();
    if (document.activeElement === input) { input.select(); return; }
  }
  if (framesLeft > 0) window.requestAnimationFrame(() => focusLibrarySearch(framesLeft - 1));
}

export type LibrarySwitcherProps = { name?: string; label: string; onSwitch(): void; error?: boolean; extra?: ReactNode };

/** Resolve the stored content before obtaining its kind-specific editing authority. */
export function LibraryContentConnection(props: {
  binding: LibraryScopeBinding;
  navigation?: ContentNavigationSession;
  librarySwitcher?: LibrarySwitcherProps;
  renderDocument(binding: DocumentLibraryBinding): ReactNode;
  renderMarkdown(binding: DocumentLibraryBinding, embedded?: boolean): ReactNode;
}) {
  assertLibraryScopeBinding(props.binding);
  props.navigation?.assertScope(props.binding.repository.scope);
  if (!props.navigation && !('documentId' in props.binding)) throw new Error('scope-navigation-required');
  const scope = props.binding.repository.scope;
  return <NavigableLibraryContent key={JSON.stringify([scope.accountId, scope.libraryId, scope.epoch])} {...props} />;
}

function NavigableLibraryContent(props: {
  binding: LibraryScopeBinding;
  navigation?: ContentNavigationSession;
  librarySwitcher?: LibrarySwitcherProps;
  renderDocument(binding: DocumentLibraryBinding): ReactNode;
  renderMarkdown(binding: DocumentLibraryBinding, embedded?: boolean): ReactNode;
}) {
  const base = props.binding;
  // The injected target is a mount-time value; later selection belongs to navigation.
  const [initialDocumentId] = useState(() => 'documentId' in base ? (base as DocumentLibraryBinding).documentId : null);
  const { repository, sessions } = base, externalNavigation = props.navigation;
  const fallback = useMemo(() => externalNavigation ? null : new ContentNavigationSession({ repository,
    documentId: initialDocumentId,
    isActive: () => { const registry = sessions.getSnapshot(); return registry.ready && registry.active; } }),
  [externalNavigation, repository, sessions, initialDocumentId]);
  const navigation = props.navigation ?? fallback!;
  const commands = useMemo(() => {
    const library = sessions.getLibrary();
    return new WorkspaceCommandSession({ navigation, active: () => { const current = sessions.getSnapshot(); return current.ready && current.active; },
      validateTarget: target => {
        const snapshot = library.getSelectedSnapshot();
        return !!snapshot && !snapshot.deletions.some(d => d.active && d.itemIds.includes(target.id))
          && library.getSnapshot().items.some(item => item.id === target.id && item.kind === target.kind);
      },
      observe: listener => { const releases = [navigation.subscribe(listener), sessions.subscribe(listener), library.subscribe(listener)]; return () => releases.forEach(release => release()); },
      readiness: () => { const registry = sessions.getSnapshot(), catalog = library.getSnapshot();
        return JSON.stringify([registry.ready, registry.active, catalog.ready, catalog.selectedVersion, navigation.getSnapshot().documentId]); },
    });
  }, [navigation, sessions]);
  const selection = useMemo(() => base.selectionPreferences ? new WorkspaceSelectionSession(base.selectionPreferences, () => { const state = sessions.getSnapshot(); return state.ready && state.active; }) : null, [base.selectionPreferences, sessions]);
  useLayoutEffect(() => selection ? navigation.observeSelection(id => { selection.select({ documentId: id }); }, () => selection.invalidate()) : undefined, [navigation, selection]);
  const state = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot, navigation.getSnapshot);
  useBrowserHistoryBridge(navigation);
  const library = useMemo(() => base.sessions.getLibrary(), [base.sessions]);
  const documentTitle = useSyncExternalStore(library.subscribe,
    () => library.getSnapshot().items.find(item => item.id === state.documentId)?.title ?? null,
    () => library.getSnapshot().items.find(item => item.id === state.documentId)?.title ?? null);
  useDocumentTitle(documentTitle);
  const focused = useSyncExternalStore(commands.subscribeFocus, commands.getFocusSnapshot, commands.getFocusSnapshot);
  const panelOpen = useSyncExternalStore(commands.subscribeRelatedPanel, commands.getRelatedPanelSnapshot, commands.getRelatedPanelSnapshot);
  const focusOrigin = useRef<HTMLElement | null>(null), focusButton = useRef<HTMLButtonElement>(null);
  const panelButton = useRef<HTMLButtonElement>(null), panelRef = useRef<HTMLElement>(null);
  const [focusError, setFocusError] = useState(false);
  const [panelError, setPanelError] = useState(false);
  useEffect(() => {
    if (!focused) return;
    const changed = (event: FocusEvent) => { if (event.target !== focusButton.current) focusOrigin.current = null; };
    document.addEventListener('focusin', changed);
    return () => document.removeEventListener('focusin', changed);
  }, [focused]);
  // Readmission replaces private replication while the reader binding stays mounted.
  const binding = useMemo<DocumentLibraryBinding | null>(() => state.documentId === null ? null : ({ ...base, get replication() { return base.replication; }, documentId: state.documentId, catalogVersion: state.catalogVersion ?? undefined }),
    [base, state.documentId, state.catalogVersion]);
  useEffect(() => { void base.sessions.initialize(); }, [base.sessions]);
  // The papers read last stay open while their library is.
  useEffect(() => openPdfs.keepFor(repository), [repository]);
  useLayoutEffect(() => {
    const show = () => navigation.setAvailable(true), hide = () => navigation.setAvailable(false);
    show(); window.addEventListener('pageshow', show); window.addEventListener('pagehide', hide);
    return () => { hide(); window.removeEventListener('pageshow', show); window.removeEventListener('pagehide', hide); };
  }, [navigation]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (base.sessions.needsExitConfirmation()) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [base.sessions]);
  return <WorkspacePreferencesProvider binding={base}><ContentNavigationContext.Provider value={navigation}><WorkspaceCommandContext.Provider value={commands}>
    <WorkspaceShell {...props} base={base} navigation={navigation} commands={commands} selection={selection}
      state={state} binding={binding} focused={focused} panelOpen={panelOpen}
      focusOrigin={focusOrigin} focusButton={focusButton} panelButton={panelButton} panelRef={panelRef}
      focusError={focusError} setFocusError={setFocusError} panelError={panelError} setPanelError={setPanelError} />
  </WorkspaceCommandContext.Provider></ContentNavigationContext.Provider></WorkspacePreferencesProvider>;
}

function WorkspaceShell({
  base, navigation, commands, selection, state, binding, focused, panelOpen,
  focusOrigin, focusButton, panelButton, panelRef,
  focusError, setFocusError, panelError, setPanelError,
  librarySwitcher, renderDocument, renderMarkdown,
}: {
  base: LibraryScopeBinding;
  navigation: ContentNavigationSession;
  commands: WorkspaceCommandSession;
  selection: WorkspaceSelectionSession | null;
  state: ReturnType<ContentNavigationSession['getSnapshot']>;
  binding: DocumentLibraryBinding | null;
  focused: boolean;
  panelOpen: boolean;
  focusOrigin: MutableRefObject<HTMLElement | null>;
  focusButton: RefObject<HTMLButtonElement | null>;
  panelButton: RefObject<HTMLButtonElement | null>;
  panelRef: RefObject<HTMLElement | null>;
  focusError: boolean;
  setFocusError(value: boolean): void;
  panelError: boolean;
  setPanelError(value: boolean): void;
  librarySwitcher?: LibrarySwitcherProps;
  renderDocument(binding: DocumentLibraryBinding): ReactNode;
  renderMarkdown(binding: DocumentLibraryBinding, embedded?: boolean): ReactNode;
}) {
  const receiving = useFirstReceive(base.replication);
  useArrivalOrder(base);
  const workspace = useWorkspacePreferences();
  const [fallbackOpen, setFallbackOpen] = useState(true);
  const catalogOpen = useSyncExternalStore(workspace?.subscribe ?? emptySubscribe,
    () => workspace?.getSnapshot().value.catalogOpen ?? fallbackOpen,
    () => workspace?.getSnapshot().value.catalogOpen ?? fallbackOpen);
  const setCatalogOpen = useCallback((next: boolean) => {
    if (workspace) workspace.set({ catalogOpen: next });
    else setFallbackOpen(next);
  }, [workspace]);
  const storedWidth = useSyncExternalStore(workspace?.subscribe ?? emptySubscribe,
    () => workspace?.getSnapshot().value.sidebarWidth ?? 280,
    () => workspace?.getSnapshot().value.sidebarWidth ?? 280);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const sidebarWidth = dragWidth ?? storedWidth;

  const [narrow, setNarrow] = useState(() => typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 1023px)').matches : false);
  const [tablet, setTablet] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 768px)').matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(max-width: 1023px)');
    const wideEnough = window.matchMedia('(min-width: 768px)');
    const update = () => { setNarrow(media.matches); setTablet(wideEnough.matches); };
    update();
    media.addEventListener('change', update);
    wideEnough.addEventListener('change', update);
    return () => { media.removeEventListener('change', update); wideEnough.removeEventListener('change', update); };
  }, []);

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (narrow) return;
    event.preventDefault();
    const startX = event.clientX, startW = sidebarWidth;
    let latest = startW;
    const move = (moveEvent: PointerEvent) => {
      latest = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(startW + moveEvent.clientX - startX)));
      setDragWidth(latest);
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      setDragWidth(null);
      workspace?.set({ sidebarWidth: latest });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };

  const catalogButton = useRef<HTMLButtonElement>(null);
  const saveNotice = useSaveShortcutNotice();
  useEscapeToCloseChrome(() => escapeAction({ narrow, catalogOpen, focused }), action => {
    if (action === 'close-catalog') { setCatalogOpen(false); catalogButton.current?.focus(); return; }
    if (!commands.setFocusMode(false)) setFocusError(true); else setFocusError(false);
  });

  useSearchShortcut(() => {
    if (focused && !commands.setFocusMode(false)) { setFocusError(true); return; }
    setFocusError(false);
    if (!catalogOpen) setCatalogOpen(true);
    focusLibrarySearch();
  });

  const [noteShown, setNoteShown] = useState(false);
  const renderNote = useCallback((note: DocumentLibraryBinding) => renderMarkdown(note, true), [renderMarkdown]);

  // The desk lies over an open document, which stays mounted (and keeps its unsaved input) underneath.
  const [deskAsked, setDeskAsked] = useState(false);
  const deskShown = !binding || deskAsked && !focused;
  // It belongs to the document, so the desk covers it too. It opens again with the document.
  const panelShown = panelOpen && !focused && !deskShown;
  useEffect(() => {
    setDeskAsked(false);
    if (state.documentId) rememberRecent(base.recentItems, state.documentId);
  }, [state.documentId, base.recentItems]);
  // A citation may lead to another page of the very paper the desk covers.
  useEffect(() => { if (state.citation) setDeskAsked(false); }, [state.citation]);
  const itemOpened = () => { setDeskAsked(false); if (narrow) setCatalogOpen(false); };
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null), [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  const [focusStatusSlot, setFocusStatusSlot] = useState<HTMLElement | null>(null);
  const slots = useMemo(() => ({ title: titleSlot, status: focused ? focusStatusSlot : statusSlot }), [titleSlot, statusSlot, focusStatusSlot, focused]);
  // In 集中表示 the way out floats over the end of the reader's bar, which keeps this much room for it.
  const [focusExit, setFocusExit] = useState<HTMLElement | null>(null), [exitWidth, setExitWidth] = useState(0);
  useLayoutEffect(() => {
    if (!focused || !focusExit || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setExitWidth(Math.ceil(focusExit.getBoundingClientRect().width) + 16));
    observer.observe(focusExit);
    return () => observer.disconnect();
  }, [focused, focusExit]);

  const sidebarHidden = focused || !catalogOpen;
  const sidebarFooter = librarySwitcher?.extra ? <div className="shrink-0 border-t px-2 pb-1">{librarySwitcher.extra}</div> : undefined;

  return <WorkspaceRoot contained={!!librarySwitcher} className="relative" data-content-document={state.documentId} data-workspace-focus={focused}
    style={focused && exitWidth ? { '--focus-exit-width': `${exitWidth}px` } as CSSProperties : undefined}>
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      {!sidebarHidden && narrow && (
        <button type="button" aria-label="資料一覧を閉じる" className="absolute inset-0 z-40 cursor-default bg-[oklch(0.2_0.03_168/0.42)]"
          onClick={() => setCatalogOpen(false)} />
      )}
      <aside id="workspace-catalog-chrome" hidden={sidebarHidden} inert={sidebarHidden}
        style={sidebarHidden ? { display: 'none' } : narrow ? undefined : { width: `${sidebarWidth}px` }}
        className={sidebarHidden ? 'hidden'
          : narrow ? 'absolute inset-y-0 left-0 z-50 flex w-[min(22rem,88vw)] flex-col bg-sidebar shadow-float'
          : 'flex h-full min-h-0 shrink-0 flex-col bg-sidebar'}>
        <WorkspaceSidebar name={librarySwitcher?.name} detail={librarySwitcher?.label} footer={sidebarFooter} action={<>
          {librarySwitcher && <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="ライブラリを切り替える" title="ライブラリを切り替える" onClick={librarySwitcher.onSwitch}>
            <ArrowLeftRight />
          </Button>}
          {narrow && <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="左パネルを閉じる" title="左パネルを閉じる" onClick={() => setCatalogOpen(false)}>
            <PanelLeftClose />
          </Button>}
        </>}>
          <div className="flex h-full min-h-0 flex-col">
            {librarySwitcher?.error && <p role="alert" className="mx-3 mt-1 rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">入力を確定または取り消し、保存を確認してから切り替えてください。</p>}
            <div className="min-h-0 flex-1">
              <LibraryCatalogPanel binding={base} navigation={navigation} selection={selection} receiving={receiving}
                onItemOpen={itemOpened} />
            </div>
            <AnnotationBrowserConnection binding={base} navigation={navigation}
              onItemOpen={itemOpened} />
          </div>
        </WorkspaceSidebar>
      </aside>
      {!sidebarHidden && !narrow && (
        <div role="separator" aria-orientation="vertical" aria-label="サイドバーの幅を調整"
          onPointerDown={startResize}
          className="relative w-px shrink-0 cursor-col-resize bg-border transition-colors before:absolute before:inset-y-0 before:-left-1.5 before:z-10 before:w-3 before:content-[''] hover:bg-primary active:bg-primary" />
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspaceHeader className={focused ? 'pointer-events-none h-0 overflow-visible border-0' : 'min-h-12 gap-1 px-2'}>
          <div id="workspace-chrome" data-workspace-chrome hidden={focused} inert={focused}
            className={focused ? 'hidden' : 'flex min-w-0 flex-1 flex-wrap items-center gap-x-0.5 sm:flex-nowrap'}>
            <Button ref={catalogButton} type="button" variant="ghost" size="icon" aria-label="資料一覧" aria-expanded={catalogOpen}
              aria-controls="workspace-catalog-chrome" title={catalogOpen ? '資料一覧を閉じる' : '資料一覧を開く'}
              onClick={() => setCatalogOpen(!catalogOpen)}>
              <PanelLeft className="size-[1.125rem]" />
            </Button>
            <Button type="button" variant="ghost" size="icon" aria-label="デスク" aria-pressed={deskShown}
              className={deskShown ? 'bg-accent text-primary hover:bg-accent hover:text-primary' : undefined}
              title={deskShown && binding ? '読んでいた資料に戻る' : 'デスク（続きを読む）'}
              onClick={() => { if (binding) setDeskAsked(value => !value); if (narrow) setCatalogOpen(false); }}>
              <LayoutGrid className="size-[1.125rem]" />
            </Button>
            {(state.back.length > 0 || state.forward.length > 0) && <>
              <Button type="button" variant="ghost" size="icon" aria-label="前の資料に戻る" title="前の資料に戻る"
                disabled={state.busy || !state.back.length} onClick={() => { void navigation.back(); }}>
                <ArrowLeft className="size-[1.125rem]" />
              </Button>
              <Button type="button" variant="ghost" size="icon" aria-label="次の資料に進む" title="次の資料に進む"
                className="-ml-1 max-sm:hidden" disabled={state.busy || !state.forward.length} onClick={() => { void navigation.forward(); }}>
                <ArrowRight className="size-[1.125rem]" />
              </Button>
            </>}
            <div className="flex min-w-0 items-center gap-2 px-1.5 max-sm:order-last max-sm:basis-full max-sm:pb-1.5 sm:flex-1">
              <div ref={setTitleSlot} hidden={deskShown} className={deskShown ? 'hidden' : 'flex min-w-0 flex-1 items-center sm:not-has-[input]:flex-initial'} />
              {deskShown && <span className="text-sm font-semibold">デスク</span>}
              {!focused && !deskShown && <SummaryTabs binding={base} navigation={navigation} />}
              {state.busy && <span role="status" className="shrink-0 truncate text-xs text-muted-foreground">資料を開いています…</span>}
              {state.error && <p role="alert" className="min-w-0 text-xs text-destructive">{state.error === 'current-blocked'
                ? '入力を確定または取り消し、保存を確認してから資料を変更してください。'
                : '引用先や資料を確認できません。現在の内容は保持しています。'}</p>}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <div ref={setStatusSlot} hidden={deskShown} className={deskShown ? 'hidden' : 'flex items-center pr-1'} />
              <div hidden={deskShown} className={deskShown ? 'hidden' : 'relative'}>
                <Button ref={panelButton} type="button" variant="ghost" size="default" aria-expanded={panelOpen}
                  className="px-2.5"
                  aria-controls="workspace-related-panel"
                  aria-label={panelOpen ? '付属ノート・添付を閉じる' : '付属ノート・添付を開く'}
                  title={panelOpen ? '付属ノート・添付を閉じる' : '付属ノート・添付を開く'}
                  onClick={() => {
                    const hidingFocus = panelOpen && panelRef.current?.contains(document.activeElement);
                    if (!commands.setRelatedPanelOpen(!panelOpen)) { setPanelError(true); return; }
                    setPanelError(false);
                    if (hidingFocus) panelButton.current?.focus();
                  }}>
                  <PanelRight className="size-[1.125rem]" /><span className="hidden xl:inline">ノート・添付</span>
                </Button>
                {panelError && <p role="alert" className={CHROME_ALERT}>操作を完了または取り消してから付属ノート・添付を切り替えてください。</p>}
              </div>
              <WorkspaceSettings />
            </div>
          </div>
          <div ref={setFocusExit} className={focused ? 'pointer-events-auto absolute top-1 right-2 z-40 flex items-center gap-2 rounded-lg bg-card pl-1 shadow-float' : 'relative shrink-0 max-sm:mt-1 max-sm:self-start'}>
            {focused && <div ref={setFocusStatusSlot} className="flex items-center pl-2 empty:hidden" />}
            <Button ref={focusButton} type="button" variant="ghost" size={focused ? 'default' : 'icon'}
              aria-pressed={focused} aria-controls="workspace-chrome workspace-catalog-chrome"
              aria-label={focused ? '集中表示を終了' : '集中表示'} title={focused ? '集中表示を終了（Esc）' : '集中表示（資料だけを広く表示）'}
              onPointerDown={() => { if (!focused && document.activeElement instanceof HTMLElement) focusOrigin.current = document.activeElement; }}
              onKeyDown={event => { if (!focused && (event.key === 'Enter' || event.key === ' ') && document.activeElement instanceof HTMLElement) focusOrigin.current = document.activeElement; }}
              onClick={() => {
                if (!commands.setFocusMode(!focused)) { setFocusError(true); return; }
                setFocusError(false); setDeskAsked(false);
                if (focused && document.activeElement === focusButton.current) {
                  const origin = focusOrigin.current;
                  queueMicrotask(() => { if (document.activeElement === focusButton.current && origin?.isConnected && origin.getClientRects().length && !origin.closest('[inert], [hidden]')) origin.focus(); });
                }
              }}>
              {focused ? <><Minimize2 className="size-4" />終了</> : <Maximize2 className="size-[1.125rem]" />}
            </Button>
            {focusError && <p role="alert" className={CHROME_ALERT}>操作を完了または取り消してから集中表示を切り替えてください。</p>}
          </div>
        </WorkspaceHeader>
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
            {binding && <div inert={deskShown} className={deskShown ? 'invisible h-full' : 'h-full'}>
              <WorkspaceHeaderSlotContext.Provider value={slots}>
                <LibraryContentState key={binding.documentId} binding={binding} renderDocument={renderDocument} renderMarkdown={renderMarkdown} />
              </WorkspaceHeaderSlotContext.Provider>
            </div>}
            {deskShown && <div className="absolute inset-0" onKeyDown={event => { if (event.key === 'Escape' && binding) { event.stopPropagation(); setDeskAsked(false); } }}>
              <DeskHome binding={base} navigation={navigation} receiving={receiving} documentOpen={!!binding} showActions={sidebarHidden || narrow} onOpened={itemOpened} />
            </div>}
          </div>
          <aside ref={panelRef} id="workspace-related-panel"
            className={!panelShown ? 'hidden' : `${noteShown ? 'w-[max(20rem,40%)]' : 'w-[min(20rem,38%)]'} min-w-0 shrink-0`}
            hidden={!panelShown} inert={!panelShown}>
            <RelatedContentPanel binding={base} navigation={navigation} renderNote={renderNote} openInPanel={!narrow || tablet} visible={panelShown} onNoteShown={setNoteShown} />
          </aside>
        </div>
      </div>
    </div>
    {saveNotice}
  </WorkspaceRoot>;
}
const CHROME_ALERT = 'pointer-events-none absolute right-0 top-full z-50 mt-1 w-max max-w-[min(90vw,32rem)] rounded-lg bg-popover p-3 text-xs shadow-float';

function LibraryContentState({ binding, renderDocument, renderMarkdown }: {
  binding: DocumentLibraryBinding;
  renderDocument(binding: DocumentLibraryBinding): ReactNode;
  renderMarkdown(binding: DocumentLibraryBinding, embedded?: boolean): ReactNode;
}) {
  const [kind, setKind] = useState<'document' | 'markdown' | 'attachment' | null>(null);
  // One logical read-only loader spans kind resolution and the Suspense chunk fallback.
  const loaderIdentity = useRef<object>({});
  const [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  const lifetime = useRef({ active: false, generation: 0 });
  const selected = useRef(kind); selected.current = kind;
  useLayoutEffect(() => {
    const current = lifetime.current;
    const show = (event?: PageTransitionEvent) => {
      if (event && !event.persisted) return;
      current.active = true; current.generation++;
      if (event?.persisted && !selected.current) setAttempt(value => value + 1);
    };
    const hide = () => { current.active = false; current.generation++; };
    show(); window.addEventListener('pagehide', hide); window.addEventListener('pageshow', show);
    return () => { hide(); window.removeEventListener('pagehide', hide); window.removeEventListener('pageshow', show); };
  }, []);
  useEffect(() => {
    let mounted = true;
    const generation = lifetime.current.generation;
    const alive = () => mounted && lifetime.current.active && generation === lifetime.current.generation;
    setError(''); setKind(null);
    void (async () => {
      try {
        await binding.sessions.initialize();
        if (!alive()) return;
        if (!binding.sessions.getSnapshot().ready) throw new Error('content-recovery-unavailable');
        const resolved = await resolveLibraryContentKind({ repository: binding.repository, documentId: binding.documentId,
          catalogVersion: binding.catalogVersion, refresh: () => binding.replication.flush(), alive });
        if (alive()) setKind(resolved);
      } catch { if (alive()) setError('資料を開けません。接続と保存データを確認して再試行してください。'); }
    })();
    return () => { mounted = false; };
  }, [binding, attempt]);
  if (kind === 'attachment') return <AttachmentLibraryView binding={binding} />;
  // Load the complete composition before its controller commits effects or claims an editor.
  if (kind) return <Suspense fallback={<ContentLoader documentId={binding.documentId} identity={loaderIdentity.current} />}>
    {kind === 'document' ? renderDocument(binding) : renderMarkdown(binding)}
  </Suspense>;
  return <ContentLoader documentId={binding.documentId} identity={loaderIdentity.current} error={error} retry={() => setAttempt(value => value + 1)} />;
}

/** No editing surface exists in this branch. Unmount releases this guard before a controller claims it. */
function ContentLoader({ documentId, identity, error, retry }: { documentId: string; identity: object; error?: string; retry?(): void }) {
  const { navigation } = useContentNavigation();
  useWorkspaceFocusGuard('reader', () => true);
  useLayoutEffect(() => navigation?.registerCurrent(documentId, {
    prepareClose: async () => true, canClose: () => true,
  }, error ? 'error' : 'loading', identity), [navigation, documentId, error, identity]);
  return error ? <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
    <span>{error}</span>
    <Button type="button" variant="outline" size="sm" onClick={retry}>再試行</Button>
  </div>
    : <p role="status" className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />資料を開いています…
    </p>;
}
