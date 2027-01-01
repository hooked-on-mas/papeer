import type { ComponentProps } from 'react';
import type { ContentRepository } from '../../../runtime/edits/ports.ts';
import { LibraryPaperRowView } from '../LibraryRows';
import { useFileArrival } from './useFileArrivals';

/** One row, marked while its file is still to arrive. Only this mark follows its source, not the list. */
export function ArrivingPaperRow({ repository, resourceId, ...row }: ComponentProps<typeof LibraryPaperRowView> & {
  repository: Pick<ContentRepository, 'arrivals'>; resourceId?: string | null;
}) {
  return <LibraryPaperRowView {...row} away={useFileArrival(repository, resourceId).place !== 'here'} />;
}
