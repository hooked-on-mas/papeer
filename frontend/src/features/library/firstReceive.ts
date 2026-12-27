import type { ReplicationState } from '../../runtime/edits/replication.ts';

/** Shown in place of "no items" when the first receive could not go on. What it stored stays, so the next pass is shorter. */
export const RECEIVE_INTERRUPTED = '受け取りが途中で止まっています。つながると続きを受け取ります。';

/** Of the first receive of a synced library. Only a pass that ran and ended well says that an empty list is an empty library. */
export type FirstReceivePhase = 'waiting' | 'begun' | 'done';

export function firstReceivePhase(phase: FirstReceivePhase, { running, suspended, error }: ReplicationState): FirstReceivePhase {
  if (phase === 'done') return phase;
  if (running) return 'begun';
  return phase === 'begun' && !suspended && !error ? 'done' : phase;
}

/** What a screen without items says until then; '' when the list can be taken at its word. */
export function firstReceiveText(phase: FirstReceivePhase, { suspended, starting, error, receiving }: ReplicationState): string {
  if (phase === 'done') return '';
  if (suspended && !starting) return phase === 'begun' ? RECEIVE_INTERRUPTED : ''; // Never begun: a copy used without Google.
  if (error) return RECEIVE_INTERRUPTED;
  if (!receiving) return 'ライブラリを読み込んでいます…';
  return `Google Driveの記録を読んでいます（${receiving.done.toLocaleString('ja-JP')} / ${receiving.total.toLocaleString('ja-JP')}件）`;
}
