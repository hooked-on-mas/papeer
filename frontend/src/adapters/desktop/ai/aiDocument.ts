/** What the AI jobs read from the open document, and how their results are registered in the library. */
import type { DocumentLibraryBinding } from '../../../features/reader/DocumentLibraryBinding';
import type { TranslationPdfImportController } from '../../../features/reader/translation/useTranslationPdfImport';
import type { DocumentSnapshot, Page } from '../../../runtime/edits/contracts.ts';
import { resourceHash } from '../../../runtime/edits/contentPublication.ts';
import { sourceStatus, summaryImage, summaryText, translatedPdf, uploadSource, type AiSourceStatus } from './aiApi.ts';
import { rewriteSummary, summaryImageNames } from './summaryMarkdown.ts';
import { sourcePage, translationMapping } from './translationMapping.ts';

export type AiSource = { resourceId: string; sha256: string };

/** The PDF the document was made from (pages inserted from another PDF are not translated or summarized). */
export const sourceResourceId = (document: DocumentSnapshot | null) => {
  const background = document?.pages.map((page: Page) => page.background).find(value => value.kind === 'pdf');
  return background?.kind === 'pdf' ? background.resourceId : null;
};

export async function ensureUploaded(binding: DocumentLibraryBinding, source: AiSource) {
  if ((await sourceStatus(source.sha256)).cached) return;
  const stored = await binding.repository.readResource(source.resourceId);
  if (!stored) throw new Error('原文PDFがこのPCにありません。同期してからやり直してください。');
  await uploadSource(source.sha256, stored.bytes);
}

export const translationRegistered = (document: DocumentSnapshot | null, status: AiSourceStatus | null) => {
  const background = document?.translation?.pages[0]?.background;
  return background?.kind === 'pdf' && background.sourceRevision === status?.translation?.pdf_sha256;
};

/** Register translated.pdf through the ordinary translation import, mapping only the translated pages. */
export async function registerTranslation(controller: TranslationPdfImportController, document: DocumentSnapshot, source: AiSource) {
  const status = await sourceStatus(source.sha256);
  if (!status.translation?.translated_pages.length || !status.page_count) throw new Error('登録できる訳文がありません。');
  const bytes = await translatedPdf(source.sha256);
  const failed = new Error('訳文を登録できませんでした。画面上部の案内を確認してください。');
  if (!await controller.stage(new File([Uint8Array.from(bytes)], 'translated.pdf', { type: 'application/pdf' }))) throw failed;
  translationMapping(document.pages, source.resourceId, status.translation.translated_pages, status.page_count)
    .forEach((pageId, index) => { controller.setMapping(index, pageId); });
  if ((await controller.submit()).status !== 'applied') throw failed;
}

/** Save the generated summary as a Markdown note owned by the PDF. Nothing happens if this article is already saved. */
export async function saveSummary(binding: DocumentLibraryBinding, document: DocumentSnapshot, source: AiSource) {
  const library = binding.sessions.getLibrary();
  const article = await summaryText(source.sha256);
  if (library.getSnapshot().items.some(item => item.ownerId === binding.documentId && item.metadata['papeer.summaryArticle'] === article.article_sha256)) return;
  const images = new Map<string, { resourceId: string; sha256: string }>();
  for (const name of summaryImageNames(article.content)) {
    const bytes = await summaryImage(source.sha256, name);
    const resource = { resourceId: crypto.randomUUID(), sha256: await resourceHash(bytes) };
    await binding.repository.storeResource({ id: resource.resourceId, sha256: resource.sha256, mediaType: 'image/png', bytes });
    images.set(name, resource);
  }
  const content = rewriteSummary(article.content, { paperKey: source.sha256.slice(0, 32), images, citation: number => {
    const page = sourcePage(document.pages, source.resourceId, number);
    return page ? { libraryId: binding.repository.scope.libraryId, documentId: binding.documentId, pageId: page.id,
      backgroundRevision: page.backgroundRevision, surface: 'original' } : null;
  } });
  const saved = await library.create({ kind: 'markdown', title: '要約', ownerId: binding.documentId, content,
    metadata: { 'papeer.summary': 'v1', 'papeer.summaryArticle': article.article_sha256 } });
  if (!saved) throw new Error(`要約を保存できませんでした（${library.getSnapshot().error || '資料一覧の状態を確認してください'}）。`);
}
