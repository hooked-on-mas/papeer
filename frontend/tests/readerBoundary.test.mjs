import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { graphBoundaryViolations, moduleGraph } from './boundaryVerifier.mjs';

const src = path.resolve(import.meta.dirname, '../src');

test('shared reader controllers and editing sessions do not import a host or transport', () => {
  for (const file of ['navigation/readerCommands.ts', 'input/useReaderInput.ts', 'input/usePdfPointerInput.ts',
    'input/touchSwipe.ts', '../ink/inkDraft.ts', 'DrawingKindSelect.tsx', 'useInkSurfaceEditor.ts']) {
    assert.deepEqual(graphBoundaryViolations(path.join(src, 'features/reader', file), src, { layer: 'ui',
      forbiddenPaths: /^(api|store|web|adapters|migrations)\/|^features\/reader\/navigation\./ }), [], file);
  }
});

test('canonical document UI and settings never reach legacy or concrete host implementations', () => {
  const forbiddenPaths = /^(api|store|web|adapters|migrations|shell)\/|^app\/Legacy|^features\/reader\/(Legacy|navigation\.|useInkEditor\.|inkStore\.|sticky\/stickyNotesStore\.)/;
  const allowedPackagesByModule = { 'features/reader/pdf/pdfRendering.ts': ['react-pdf', 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'] };
  for (const file of ['DocumentLibraryConnection.tsx', 'ink/useDocumentInkEditor.tsx', 'DocumentWritingToolbar.tsx',
    'annotations/CanonicalPageAnnotations.tsx', 'ink/CanonicalInkDrawing.tsx']) {
    assert.deepEqual(graphBoundaryViolations(path.join(src, 'features/reader', file), src, { layer: 'ui', forbiddenPaths, allowedPackagesByModule }), [], file);
  }
  for (const file of ['ink/DocumentInkSettings.ts', 'ink/canonicalInk.ts', 'ink/canonicalInkOperations.ts']) {
    assert.deepEqual(graphBoundaryViolations(path.join(src, 'features/reader', file), src), [], file);
  }
});

test('both canonical host compositions reach the same frame and related panel', () => {
  const frame = path.join(src, 'features/workspace/CanonicalReaderFrame.tsx');
  assert.deepEqual(graphBoundaryViolations(frame, src, { layer: 'ui',
    forbiddenPaths: /^(api|store|web|adapters|migrations|shell|app)\// }), []);
  for (const host of ['browser', 'desktop']) {
    for (const view of ['DocumentLibraryView', 'MarkdownLibraryView']) {
      const root = path.join(src, `adapters/${host}/${view}.tsx`);
      assert.ok(moduleGraph(root, src).edges.some(([from, to]) => from === root && to === frame), `${host}/${view}`);
    }
  }
  const panel = path.join(src, 'features/workspace/related/RelatedContentPanel.tsx');
  for (const entry of ['main.tsx', 'web/main.tsx']) {
    const graph = moduleGraph(path.join(src, entry), src);
    assert.ok(graph.files.has(frame), entry);
    assert.ok(graph.files.has(panel), `${entry} must use the same related panel`);
  }
});
