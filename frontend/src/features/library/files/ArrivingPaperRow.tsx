import { useSyncExternalStore, type ComponentProps } from 'react';
import type { ContentRepository } from '../../../runtime/edits/ports.ts';
import type { ReadingShelf } from '../../reader/navigation/readingShelf';
import { LibraryPaperRowView } from '../LibraryRows';
import { useFileArrival } from './useFileArrivals';

const noSubscription = () => () => {};

/** One row, marked while its file is still to arrive and once its paper was opened. Only these marks follow their sources, not the list. */
export function ArrivingPaperRow({ repository, resourceId, itemId, shelf, ...row }: Omit<ComponentProps<typeof LibraryPaperRowView>, 'started'> & {
  repository: Pick<ContentRepository, 'arrivals'>; resourceId?: string | null; itemId: string; shelf?: Pick<ReadingShelf, 'subscribe' | 'started'>;
}) {
  const started = useSyncExternalStore(shelf?.subscribe ?? noSubscription, () => !!shelf?.started(itemId));
  return <LibraryPaperRowView {...row} started={started} away={useFileArrival(repository, resourceId).place !== 'here'} />;
}
