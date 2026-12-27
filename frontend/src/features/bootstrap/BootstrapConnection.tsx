import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowLeft, Cloud, HardDrive, Loader2, RefreshCw, WifiOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { LocalOnlyLibraryProvider } from '../workspace/LocalOnlyLibrary';
import { LibraryContentConnection } from '../reader/LibraryContentConnection';
import type { DocumentLibraryBinding } from '../reader/DocumentLibraryBinding';
import type { BootstrapSession } from './BootstrapSession';
import { LibraryRows, NewLibraryForm } from './LibraryRows.tsx';
import { ProviderConnectionPanel } from './provider/ProviderConnectionPanel.tsx';
import type { ProviderConnectionState } from './provider/providerConnectionPorts.ts';
import { UnsyncedBanner } from './UnsyncedBanner.tsx';
import { ProviderOfflinePanel } from './provider/ProviderOfflinePanel.tsx';
import type { ProviderOfflineState } from './provider/providerOfflinePorts.ts';


/** The host owns the session lifetime, including final close. */
export function BootstrapConnection({ session, renderDocument, renderMarkdown, topNotice, chooserFooter, lastLocal }: {
  session: BootstrapSession;
  renderDocument(binding: DocumentLibraryBinding): ReactNode;
  renderMarkdown(binding: DocumentLibraryBinding, embedded?: boolean): ReactNode;
  topNotice?: ReactNode;
  chooserFooter?: ReactNode;
  /**
   * Whether the library last opened here was the local one (null: none yet). Given, a launch goes straight
   * back into a lone local library, or starts on the Google Drive side after a Drive library.
   */
  lastLocal?: { read(): boolean | null; write(local: boolean): void };
}) {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const provider = session.getProviderConnection();
  const subscribeProvider = useCallback((listener: () => void) => provider ? provider.subscribe(listener) : () => {}, [provider]);
  const readProvider = useCallback((): ProviderConnectionState | null => provider?.getSnapshot() ?? null, [provider]);
  const providerState = useSyncExternalStore(subscribeProvider, readProvider, readProvider);
  const offline = session.getOfflineConnection();
  const subscribeOffline = useCallback((listener: () => void) => offline ? offline.subscribe(listener) : () => {}, [offline]);
  const readOffline = useCallback((): ProviderOfflineState | null => offline?.getSnapshot() ?? null, [offline]);
  const offlineState = useSyncExternalStore(subscribeOffline, readOffline, readOffline);
  const [leaveError, setLeaveError] = useState(false);
  const [reconnectRequested, setReconnectRequested] = useState(false);
  const [offlineDialogOpen, setOfflineDialogOpen] = useState(false);
  // Where the user is looking for a library. null: follow what is already going on, else ask.
  const [choice, setChoice] = useState<Place | null>(() => (lastLocal?.read() === false || session.hasLastDeviceCopy() || session.getProviderConnection()?.hasSaved()) && session.getProviderConnection() ? 'drive' : null);
  const [offlineRequested, setOfflineRequested] = useState(false);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' ? true : navigator.onLine);
  const runtime = session.getRetainedRuntime();
  // Without a login but open from this device; the passphrase way below is separate.
  const deviceCopy = !!runtime && session.getRuntimeDeviceCopy();
  const offlineRuntime = !!runtime && !deviceCopy && session.getRuntimeProviderOffline();
  useEffect(() => { if (!offlineRuntime) setReconnectRequested(false); }, [offlineRuntime]);
  useEffect(() => { if (!runtime || state.locked || state.phase !== 'ready') setOfflineDialogOpen(false); }, [runtime, state.locked, state.phase]);
  useEffect(() => {
    const update = () => { setOnline(navigator.onLine); if (navigator.onLine) session.reconnectNow(); };
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update); };
  }, [session]);
  // Kept after the network returns, so that a passphrase being typed does not vanish.
  // Without a network Google Drive cannot connect; the passphrase is the way in.
  // A library kept on this device opens without either, so then the Google Drive side stays.
  useEffect(() => { if (!online && !session.hasLastDeviceCopy()) { setOfflineRequested(true); setChoice(current => current === 'local' ? current : null); } }, [online, session]);
  // Have the login ready before it is asked for: the browser opens Google's window only straight from a click.
  useEffect(() => { if (deviceCopy && online && provider) void provider.prepare().catch(() => undefined); }, [deviceCopy, online, provider]);

  useEffect(() => {
    const resume = () => { void session.resumePage(); };
    const hide = () => session.setPageAvailable(false);
    const beforeUnload = (event: BeforeUnloadEvent) => {
      const creation = session.getSnapshot().creation;
      if (session.getRetainedRuntime()?.binding.sessions.needsExitConfirmation() || session.shouldConfirmUnsyncedExit() ||
          provider?.getSnapshot().pendingGuard || offline?.getSnapshot().pendingGuard || offline?.getSnapshot().busy ||
          (creation && ['preparing', 'unknown', 'pending'].includes(creation.stage))) {
        event.preventDefault(); event.returnValue = '';
      }
    };
    const show = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    window.addEventListener('beforeunload', beforeUnload);
    if (session.getSnapshot().phase === 'idle') resume();
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [session, provider, offline]);

  const retry = () => { void session.resumePage(); };
  const providerBlocks = (!!providerState && (providerState.busy || providerState.pendingGuard)) || (!!offlineState && (offlineState.busy || offlineState.pendingGuard));
  const opened = runtime && state.phase === 'ready' ? session.getRuntimeStorageKind() : null;
  useEffect(() => { if (opened) lastLocal?.write(opened === 'local'); }, [opened, lastLocal]);
  // Decided once, at the first list of a launch, so that going back to the list stays there.
  const reopenDecided = useRef(false);
  const providerConnected = !!providerState?.connected;
  useEffect(() => {
    if (!lastLocal || reopenDecided.current || providerBlocks || (state.phase !== 'choosing' && state.phase !== 'setup-required')) return;
    reopenDecided.current = true;
    const libraries = state.discovery?.libraries ?? [], only = libraries.length === 1 ? libraries[0] : null;
    if (only?.status === 'available' && !runtime && !state.creation && !state.discovery?.creations.length
      && !providerConnected && lastLocal.read() === true) {
      // The listing is still finishing here, and the session ignores a request made meanwhile.
      window.setTimeout(() => { void session.openLibrary(only.handle); });
    }
  }, [lastLocal, providerBlocks, providerConnected, runtime, session, state]);
  const retainedProviderRecovery = !!runtime && state.locked && session.getRuntimeStorageKind() === 'google-drive';
  const reconnectBlocked = !!providerState && (providerState.busy || providerState.pendingGuard) || !!offlineState?.busy || !!offlineState?.pendingGuard && !retainedProviderRecovery;
  const create = (title: string) => { if (!providerBlocks) void session.createLibrary(title); };
  const leave = () => { setLeaveError(false); setOfflineDialogOpen(false); setChoice(session.getRuntimeStorageKind() === 'local' ? 'local' : 'drive'); void session.returnToChooser().then(result => setLeaveError(result.status !== 'allowed')); };
  const busy = state.phase === 'checking' || state.phase === 'opening' || state.phase === 'creating';
  const creation = state.creation;
  const otherCreations = state.discovery?.creations.filter(item => item.requestId !== creation?.requestId) ?? [];
  // A library just made here is opened at once; the card stays only when that is not possible.
  const autoOpened = useRef<string | null>(null);
  useEffect(() => {
    if (!creation || creation.stage !== 'accepted' || state.phase !== 'choosing' || providerBlocks || autoOpened.current === creation.requestId) return;
    autoOpened.current = creation.requestId;
    openCreatedLibrary(session, creation.requestId, creation.title);
  }, [creation, state.phase, providerBlocks, session]);
  const startLocal = () => { setChoice('local'); void session.provisionLocal(); };
  const storageKind = session.getRuntimeStorageKind();
  const canManageOffline = !deviceCopy && !!offline && !!offlineState && offlineState.phase !== 'unavailable' && storageKind === 'google-drive';
  const offlineDialogForced = !!offlineState && (offlineState.busy || offlineState.outcome === 'unknown' || offlineState.revocation === 'unknown');
  const offlineDialogVisible = !!runtime && !state.locked && state.phase === 'ready' && canManageOffline
    && (offlineDialogOpen || offlineDialogForced);
  const showChooserOffline = !!offline && !!offlineState && offlineState.phase !== 'unavailable';
  const offlineWanted = offlineRequested || offlineState?.phase === 'unlocked' || (offlineState?.choices.length ?? 0) > 0
    || !!offlineState?.offlineActive || !!offlineState?.busy || !!offlineState?.error
    || offlineState?.outcome === 'unknown' || offlineState?.revocation === 'unknown' || offlineRuntime;
  const driveActive = providerConnected || !!providerState?.busy || !!providerState?.pendingGuard || !!providerState?.request;
  const picking = state.phase === 'setup-required' || state.phase === 'choosing';
  // Without Google Drive on this host there is nothing to choose between.
  const place: Place = !provider ? 'local' : choice
    ?? (!online && state.deviceCopies.length > 0 ? 'drive' : showChooserOffline && offlineWanted ? 'offline' : driveActive ? 'drive' : creation || otherCreations.length > 0 ? 'local' : 'menu');
  // Outside the chooser the passphrase helps only a library already opened offline.
  const showOffline = showChooserOffline && (picking ? place === 'offline'
    : !!offlineState?.offlineActive || offlineState?.phase === 'unlocked' || !!offlineState?.busy || !!offlineState?.error);
  const driveRecovery = state.phase === 'recovery-required' && storageKind === 'google-drive' && !!provider && !!providerState && (!providerConnected || providerState.busy);
  const driveReopening = driveRecovery && !!providerState?.busy && providerState.phase === 'opening';
  // What opens without a login is asked for only on the Google Drive side: local-only use never touches it.
  const listCopies = picking && place === 'drive' && !providerConnected && !runtime;
  useEffect(() => { if (listCopies) void session.loadDeviceCopies(); }, [listCopies, session]);
  // While this device's copy takes over from a lost connection, the open pages stay in sight.
  const covered = state.locked || state.phase !== 'ready', hidden = covered && !state.continuing;
  const starting = (state.locked || !runtime) && !state.continuing;
  const goTo = (next: Place) => { setOfflineRequested(next === 'offline'); setChoice(next); };
  const localCount = state.discovery?.libraries.length ?? 0;
  const storageLabel = deviceCopy
    ? 'Google Drive（未同期）'
    : offlineRuntime
    ? 'Google Drive（オフライン）'
    : storageKind === 'google-drive'
      ? 'Google Drive'
      : 'この端末に保存';
  const offlineButton = canManageOffline ? (
    <Button type="button" variant="ghost" size="xs" className="mt-1 w-full justify-start gap-1.5 text-muted-foreground"
      onClick={() => setOfflineDialogOpen(true)}>
      <WifiOff className="size-3.5 shrink-0" />オフライン利用の設定
    </Button>
  ) : undefined;

  return <main className={cn('flex h-dvh min-h-0 flex-col pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-foreground', starting ? 'bg-reader-bg' : 'bg-background')}>
    {topNotice}
    {runtime && <div hidden={hidden} inert={covered} style={hidden ? { display: 'none' } : undefined}
      aria-hidden={hidden} className="flex min-h-0 flex-1 flex-col">
      {provider && providerState && storageKind === 'google-drive' && !offlineRuntime && (deviceCopy || covered || session.isSyncStalled()) &&
        <UnsyncedBanner provider={provider} state={providerState} loginNeeded={deviceCopy || covered} online={online} />}
      {offlineRuntime && provider && providerState && (
        <div className="shrink-0 space-y-2 border-b bg-muted px-3 py-1.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="status" className="inline-flex items-center gap-1.5 text-foreground">
              <WifiOff className="size-3.5 shrink-0 text-muted-foreground" />
              Google Drive（オフライン）・同期停止中（未送信の変更は保持されます）
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {!reconnectRequested && <Button type="button" variant="outline" size="xs" disabled={providerBlocks} onClick={() => setReconnectRequested(true)}>Googleへ再接続</Button>}
              {canManageOffline && <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => setOfflineDialogOpen(true)}>オフライン利用の設定</Button>}
            </div>
          </div>
          {reconnectRequested && <ProviderConnectionPanel controller={provider} state={providerState} disabled={!!offlineState?.busy || !!offlineState?.pendingGuard} />}
        </div>
      )}
      <LocalOnlyLibraryProvider value={storageKind === 'local' && !offlineRuntime}>
        <LibraryContentConnection key={JSON.stringify([runtime.proof.scope.accountId, runtime.proof.scope.libraryId, runtime.proof.scope.epoch])}
          binding={runtime.binding} navigation={runtime.navigation}
          librarySwitcher={{ name: session.getRuntimeTitle(), label: storageLabel, onSwitch: leave, error: leaveError, extra: offlineButton }}
          renderDocument={renderDocument} renderMarkdown={renderMarkdown} />
      </LocalOnlyLibraryProvider>
      {canManageOffline && offline && offlineState && (
        <Dialog open={offlineDialogVisible} onOpenChange={open => { if (!open && !offlineDialogForced) setOfflineDialogOpen(false); }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>オフライン利用の設定</DialogTitle>
            </DialogHeader>
            <ProviderOfflinePanel controller={offline} state={offlineState} disabled={busy} />
          </DialogContent>
        </Dialog>
      )}
    </div>}
    {starting && <section className="flex min-h-0 flex-1 overflow-y-auto p-4 sm:p-8" aria-label="ライブラリ">
      <div className="m-auto w-full max-w-md space-y-5 rounded-xl bg-card p-6 text-card-foreground shadow-paper sm:p-8">
        <div className="flex items-center gap-3.5 pb-1">
          <img src={`${import.meta.env.BASE_URL}papeer.png`} alt="" className="size-12 shrink-0 object-contain" />
          <div className="min-w-0">
            <div className="text-xl leading-tight font-bold tracking-tight">Papeer</div>
            <p className="text-xs text-muted-foreground">論文リーダ・手書き・Markdown ノート</p>
          </div>
        </div>
        {busy && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />確認しています…</p>}
        {offlineRuntime && provider && providerState && !reconnectRequested && (
          <Button type="button" variant="outline" className="w-full" disabled={reconnectBlocked} onClick={() => setReconnectRequested(true)}>Googleへ再接続</Button>
        )}
        {state.phase === 'idle' && <div className="space-y-3">
          <p className="text-sm text-muted-foreground">保存先の状態を確認してライブラリを開きます。</p>
          <Button type="button" className="w-full" onClick={retry}>保存先を確認</Button>
        </div>}
        {picking && place === 'menu' && <div className="space-y-3">
          <h1 className="text-base font-semibold">ライブラリの保存先を選ぶ</h1>
          <div className="space-y-1">
            <PlaceButton label="Google Driveを使う" title="Google Drive" icon={<Cloud className="size-5 shrink-0 text-primary" />} recommended
              description="iPad と PC で同じライブラリを同期します。" onClick={() => goTo('drive')} />
            {/* Only a saved Google Drive library can be opened without a network, so the way in sits under it. */}
            {showChooserOffline && <div className="flex justify-end">
              <Button type="button" variant="link" size="xs" className="h-auto px-1 py-0.5 text-muted-foreground" onClick={() => goTo('offline')}>
                <WifiOff className="size-3" />オフラインで開く
              </Button>
            </div>}
          </div>
          <PlaceButton label={LOCAL_START_LABEL} title="この端末だけ" icon={<HardDrive className="size-5 shrink-0 text-muted-foreground" />}
            description={`同期せず、この端末の中に保存します。${localCount ? `（ライブラリ ${localCount} 件）` : ''}`}
            disabled={providerBlocks} onClick={state.phase === 'setup-required' ? startLocal : () => goTo('local')} />
        </div>}
        {picking && provider && place !== 'menu' && <Button type="button" variant="ghost" size="sm" className="-ml-2 -mt-1 text-muted-foreground"
          disabled={providerBlocks || busy} onClick={() => goTo('menu')}>
          <ArrowLeft className="size-4" />保存先を選び直す
        </Button>}
        {picking && place === 'drive' && provider && providerState && <div className="space-y-3">
          <h1 className="flex items-center gap-2 text-base font-semibold"><Cloud className="size-4 text-primary" />Google Drive のライブラリ</h1>
          {/* Before setup, `error` only says why this device has no local library yet. */}
          {state.phase === 'choosing' && state.error && <p role="alert" className={ERROR_BOX}>操作を完了できませんでした。再確認してください。</p>}
          {online || providerConnected || !!providerState.request ? <ProviderConnectionPanel controller={provider} state={providerState} bare
            disabled={!!creation && ['preparing', 'unknown', 'pending'].includes(creation.stage)} /> : <div className="space-y-2">
            <p className="text-sm text-muted-foreground">通信できないため、Google に接続できません。</p>
            {showChooserOffline && <Button type="button" variant="outline" className="w-full" onClick={() => goTo('offline')}>
              <WifiOff className="size-4" />オフラインで開く
            </Button>}
          </div>}
          {!providerConnected && state.deviceCopies.length > 0 && <div className="space-y-1.5 border-t pt-3">
            <h2 className="text-sm font-medium">この端末に保存済みのライブラリ</h2>
            <p className="text-xs text-muted-foreground">ログインしなくても開けます。変更はこの端末に保存し、次にログインしたときに同期します。</p>
            <LibraryRows label="この端末に保存済みのライブラリ一覧" rows={state.deviceCopies.map(copy => ({
              key: copy.requestId, title: copy.title, disabled: busy || providerBlocks,
              onOpen: () => { void session.openDeviceCopy(copy.requestId); },
            }))} />
          </div>}
        </div>}
        {picking && place === 'offline' && <div className="space-y-3">
          <h1 className="flex items-center gap-2 text-base font-semibold"><WifiOff className="size-4 text-muted-foreground" />オフラインで開く</h1>
          {showOffline && <ProviderOfflinePanel controller={offline} state={offlineState} chooser disabled={busy || !!providerState?.busy} />}
        </div>}
        {state.phase === 'setup-required' && place === 'local' && <div className="space-y-4">
          <div className="space-y-1">
            <h1 className="text-base font-semibold">ライブラリを開く</h1>
            <p className="text-sm text-muted-foreground">この端末にライブラリを保存して使い始めます。</p>
          </div>
          <Button type="button" className="w-full" disabled={providerBlocks} onClick={startLocal}>{LOCAL_START_LABEL}</Button>
        </div>}
        {driveRecovery && provider && providerState ? <div className="space-y-3">
          <h1 className="text-base font-semibold">{driveReopening ? 'Google Drive に再接続しています…' : 'Google への再接続が必要です'}</h1>
          <p className="text-sm text-muted-foreground">{driveReopening ? 'Google Drive との接続を確認し、開いていたライブラリを再開しています。' : 'Google Drive との接続が切れたため、開いていたライブラリを止めています。編集中の内容と未送信の変更はこの端末に残っています。前と同じ Google アカウントで再接続すると、続きから使えます。'}</p>
          {(!offlineRuntime || reconnectRequested) && <ProviderConnectionPanel controller={provider} state={providerState} bare reconnect />}
        </div> : state.phase === 'recovery-required' && <div className="space-y-3">
          <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{state.error === 'migration-required' ? '旧形式のデータが残っているため開けません。移行ツール（tools/migrate_storage_2026.py）を実行してから開き直してください。' : '保存先を確認できません。接続と保存データを確認してください。'}{state.error && <span data-recovery-detail className="mt-1 block break-all text-xs opacity-80">（詳細: {state.error.slice(0, 160)}）</span>}</p>
          <Button type="button" variant="outline" className="w-full" onClick={retry}>再確認</Button>
          {provider && providerState && storageKind === 'google-drive' && (!offlineRuntime || reconnectRequested) &&
            <ProviderConnectionPanel controller={provider} state={providerState} />}
        </div>}
        {state.phase === 'closed' && <p className="text-sm text-muted-foreground">ライブラリを閉じました。</p>}
        {state.phase === 'choosing' && place === 'local' && <section aria-label="この端末のライブラリ" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h1 className="flex items-center gap-2 text-base font-semibold">{provider && <HardDrive className="size-4 text-muted-foreground" />}{provider ? 'この端末のライブラリ' : 'ライブラリ'}</h1>
            <Button type="button" variant="ghost" size="icon-sm" title="一覧を更新" aria-label="一覧を更新" disabled={providerBlocks} onClick={() => { void session.refresh(); }}>
              <RefreshCw className="size-4" />
            </Button>
          </div>
          {provider && <p className="text-xs text-muted-foreground">この端末の中だけに保存します。他の端末とは同期されません。</p>}
          {state.error && <p role="alert" className={ERROR_BOX}>操作を完了できませんでした。再確認してください。</p>}
          {state.discovery?.libraries.length ? <LibraryRows label="この端末のライブラリ一覧" rows={state.discovery.libraries.map((library, index) => ({
            key: index, title: library.title, note: library.status === 'available' ? undefined : '確認が必要です',
            disabled: providerBlocks || (!!creation && ['unknown', 'pending', 'preparing'].includes(creation.stage)),
            onOpen: () => { void session.openLibrary(library.handle); },
          }))} /> : creation || otherCreations.length > 0 ? null : (
            <p className="text-sm text-muted-foreground">ライブラリはまだありません。</p>
          )}
          {creation && <CreationResult title={creation.title} stage={creation.stage} requestId={creation.requestId} session={session} disabled={providerBlocks} />}
          {otherCreations.map(item => <CreationResult key={item.requestId} title={item.title}
            stage={item.outcome.status === 'not-found' ? 'unknown' : item.outcome.status} requestId={item.requestId} session={session} disabled={providerBlocks} />)}
          {!creation && otherCreations.length === 0 && state.discovery?.canCreateLibrary &&
            <NewLibraryForm open={!state.discovery.libraries.length} disabled={providerBlocks} onCreate={create} />}
        </section>}
        {!picking && showOffline && <ProviderOfflinePanel controller={offline} state={offlineState} chooser disabled={busy || !!providerState?.busy} />}
        {chooserFooter}
      </div>
    </section>}
  </main>;
}

type Place = 'menu' | 'drive' | 'local' | 'offline';

const LOCAL_START_LABEL = '同期せずこの端末だけで使う';
const ERROR_BOX = 'rounded-md bg-destructive/10 px-3 py-2.5 text-sm text-destructive';

function PlaceButton({ label, title, description, icon, recommended = false, disabled, onClick }: {
  label: string; title: string; description: string; icon: ReactNode; recommended?: boolean; disabled?: boolean; onClick(): void;
}) {
  const descriptionId = useId();
  return <Button type="button" variant="outline" aria-label={label} aria-describedby={descriptionId} disabled={disabled} onClick={onClick}
    className={`h-auto w-full justify-start gap-3.5 px-4 py-3.5 text-left whitespace-normal ${recommended ? 'border-primary/50 bg-accent hover:bg-accent/70' : ''}`}>
    {icon}
    <span className="min-w-0 space-y-0.5">
      <span className="flex items-center gap-2 font-medium">
        {title}
        {recommended && <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground">おすすめ</span>}
      </span>
      <span id={descriptionId} className="block text-xs font-normal text-muted-foreground">{description}</span>
    </span>
  </Button>;
}

function showCreationInList(session: BootstrapSession, requestId: string) {
  return session.recoverCreation(requestId).then(() => session.acknowledgeCreation(requestId)).then(() => session.refresh());
}

/** Shows the list and then opens the new library, but only when its name tells it apart from the others; otherwise the list stays for choosing. */
function openCreatedLibrary(session: BootstrapSession, requestId: string, title: string) {
  const sameTitle = () => (session.getSnapshot().discovery?.libraries ?? []).filter(library => library.title === title && library.status === 'available');
  const alreadyListed = sameTitle().length > 0;
  void showCreationInList(session, requestId).then(() => {
    const found = sameTitle();
    if (alreadyListed || found.length !== 1 || session.getSnapshot().phase !== 'choosing') return;
    // The listing may still be finishing, and the session ignores a request made meanwhile.
    window.setTimeout(() => { void session.openLibrary(found[0].handle); });
  });
}

function CreationResult({ title, stage, requestId, session, disabled = false }: {
  title: string; stage: 'preparing' | 'unknown' | 'pending' | 'accepted' | 'rejected'; requestId: string; session: BootstrapSession; disabled?: boolean;
}) {
  const terminal = stage === 'accepted' || stage === 'rejected';
  const showInList = () => showCreationInList(session, requestId);
  const openCreated = () => openCreatedLibrary(session, requestId, title);
  return <div role="status" className="space-y-2 rounded-lg border bg-muted/30 p-3 text-sm">
    <p>{title}: {stage === 'accepted' ? '作成しました。' : stage === 'rejected' ? '作成できませんでした。' : '作成状況を確認してください。'}</p>
    {terminal ? (
      <div className="flex flex-wrap gap-2">
        {stage === 'accepted' && <Button type="button" size="sm" disabled={disabled} onClick={openCreated}>作成したライブラリを開く</Button>}
        <Button type="button" size="sm" variant={stage === 'accepted' ? 'outline' : 'default'} disabled={disabled} onClick={() => { void showInList(); }}>{stage === 'accepted' ? '一覧に表示' : '確認しました'}</Button>
      </div>
    ) : (
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => { void session.recoverCreation(requestId); }}>作成状況を再確認</Button>
    )}
  </div>;
}
