import type { ArrivalsState } from '../../../runtime/edits/fileArrivals.ts';

export function byteText(bytes: number): string {
  const mb = bytes / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)}GB` : mb >= 10 ? `${Math.round(mb)}MB` : mb >= 0.1 ? `${mb.toFixed(1)}MB` : '0.1MB';
}

/** What an open screen says while its file is not here; '' when it is, or when nothing is known of it. */
export function fileArrivalText(state: ArrivalsState | undefined, resourceId: string | null | undefined, what = 'PDF'): string {
  const metadata = resourceId ? state?.missing.get(resourceId) : undefined;
  if (!state || !metadata) return '';
  return state.online ? `${what}を受け取っています…（${byteText(metadata.byteLength)}）`
    : `この${what}はまだこの端末にありません。Googleにつながると受け取ります。`;
}

/** The one line of the list about everything that is still to come; null when nothing is. */
export function arrivalsText(state: ArrivalsState | undefined): { text: string; action: '止める' | 'すべて受信' | '再開' | '' } | null {
  if (!state?.missing.size) return null;
  const seen = new Set<string>(); let bytes = 0;
  for (const { sha256, byteLength } of state.missing.values()) if (!seen.has(sha256)) { seen.add(sha256); bytes += byteLength; }
  const rest = `残り${state.missing.size.toLocaleString('ja-JP')}件（${byteText(bytes)}）`;
  if (!state.online) return { text: `${rest}は未受信です`, action: '' };
  if (state.full) return { text: `端末の空きが足りず停止中・${rest}`, action: '再開' };
  const action = state.paused ? 'すべて受信' : '止める';
  if (state.chosen) return { text: `選んだ${state.chosen.toLocaleString('ja-JP')}件を先に受信中・${rest}`, action };
  if (state.paused) return { text: `${rest}は開いたときに受信`, action };
  return { text: `${rest}を受信中`, action };
}
