import { useEffect } from 'react';
import type { LibraryScopeBinding } from '../../reader/DocumentLibraryBinding';
import { readRecent } from '../../workspace/home/recentItems';
import { arrivalOrder } from './itemFiles';

/** Tells the files still to arrive in which order the reader is likely to want them. */
export function useArrivalOrder({ repository, sessions, recentItems }: Pick<LibraryScopeBinding, 'repository' | 'sessions' | 'recentItems'>) {
  useEffect(() => {
    const arrivals = repository.arrivals; if (!arrivals) return;
    const library = sessions.getLibrary(); let items: unknown;
    const order = () => {
      const now = library.getSnapshot().items; if (now === items) return;
      items = now; arrivals.setOrder(arrivalOrder(now, readRecent(recentItems)));
    };
    order(); return library.subscribe(order);
  }, [repository, sessions, recentItems]);
}
