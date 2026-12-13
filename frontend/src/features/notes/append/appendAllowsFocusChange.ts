import type { NoteAppendSession } from './NoteAppendSession';

/** Hidden canceled/idle requests may leave only when recovery has also settled. A confirmed append (its notice is only passing) never blocks. */
export function appendAllowsFocusChange(session: Pick<NoteAppendSession, 'getSnapshot' | 'canLeave'>): boolean {
  const state = session.getSnapshot();
  return session.canLeave() && !state.busy && !state.error
    && (!state.request || state.phase === 'idle' || state.phase === 'canceled' || state.phase === 'accepted');
}
