import { useEffect, useState } from 'react';
import { Cloud, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { pyStrip } from '../../../lib/pyWhitespace.ts';
import { LibraryRows, NewLibraryForm } from '../LibraryRows.tsx';
import { PROVIDER_LOST_MESSAGE, type ProviderConnectionController, type ProviderConnectionState } from './providerConnectionPorts.ts';

/** Display only. The host owns credentials, requests, admissions and the connection lifetime. */
export function ProviderConnectionPanel({ controller, state, disabled = false, bare = false, reconnect = false }: {
  controller: ProviderConnectionController;
  state: ProviderConnectionState;
  disabled?: boolean;
  /** The surrounding screen already says this is Google Drive, so no card or heading. */
  bare?: boolean;
  /** Only to get an open library back: the screen around it explains the lost connection. */
  reconnect?: boolean;
}) {
  const [actionError, setActionError] = useState(false);
  const [leaveRefused, setLeaveRefused] = useState(false);

  useEffect(() => {
    let present = true;
    void controller.prepare().catch(() => { if (present) setActionError(true); });
    // Unmounting the chooser does not disconnect an editor or drop a pending request.
    return () => { present = false; };
  }, [controller]);

  const perform = (start: () => Promise<unknown>) => {
    setActionError(false); setLeaveRefused(false);
    // In particular, connect starts synchronously in the click event before any awaited work.
    try { void start().catch(() => setActionError(true)); }
    catch { setActionError(true); }
  };
  const request = state.request;
  // An accepted request whose library is already open (or reopened by connecting) needs no word.
  const showRequest = !!request && (request.status !== 'accepted' || state.pendingGuard || state.canOpenInstalled);
  const error = reconnect && state.error === PROVIDER_LOST_MESSAGE ? '' : state.error;
  const busyMessage = state.phase === 'preloading' ? 'Googleへの接続を準備しています…'
    : state.phase === 'connecting' ? 'Googleの画面で接続を確認してください。'
    : state.phase === 'opening' ? 'ライブラリを開いています…'
    : state.phase === 'disconnecting' ? '接続を終了しています…'
    : 'ライブラリの保存状況を確認しています…';

  return <section aria-label="Google Driveのライブラリ" className={bare ? 'space-y-3 text-sm' : 'space-y-2 rounded-lg border bg-muted/30 p-3 text-sm'}>
    {!bare && <div className="flex items-center gap-2 font-medium">
      <Cloud className="size-4 text-muted-foreground" />
      <h2>Google Drive</h2>
    </div>}
    {!state.connected && !reconnect && <p className="text-xs text-muted-foreground">iPad・PC など別の端末と同じライブラリを同期できます。</p>}
    {state.busy && <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3.5 shrink-0 animate-spin" />{busyMessage}</p>}
    {(error || actionError) && <p role="alert" className="text-xs text-destructive">{error || '操作を完了できませんでした。もう一度確認してください。'}</p>}
    {leaveRefused && <p role="alert" className="text-xs text-destructive">入力を確定または取り消し、保存状況を確認してから接続を終了してください。</p>}

    {!state.connected && <div className="flex flex-wrap gap-2">
      <Button type="button" size={bare ? 'default' : 'sm'} className={bare ? 'w-full' : undefined} disabled={disabled || !state.canConnect} onClick={() => perform(() => controller.connect())}>
        {reconnect ? 'Googleに再接続' : 'Googleに接続'}
      </Button>
      {state.accountChoice && <Button type="button" variant="ghost" size="sm" disabled={disabled || !state.canConnect}
        onClick={() => perform(() => controller.connect({ selectAccount: true }))}>別のアカウントで接続</Button>}
      {state.phase === 'unavailable' && <Button type="button" variant="outline" size="sm" disabled={disabled || state.busy}
        onClick={() => perform(() => controller.prepare())}>接続の準備を再確認</Button>}
      {state.phase === 'connecting' && <Button type="button" variant="outline" size="sm" disabled={disabled}
        onClick={() => perform(() => controller.cancelConnect())}>接続を取り消す</Button>}
    </div>}

    {showRequest && request && <div role="status" className="space-y-2 rounded-md border bg-background p-2.5 text-xs">
      <p>{request.title}: {request.status === 'accepted' ? (state.pendingGuard ? '保存しました。残っている処理の状況を確認してください。' : 'ライブラリを開く準備ができました。')
        : request.status === 'rejected' ? '操作を完了できませんでした。'
        : request.status === 'unknown' ? '保存結果を確認できていません。同じ処理の状況を確認してください。'
        : request.action === 'create' ? (state.busy ? 'ライブラリを作成しています…' : '未完了の作成処理が残っています。「保存状況を再確認」で再開できます。')
        : (state.busy ? 'ライブラリを読み込んでいます…' : '未完了の読み込み処理が残っています。「保存状況を再確認」で再開できます。')}</p>
      {state.canRetry && <Button type="button" variant="outline" size="xs" disabled={disabled || state.busy}
        onClick={() => perform(() => controller.retry())}>保存状況を再確認</Button>}
      {state.canOpenInstalled && <Button type="button" size="xs" disabled={disabled || state.busy}
        onClick={() => perform(() => controller.openInstalled())}>ライブラリを開く</Button>}
    </div>}

    {state.connected && !reconnect && <>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{state.choices.length ? 'Googleに接続しています。開くライブラリを選んでください。' : 'Googleに接続しています。'}</p>
        <Button type="button" variant="ghost" size="icon-sm" title="一覧を更新" aria-label="Driveの一覧を更新" disabled={disabled || !state.canRefresh}
          onClick={() => perform(() => controller.refresh())}><RefreshCw className="size-4" /></Button>
      </div>
      {state.choices.length > 0 ? <LibraryRows label="Google Driveのライブラリ一覧" rows={state.choices.map((choice, index) => ({
        key: index, title: choice.title, disabled: disabled || !state.canJoin,
        note: choice.status === 'available' ? undefined : choice.status === 'owner-write-required' ? '所有者の書込み権限が必要です' : '現在は開けません',
        onOpen: () => perform(() => controller.join(choice.handle)),
      }))} /> : state.canCreate && !state.error && <p className="text-sm text-muted-foreground">Google Drive にライブラリはまだありません。</p>}
      <NewLibraryForm open={state.choices.length === 0} disabled={disabled || !state.canCreate}
        onCreate={title => { if (pyStrip(title)) perform(() => controller.create(title)); }} />
      <div className="flex justify-end border-t pt-2">
        <Button type="button" variant="ghost" size="xs" className="text-muted-foreground" disabled={disabled || !state.canDisconnect} onClick={() => perform(async () => {
          const result = await controller.disconnect(); setLeaveRefused(result.status !== 'allowed');
        })}>Googleとの接続を終了</Button>
      </div>
    </>}
  </section>;
}
