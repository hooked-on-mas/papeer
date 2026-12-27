import type { EditScope } from '../../../runtime/edits/ports';

/** What was opened last on this device, newest first. Only a convenience for the desk: losing it loses nothing. */
const LIMIT = 24;
export interface RecentItemsPort { readonly scope: Readonly<EditScope>; read(): unknown; write(ids: readonly string[]): void }

/** The list after `id` was opened: it moves to the front and the oldest drop off. */
export function withRecent(ids: readonly string[], id: string): string[] {
  return [id, ...ids.filter(value => value !== id)].slice(0, LIMIT);
}

export function readRecent(port: RecentItemsPort | undefined): string[] {
  try {
    const value = port?.read();
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').slice(0, LIMIT) : [];
  } catch { return []; }
}

export function rememberRecent(port: RecentItemsPort | undefined, id: string): void {
  try { port?.write(withRecent(readRecent(port), id)); } catch { /* Private mode or a full disk: the desk just shows fewer papers. */ }
}
