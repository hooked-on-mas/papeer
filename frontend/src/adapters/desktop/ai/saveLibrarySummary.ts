import { isSummary, SUMMARY_METADATA_KEY, SUMMARY_METADATA_VALUE, SUMMARY_TITLE } from '../../../runtime/markdown/summaries.ts';
import type { LibrarySession } from '../../../features/library/LibrarySession.ts';

/** Which article of the AI job a summary was made from, so the same one is not saved twice. */
const ARTICLE_KEY = 'papeer.summaryArticle';

export const savedLibrarySummary = (library: Pick<LibrarySession, 'getSnapshot'>, ownerId: string, article: string) =>
  library.getSnapshot().items.some(item => item.ownerId === ownerId && item.metadata[ARTICLE_KEY] === article);

/** A paper has one summary: once the new one is saved, those before it move to 削除した資料, where they can be restored. */
export async function saveLibrarySummary(library: Pick<LibrarySession, 'getSnapshot' | 'create' | 'deleteItems'>,
  { ownerId, content, article }: { ownerId: string; content: string; article: string }): Promise<boolean> {
  const earlier = library.getSnapshot().items.filter(item => item.ownerId === ownerId && isSummary(item)).map(item => item.id);
  if (!await library.create({ kind: 'markdown', title: SUMMARY_TITLE, ownerId, content,
    metadata: { [SUMMARY_METADATA_KEY]: SUMMARY_METADATA_VALUE, [ARTICLE_KEY]: article } })) return false;
  // The new one is shown either way, so one that cannot be deleted now only stays out of sight.
  if (earlier.length) await library.deleteItems(earlier);
  return true;
}
