import { useEffect, useState } from 'react';

/** `saving` and `syncing` pass by themselves, `rest` is where they end, and `now` must be seen at once. */
export type SaveStatus = Readonly<{ stage: 'saving' | 'syncing' | 'rest' | 'now'; text: string }>;

/** How long nothing may be under way before the outcome is shown: longer than the pauses within handwriting. */
export const SAVE_STATUS_QUIET_MS = 2_000;

/** What is said of content that this device has already saved. `pendingCount` is null until it has been counted. */
export function savedStatus({ deleted, suspended, localOnly, error, running, pendingCount }: {
  deleted: boolean; suspended: boolean; localOnly: boolean; error: string; running: boolean; pendingCount: number | null;
}): SaveStatus {
  if (deleted) return { stage: 'now', text: 'この資料は削除されています（閲覧のみ）' };
  if (suspended) return { stage: 'rest', text: localOnly ? '保存済み' : '保存済み（同期は停止中）' };
  if (error) return { stage: 'rest', text: '保存済み・同期できませんでした（「同期」で再試行）' };
  if (pendingCount === null) return { stage: 'syncing', text: '保存済み・同期を確認中' };
  if (pendingCount) return { stage: 'syncing', text: running ? '保存済み・同期中…' : '保存済み・同期待ち' };
  return { stage: 'rest', text: '保存・同期済み' };
}

/**
 * Every pen stroke is saved and sent on its own, so naming each step makes the text flicker while one writes.
 * From the first change until things have been quiet for a while, one text covers all the steps.
 */
export function useSteadySaveStatus({ stage, text }: SaveStatus, syncs: boolean): string {
  const [working, setWorking] = useState(false);
  if (stage === 'saving' && !working) setWorking(true);
  const passing = stage === 'saving' || stage === 'syncing';
  useEffect(() => {
    if (!working || passing) return;
    const timer = setTimeout(() => setWorking(false), SAVE_STATUS_QUIET_MS);
    return () => clearTimeout(timer);
  }, [working, passing]);
  return working && stage !== 'now' ? syncs ? '保存・同期中…' : '保存中…' : text;
}
