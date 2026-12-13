import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { committed, durable, inks, resource } from './ordinaryStorage.ts';
import { gesture, ordinaryWeb } from './ordinaryWeb.ts';

for (const engine of ['chromium', 'webkit'] as const) test(`ordinary P2 imports rotated CropBox PDF, draws canonical ink and restores resource after restart (${engine})`, { timeout: 180_000 }, async t => {
  const app = await ordinaryWeb(t, engine), page = app.page;
  const fixture = path.resolve(import.meta.dirname, '../../../../../tests/fixtures/shared-coordinate-pages.pdf');
  const title = 'shared-coordinate-pages.pdf';
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(fixture);
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
  const documentId = await page.locator('[data-content-document]').getAttribute('data-content-document'); assert.ok(documentId);
  const published = await committed(page, documentId);
  const background = published.root.pages[0].background; assert.equal(background.kind, 'pdf');
  if (background.kind !== 'pdf') throw new Error('PDF background missing');
  const stored = await resource(page, published.namespace, background.resourceId);
  const source = await readFile(fixture), sourceSha256 = createHash('sha256').update(source).digest('hex');
  assert.equal(stored.metadata.sha256, sourceSha256);
  assert.equal(stored.actualSha256, sourceSha256);
  assert.equal(stored.byteLength, source.byteLength);
  assert.equal(published.root.pages.length, 5);
  // Independent authored fixture has nonzero CropBoxes, rotations 0/90/180/270,
  // and non-default UserUnits. These are physical points, not screen pixels.
  const expected = [[810, 1050], [1400, 1080], [675, 875], [1225, 945], [719.97052, 931.57312]];
  published.root.pages.forEach((physical, index) => {
    assert.ok(Math.abs(physical.widthPt - expected[index][0]) < .01);
    assert.ok(Math.abs(physical.heightPt - expected[index][1]) < .01);
    assert.equal(physical.background.kind, 'pdf');
    if (physical.background.kind === 'pdf') assert.equal(physical.background.pdfPage, index + 1);
  });
  await page.getByLabel('ページ番号', { exact: true }).fill('2');
  await page.getByLabel('ページ番号', { exact: true }).press('Enter');
  await page.locator('[data-rendered="true"] .react-pdf__Page[data-page-number="2"] canvas').waitFor();
  // Reading is first; the writing tools open with the pen, and 図形 picks the arrow.
  await page.getByRole('button', { name: '書き込みツール', exact: true }).click();
  await page.getByRole('button', { name: '図形', exact: true }).click();
  await page.getByRole('menuitem', { name: '矢印', exact: true }).click();
  await page.getByLabel('書き込みの色', { exact: true }).fill('#228855');
  await page.getByLabel('線の太さ', { exact: true }).selectOption('0.006');
  await gesture(page, [[.2, .3], [.45, .4]], 'PDF書き込みレイヤー');
  await page.waitForFunction(() => document.querySelectorAll('[data-ink-id]').length === 1);
  const beforeRestart = await inks(page), ids = beforeRestart.map(value => value.id);
  const saved = await durable(page, documentId, ids, 1);
  const batch = saved.edits[0].batch; assert.equal(batch.kind, 'page');
  if (batch.kind !== 'page') throw new Error('expected actual page edit');
  assert.equal(batch.expected.pageId, published.root.pages[1].id);
  const annotation = batch.changes.find(change => change.type === 'create');
  assert.ok(annotation && annotation.type === 'create' && annotation.annotation.kind === 'ink');
  if (annotation.annotation.kind !== 'ink') throw new Error('expected canonical ink');
  assert.equal(annotation.annotation.geometry.kind, 'arrow');
  assert.equal(annotation.annotation.style.color, '#228855');
  assert.equal(annotation.annotation.style.widthPt, 8.4);
  assert.equal(annotation.annotation.style.highlighter, false);
  const reopened = await app.restart(title);
  await reopened.getByLabel('ページ番号', { exact: true }).fill('2');
  await reopened.getByLabel('ページ番号', { exact: true }).press('Enter');
  await reopened.locator('[data-rendered="true"] .react-pdf__Page[data-page-number="2"] canvas').waitFor();
  const restored = await durable(reopened, documentId, ids, 1);
  assert.deepEqual(restored.root, published.root);
  assert.deepEqual(restored.edits, saved.edits);
  assert.deepEqual(await inks(reopened), beforeRestart);
  assert.deepEqual(await resource(reopened, restored.namespace, background.resourceId), stored);

  // While reading, a tap on a note opens it without choosing a mode first.
  await reopened.getByRole('button', { name: '書き込みツール', exact: true, pressed: false }).click();
  await reopened.getByRole('button', { name: '付箋を貼る', exact: true }).click();
  const layer = reopened.getByLabel('注釈の配置と選択', { exact: true });
  // The page is refitted when a toolbar row comes or goes, so measure it only after it has settled.
  const settled = async () => { await reopened.waitForTimeout(1000); const box = await layer.boundingBox(); assert.ok(box); return box; };
  const size = await settled();
  await layer.click({ position: { x: size.width * .7, y: size.height * .7 } });
  await reopened.getByPlaceholder('メモを入力…').fill('タップで開く付箋');
  await reopened.getByRole('button', { name: '確定', exact: true }).click();
  await reopened.getByPlaceholder('メモを入力…').waitFor({ state: 'detached' });
  // Placing the note goes back to the pen; turning writing off makes the page for reading again.
  await reopened.getByRole('button', { name: 'ペン', exact: true, pressed: true }).waitFor();
  await reopened.getByRole('button', { name: '書き込みツール', exact: true, pressed: true }).click();
  await reopened.getByRole('button', { name: '書き込みツール', exact: true, pressed: false }).waitFor();
  // A tap while the saved note is still being taken in is ignored, so tap again as a reader would.
  const editing = reopened.getByText('付箋を編集', { exact: true });
  for (let attempt = 0; attempt < 5 && !await editing.isVisible(); attempt++) {
    const placed = await settled();
    await reopened.mouse.click(placed.x + placed.width * .7, placed.y + placed.height * .7);
  }
  await reopened.getByText('付箋を編集', { exact: true }).waitFor();
  await reopened.getByRole('button', { name: 'キャンセル', exact: true }).click();
  // A PDF dropped on the window is imported like a chosen one.
  const withText = await readFile(path.resolve(import.meta.dirname, '../../../../../tests/fixtures/sample.pdf'));
  await reopened.evaluate(base64 => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], 'dropped.pdf', { type: 'application/pdf' }));
    document.querySelector('[data-reader-root]')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  }, withText.toString('base64'));
  // It is named after the title the PDF carries, not the file.
  await reopened.getByRole('heading', { name: 'Adaptive Control — Sample Paper', exact: true }).waitFor();

  // Highlighting a selection saves at once; a tap on it then opens the editor.
  await reopened.locator('[data-rendered="true"] .react-pdf__Page canvas').first().waitFor();
  const words = reopened.locator('.react-pdf__Page__textContent span').filter({ hasText: /\S{3}/ }).first();
  await words.waitFor();
  await reopened.waitForTimeout(1000);
  const line = await words.boundingBox(); assert.ok(line);
  await reopened.mouse.move(line.x + 1, line.y + line.height / 2); await reopened.mouse.down();
  await reopened.mouse.move(line.x + line.width - 1, line.y + line.height / 2, { steps: 8 }); await reopened.mouse.up();
  await reopened.getByRole('button', { name: '選択した文章をハイライト', exact: true }).click();
  const opened = reopened.getByText('本文ハイライトを編集', { exact: true });
  for (let attempt = 0; attempt < 5 && !await opened.isVisible(); attempt++) {
    await reopened.waitForTimeout(1000);
    assert.equal(await reopened.getByText('本文ハイライトを作成', { exact: true }).count(), 0);
    const placed = await words.boundingBox(); assert.ok(placed);
    await reopened.mouse.click(placed.x + placed.width / 2, placed.y + placed.height / 2);
  }
  await opened.waitFor();
  t.diagnostic(JSON.stringify({ engine, documentId, importedSha256: sourceSha256,
    physicalPoints: published.root.pages.map(value => [value.widthPt, value.heightPt]), logicalPage: batch.expected.pageId,
    durableBatch: batch.id, resourceRenderedAfterColdRestart: true }));
});
