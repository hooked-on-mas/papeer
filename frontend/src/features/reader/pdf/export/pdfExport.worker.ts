import { exportCanonicalPdf } from './vectorWriter.ts';
import type { PdfExportRequest } from './ports.ts';

self.onmessage = (event: MessageEvent<{ id: string; request: PdfExportRequest }>) => {
  const { id, request } = event.data;
  void exportCanonicalPdf(request).then(
    bytes => {
      const transfer: Transferable[] = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : [];
      self.postMessage({ id, bytes }, { transfer });
    },
    error => self.postMessage({ id, error: error instanceof Error ? error.message : 'pdf-export-failed' }),
  );
};
