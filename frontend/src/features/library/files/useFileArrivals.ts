import { useSyncExternalStore } from 'react';
import type { ContentRepository } from '../../../runtime/edits/ports.ts';
import { fileArrivalText } from './fileArrivalText';

type Files = Pick<ContentRepository, 'arrivals'>;
const never = () => () => undefined;

/** One answer from the files still to arrive. It must be a plain value: only a screen whose answer changed renders again. */
export function useArrivals<T extends string | number | boolean>(repository: Files, read: (state: ReturnType<NonNullable<Files['arrivals']>['getSnapshot']> | undefined) => T): T {
  const answer = () => read(repository.arrivals?.getSnapshot());
  return useSyncExternalStore(repository.arrivals?.subscribe ?? never, answer, answer);
}

/** 'here' as far as is known, 'coming', or 'offline'. */
export function useFileArrival(repository: Files, resourceId: string | null | undefined, what?: string) {
  const place = useArrivals(repository, state => !resourceId || !state?.missing.has(resourceId) ? 'here' : state.online ? 'coming' : 'offline');
  const text = useArrivals(repository, state => fileArrivalText(state, resourceId, what));
  return { place, text };
}
