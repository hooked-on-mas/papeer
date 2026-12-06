import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { LibraryRows } from '../LibraryRows.tsx';
import type { ProviderOfflineController, ProviderOfflineState } from './providerOfflinePorts.ts';

const UNLOCK_LABEL = 'パスフレーズで開く';

/** Product display only; authentication, request identity and scope authority belong to the host. */
export function ProviderOfflinePanel({
  controller,
  state,
  disabled = false,
  chooser = false,
}: {
  controller: ProviderOfflineController;
  state: ProviderOfflineState;
  disabled?: boolean;
  /** Shown on the start screen (opening a saved library), not inside an open library (permitting it). */
  chooser?: boolean;
}) {
  const secret = useRef<HTMLInputElement>(null);
  const [localError, setLocalError] = useState(false);
  const secretId = useId();

  const attachSecret = useCallback((element: HTMLInputElement | null) => {
    if (secret.current && secret.current !== element) secret.current.value = '';
    secret.current = element;
  }, []);
  useEffect(() => {
    const clear = () => { if (secret.current) secret.current.value = ''; };
    window.addEventListener('pagehide', clear);
    return () => { window.removeEventListener('pagehide', clear); clear(); };
  }, []);
  useEffect(() => {
    if (disabled || state.busy || (!state.canEnroll && !state.canUnlock && !state.canRevokeEnrollment)) {
      if (secret.current) secret.current.value = '';
    }
  }, [disabled, state.busy, state.canEnroll, state.canUnlock, state.canRevokeEnrollment]);
  const perform = (action: () => Promise<void>) => {
    setLocalError(false);
    try { void action().catch(() => setLocalError(true)); } catch { setLocalError(true); }
  };
  const submit = (action: 'enroll' | 'unlock' | 'revokeEnrollment') => {
    const input = secret.current, value = input?.value ?? '';
    if (input) input.value = '';
    if (disabled || state.busy || !value) return;
    if (action === 'enroll' && state.canEnroll) perform(() => controller.enroll(value));
    else if (action === 'unlock' && state.canUnlock) perform(() => controller.unlock(value));
    else if (action === 'revokeEnrollment' && state.canRevokeEnrollment) perform(() => controller.revokeEnrollment(value));
  };
  const needsSecret = state.canEnroll || state.canUnlock || state.canRevokeEnrollment;
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (state.canEnroll) submit('enroll');
    else if (state.canUnlock) submit('unlock');
  };

  const busyOrDisabled = disabled || state.busy;
  const choices = state.phase === 'unlocked' && <div className="space-y-2">
    <LibraryRows label="オフラインで開けるライブラリ" rows={state.choices.map((choice, index) => ({
      key: index, title: choice.title, disabled: busyOrDisabled || !state.canOpen,
      onOpen: () => perform(() => controller.open(choice.handle)),
      extra: state.canRevoke && <Button type="button" variant="ghost" size="xs" className="text-muted-foreground" disabled={busyOrDisabled}
        title="このライブラリをこの端末でオフラインで開けないようにします" onClick={() => perform(() => controller.revoke(choice.handle))}>この端末での許可を取り消す</Button>,
    }))} />
    {state.canLock && <Button type="button" variant="ghost" size="xs" className="text-muted-foreground" disabled={busyOrDisabled}
      onClick={() => perform(() => controller.lock())}>端末での利用をロック</Button>}
  </div>;
  const status = <>
    {state.offlineActive && <p role="status" className="text-xs text-muted-foreground">端末の保存データを使用中です。同期は停止しています。</p>}
    {state.busy && <p role="status" className="text-xs text-muted-foreground">確認しています…</p>}
    {(state.error || localError) && <p role="alert" className="text-xs text-destructive">操作を完了できませんでした。入力と保存状態を確認してください。</p>}
  </>;

  // The start screen: only what opening needs. Permitting and withdrawing live inside an open library.
  if (chooser) return <section aria-label="端末でのオフライン利用" className="space-y-3 text-sm">
    {state.phase !== 'unlocked' && <p className="text-xs text-muted-foreground">この端末に保存してある Google Drive のライブラリを、端末のパスフレーズで開きます。同期は Google に再接続するまで止まります。</p>}
    {status}
    {needsSecret && <form onSubmit={onSubmit} className="space-y-1.5">
      <label htmlFor={secretId} className="block text-xs font-medium text-muted-foreground">端末のパスフレーズ</label>
      <div className="flex gap-2">
        <Input id={secretId} ref={attachSecret} type="password" autoComplete="off" disabled={busyOrDisabled} required />
        {state.canUnlock && <Button type="submit" disabled={busyOrDisabled}>{UNLOCK_LABEL}</Button>}
      </div>
    </form>}
    {choices}
    {state.phase !== 'unlocked' && <p className="text-xs text-muted-foreground">パスフレーズは、Google Drive のライブラリを開いているときに「オフライン利用…」で設定します。</p>}
  </section>;

  return <section aria-label="端末でのオフライン利用" className="space-y-2 text-sm">
    <p className="text-xs text-muted-foreground">事前に許可したライブラリを、通信できないときもこの端末のパスフレーズで開けます。同期にはGoogleへの再接続が必要です。</p>
    <p className="text-xs text-muted-foreground">この設定はアプリで開くときの確認に使います。資料自体は暗号化されません。</p>
    {status}
    {state.outcome === 'unknown' && <p role="status" className="text-xs text-muted-foreground">許可の保存結果を確認できません。同じ操作を再確認してください。</p>}
    {state.outcome === 'accepted' && <p role="status" className="text-xs text-foreground">この端末での利用を許可しました。</p>}
    {state.outcome === 'rejected' && <p role="alert" className="text-xs text-destructive">この端末での利用を許可できませんでした。</p>}
    {state.revocation === 'unknown' && <p role="status" className="text-xs text-muted-foreground">許可の取り消し結果を確認できません。同じライブラリで、パスフレーズを入力して取り消しを再確認してください。</p>}
    {state.revocation === 'revoked' && <p role="status" className="text-xs text-foreground">このライブラリの端末利用の許可を取り消しました。資料と未送信の変更は保持しています。</p>}
    {needsSecret && <form onSubmit={onSubmit} className="space-y-2 pt-1">
      <div className="space-y-1.5">
        <label htmlFor={secretId} className="block text-xs text-muted-foreground">端末のパスフレーズ</label>
        <Input id={secretId} ref={attachSecret} type="password" autoComplete="off" disabled={busyOrDisabled} required />
      </div>
      <div className="flex flex-wrap gap-2">
        {state.canEnroll && <Button type="submit" size="sm" disabled={busyOrDisabled}>この端末での利用を許可</Button>}
        {state.canUnlock && <Button type="submit" size="sm" disabled={busyOrDisabled}>{UNLOCK_LABEL}</Button>}
        {state.canRevokeEnrollment && <Button type="button" variant="outline" size="sm" disabled={busyOrDisabled} onClick={() => submit('revokeEnrollment')}>
          {state.revocation === 'unknown' ? '端末利用の許可の取り消しを再確認' : 'このライブラリの端末利用の許可を取り消す'}
        </Button>}
      </div>
    </form>}
    {choices}
  </section>;
}
