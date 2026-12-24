import { CloudOff } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { PROVIDER_LOST_MESSAGE, type ProviderConnectionController, type ProviderConnectionState } from './provider/providerConnectionPorts.ts';

/** One line above an open Drive library that is not reaching Drive. The library itself stays usable. */
export function UnsyncedBanner({ provider, state, loginNeeded, online }: {
  provider: ProviderConnectionController;
  state: ProviderConnectionState;
  /** Without a login; otherwise it is logged in but its syncing keeps failing. */
  loginNeeded: boolean;
  online: boolean;
}) {
  const connecting = state.phase === 'connecting', opening = state.phase === 'opening';
  const error = loginNeeded && !state.busy && state.error !== PROVIDER_LOST_MESSAGE ? state.error : '';
  const detail = connecting ? 'Googleの画面で接続を確認してください。'
    : opening ? 'Google Driveとの同期を再開しています…'
    : !online ? '通信できません。変更はこの端末に保存しています。'
    : loginNeeded ? '変更はこの端末に保存しています。同期するにはGoogleにログインしてください。'
    : '変更はこの端末に保存しています。自動でもう一度試します。';
  // Called straight from the click: a browser opens Google's window only then.
  const login = () => { void (state.canConnect ? provider.connect() : provider.prepare()).catch(() => undefined); };
  return <div aria-label="同期の状態" role="group" className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs">
    <div className="min-w-0 flex-1 space-y-0.5">
      <p role="status" className="flex items-start gap-1.5">
        <CloudOff className="mt-px size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
        <span><strong className="font-semibold">同期できていません。</strong>{detail}</span>
      </p>
      {error && <p role="alert" className="pl-5 text-destructive">{error}</p>}
    </div>
    {loginNeeded && (connecting
      ? <Button type="button" variant="outline" size="xs" onClick={() => { void provider.cancelConnect().catch(() => undefined); }}>取り消す</Button>
      : online && <Button type="button" size="xs" disabled={state.busy} onClick={login}>Googleにログイン</Button>)}
  </div>;
}
