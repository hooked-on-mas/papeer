import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api';
import type { ContentRepository } from '../../../runtime/edits/ports';
import { canonicalJson } from '../../../runtime/edits/editModel';
import { readCanonicalPdfResourceBytes, type CanonicalPdfResourceIdentity } from './canonicalPdfResource';
import { openPdfs, type OpenPdf } from './openPdfs';
import { PagePictures } from './pagePictures';
import { releasePicture } from './pdfPicture';
import { pdfjs, pdfRenderingOptions } from './pdfRendering';

type Resources = Pick<ContentRepository, 'scope' | 'readResource'>;
export const openPdfKey = ({ scope, resourceId, sourceRevision }: CanonicalPdfResourceIdentity) => canonicalJson({ scope, resourceId, sourceRevision });
export const takePdf = (resources: Resources, identity: CanonicalPdfResourceIdentity) =>
  openPdfs.take(resources, openPdfKey(identity), () => openPdf(identity, resources));

async function openPdf(identity: CanonicalPdfResourceIdentity, resources: Resources): Promise<OpenPdf> {
  const { bytes, metadata } = await readCanonicalPdfResourceBytes(identity, resources);
  // What is open owns its copies. Metadata cannot be changed after it was checked.
  metadata.pdfPages?.forEach(Object.freeze);
  if (metadata.pdfPages) Object.freeze(metadata.pdfPages);
  Object.freeze(metadata);
  const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'application/pdf' }));
  const pictures = new PagePictures<HTMLCanvasElement>({ release: releasePicture });
  let loading: { task: ReturnType<typeof pdfjs.getDocument>; result: Promise<PDFDocumentProxy> } | undefined;
  let document: PDFDocumentProxy | null = null, broken = false;
  return {
    url, metadata, byteLength: bytes.length, pictures,
    get document() { return document; }, get broken() { return broken; },
    load() {
      if (!loading) {
        // Source formula extraction needs the embedded font's glyph names.
        // The reader shares this document across panes and page changes.
        const task = pdfjs.getDocument({ ...pdfRenderingOptions, url, fontExtraProperties: true });
        loading = { task, result: task.promise.then(value => document = value, (error: unknown) => { broken = true; throw error; }) };
      }
      return loading.result;
    },
    rest() { pictures.rest(); void document?.cleanup(true).catch(() => { /* Something is still being drawn; the limits hold all the same. */ }); },
    close() { pictures.clear(); void loading?.task.destroy().catch(() => {}); URL.revokeObjectURL(url); },
  };
}
