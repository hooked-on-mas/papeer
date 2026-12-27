import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ReplicationState } from '../../runtime/edits/replication.ts';
import { firstReceivePhase, firstReceiveText, type FirstReceivePhase } from './firstReceive';
import { useLocalOnlyLibrary } from '../workspace/LocalOnlyLibrary';

type Replication = { subscribe(listener: () => void): () => void; getSnapshot(): ReplicationState };

/**
 * A synced library lists nothing until its first receive has been stored, so "no items" is not yet "empty". Says what that
 * receive is doing, or '' once an empty list means an empty library.
 */
export function useFirstReceive(replication: Replication): string {
  const localOnly = useLocalOnlyLibrary();
  const [phase, setPhase] = useState<FirstReceivePhase>('waiting');
  useEffect(() => {
    if (phase === 'done') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      const state = replication.getSnapshot();
      clearTimeout(timer);
      setPhase(value => firstReceivePhase(value, state));
      // A receive that never starts (nothing to receive from) must not keep the screen on "loading".
      if (phase === 'waiting' && !state.running && !state.suspended && !state.error) timer = setTimeout(() => setPhase('done'), 8000);
    };
    look();
    const stop = replication.subscribe(look);
    return () => { stop(); clearTimeout(timer); };
  }, [phase, replication]);
  // A string, so that later passes do not render the screen that asks.
  const text = () => localOnly ? '' : firstReceiveText(phase, replication.getSnapshot());
  return useSyncExternalStore(replication.subscribe, text, text);
}
