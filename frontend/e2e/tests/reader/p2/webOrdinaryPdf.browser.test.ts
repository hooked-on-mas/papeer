import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { committed, durable, inks, resource } from './ordinaryStorage.ts';
import { gesture, ordinaryWeb } from './ordinaryWeb.ts';

test('PDF selection only offers TeX copy for a complete formula', { timeout: 120_000 }, async t => {
  const { page } = await ordinaryWeb(t, 'chromium');
  const pdf = await PDFDocument.create(), sheet = pdf.addPage();
  const italic = await pdf.embedFont(StandardFonts.HelveticaOblique);
  sheet.drawText('Compute', { x: 60, y: 700, size: 20 });
  sheet.drawText('x', { x: 160, y: 700, size: 20, font: italic });
  sheet.drawText('2', { x: 170, y: 707, size: 12 });
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles({
    name: 'formula.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()),
  });
  const layer = page.locator('[data-rendered="true"] .textLayer').first();
  await layer.getByText('Compute', { exact: true }).waitFor();
  const copy = page.getByRole('button', { name: '選択した文章をコピー', exact: true });
  const tex = page.getByRole('button', { name: '選択した文章をTeXでコピー', exact: true });
  await layer.press('Enter');
  await page.keyboard.press('Shift+ArrowRight');
  await copy.waitFor();
  assert.equal(await tex.count(), 0, 'prose only');
  await page.keyboard.press('Shift+End');
  await tex.waitFor();
  await page.keyboard.press('Shift+ArrowLeft');
  await copy.waitFor();
  assert.equal(await tex.count(), 0, 'the exponent is outside the selection');
});

test('clipping a PDF offers text and TeX for the rectangle only', { timeout: 120_000 }, async t => {
  const { page } = await ordinaryWeb(t, 'chromium');
  await page.context().grantPermissions(['clipboard-write', 'clipboard-read']);
  const pdf = await PDFDocument.create(), sheet = pdf.addPage();
  sheet.drawText('Compute', { x: 60, y: 700, size: 20 });
  sheet.drawText('x', { x: 160, y: 700, size: 20, font: await pdf.embedFont(StandardFonts.HelveticaOblique) });
  sheet.drawText('2', { x: 170, y: 707, size: 12 });
  sheet.drawText('Other column', { x: 340, y: 660, size: 20 });
  sheet.drawText('Second line', { x: 60, y: 620, size: 20 });
  sheet.drawText('Name', { x: 60, y: 550, size: 20 });
  sheet.drawText('Value', { x: 200, y: 550, size: 20 });
  sheet.drawText('Data', { x: 60, y: 510, size: 20 });
  sheet.drawText('100', { x: 200, y: 510, size: 20 });
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles({
    name: 'clip.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()),
  });
  await page.locator('[data-rendered="true"] .textLayer [data-pdf-tex]').first().waitFor();
  const clip = page.getByRole('button', { name: '範囲を切り抜く', exact: true });
  const dialog = page.getByRole('dialog', { name: '切り抜き' });
  const selectBox = async (left: number, bottom: number, right: number, top = 735) => {
    await clip.click();
    await gesture(page, [[left / sheet.getWidth(), 1 - top / sheet.getHeight()],
      [right / sheet.getWidth(), 1 - bottom / sheet.getHeight()]], 'PDF書き込みレイヤー');
    await dialog.getByRole('button', { name: /^文字/ }).click();
  };
  await selectBox(44, 610, 202);
  const preview = dialog.locator('canvas');
  const image = await preview.boundingBox(), result = await dialog.getByLabel('数式プレビュー').boundingBox();
  assert.ok(image && result && image.height > 200 && image.x + image.width <= result.x,
    'the selected PDF is large enough to read alongside the rendered math');
  await dialog.getByRole('button', { name: '画像を拡大' }).click();
  assert.ok((await preview.boundingBox())!.width > image.width);
  await dialog.getByRole('button', { name: '画像を標準の大きさに戻す' }).click();
  assert.ok(Math.abs((await preview.boundingBox())!.width - image.width) < 1);
  assert.ok(await preview.evaluate(canvas => {
    if (!(canvas instanceof HTMLCanvasElement)) return false;
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    return data.some((byte, i) => i % 4 === 3 && byte > 0 && data[i - 1] < 160);
  }), 'the preview contains ink from the PDF');
  await dialog.locator('.katex msup').first().waitFor({ state: 'attached' });
  assert.equal(await dialog.getByRole('textbox').count(), 0);
  await dialog.getByRole('button', { name: 'TeXでコピー' }).click();
  await dialog.waitFor({ state: 'hidden' });
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /Compute\s*\$x\^\{2\}\$\s*Second line/);
  assert.doesNotMatch(copied, /Other column/);
  await selectBox(156, 689, 191);
  await dialog.getByRole('button', { name: 'TeXを編集' }).click();
  const expression = dialog.getByLabel('TeXの数式 1');
  await expression.fill('x^{');
  await dialog.getByRole('alert').waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'TeXでコピー' }).isDisabled(), true);
  await expression.fill('\\mathbb{R}^{n_{\\theta}}');
  await dialog.locator('.katex msup msub').waitFor({ state: 'attached' });
  const format = dialog.getByLabel('TeXのコピー形式');
  await format.selectOption('display');
  await format.selectOption('brackets');
  await dialog.getByRole('button', { name: 'TeXでコピー' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '\\[\\mathbb{R}^{n_{\\theta}}\\]');
  await selectBox(156, 689, 191);
  assert.equal(await format.inputValue(), 'display');
  await dialog.getByRole('button', { name: 'ノートへ追加' }).click();
  const quote = page.getByRole('dialog', { name: '引用をノートへ追加' });
  await quote.locator('.katex msup').first().waitFor({ state: 'attached' });
  await quote.getByRole('button', { name: '追加を取り消す' }).click();
  await selectBox(156, 689, 170);
  assert.equal(await dialog.getByRole('button', { name: 'TeXでコピー' }).count(), 0);
  await dialog.getByRole('button', { name: 'コピー', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'x');
  await selectBox(44, 495, 290, 575);
  await dialog.getByRole('button', { name: '表', exact: true }).click();
  await dialog.getByRole('button', { name: '表を編集' }).click();
  await dialog.getByLabel('2行2列').fill('1,200');
  await dialog.getByLabel('表のコピー形式').selectOption('CSV');
  await page.setViewportSize({ width: 390, height: 844 });
  const compact = await preview.boundingBox(), table = await dialog.getByRole('table').boundingBox();
  assert.ok(compact && table && compact.y + compact.height <= table.y, 'a narrow screen stacks the preview above the table');
  await dialog.getByRole('button', { name: 'CSVでコピー' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^Name,Value\r?\nData,"1,200"$/);
});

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
  // Pages turned before they are drawn leave nothing behind.
  await page.evaluate(async () => { for (const name of ['次のページ', '次のページ', '次のページ', '前のページ', '前のページ', '前のページ']) {
    document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click(); await new Promise(resolve => setTimeout(resolve, 40)); } });
  await page.locator('[data-rendered="true"] .react-pdf__Page[data-page-number="2"] canvas').waitFor();
  assert.equal(await page.locator('.react-pdf__Page').count(), 1);
  await page.locator('[data-page-picture]').waitFor({ state: 'detached' });
  // Clipping a PDF never opens the writing tools, even while choosing the destination.
  const clip = page.getByRole('button', { name: '範囲を切り抜く', exact: true });
  const writing = page.getByRole('button', { name: '書き込みツール', exact: true });
  await clip.click();
  assert.equal(await writing.getAttribute('aria-pressed'), 'false');
  await gesture(page, [[.25, .25], [.45, .4]], 'PDF書き込みレイヤー');
  await page.getByLabel('切り抜き先', { exact: true }).selectOption('note');
  await page.getByRole('button', { name: '画像をノートへ追加' }).click();
  await page.getByText('選択範囲の画像と出典を追加します。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '追加を取り消す', exact: true }).click();
  assert.equal(await clip.getAttribute('aria-pressed'), 'false');
  assert.equal(await writing.getAttribute('aria-pressed'), 'false');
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

for (const engine of ['chromium', 'webkit'] as const) test(`pages shown one under another follow the scrolling and take a stroke where the pen comes down (${engine})`, { timeout: 180_000 }, async t => {
  const app = await ordinaryWeb(t, engine), page = app.page, title = 'shared-coordinate-pages.pdf';
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../../../tests/fixtures', title));
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
  const documentId = await page.locator('[data-content-document]').getAttribute('data-content-document'); assert.ok(documentId);
  const published = await committed(page, documentId), number = page.getByLabel('ページ番号', { exact: true });
  const showing = (value: string) => page.waitForFunction(expected => document.querySelector<HTMLInputElement>('input[aria-label="ページ番号"]')?.value === expected, value);
  await page.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: false }).click();
  await page.getByRole('button', { name: '書き込みツール', exact: true, pressed: false }).click();
  const second = page.locator(`[data-stacked-page="${published.root.pages[1].id}"]`), stage = page.locator('[data-page-stack]');
  await second.locator('canvas').waitFor();
  // The pages differ in size and rotation, and still stand one under another without overlapping.
  await page.waitForTimeout(500);
  const first = (await page.locator(`[data-stacked-page="${published.root.pages[0].id}"]`).boundingBox())!;
  let box = (await second.boundingBox())!; assert.ok(box.y >= first.y + first.height);
  // Bring the head of the second page into view: the first is still the one being read.
  await page.mouse.move(box.x + box.width / 2, 600);
  await page.mouse.wheel(0, box.y - 850); await page.waitForTimeout(800);
  assert.equal(await number.inputValue(), '1');
  box = (await second.boundingBox())!;
  await page.mouse.move(box.x + 80, box.y + 60); await page.mouse.down();
  await page.mouse.move(box.x + 220, box.y + 90, { steps: 12 }); await page.mouse.up();
  await showing('2');
  assert.ok(Math.abs((await second.boundingBox())!.y - box.y) < 2, 'taking a page over does not move it');
  await page.waitForFunction(() => document.querySelectorAll('[data-ink-id]').length === 1);
  const written = await inks(page), saved = await durable(page, documentId, written.map(value => value.id), 1), batch = saved.edits[0].batch;
  assert.ok(batch.kind === 'page'); assert.equal(batch.expected.pageId, published.root.pages[1].id);
  // Zooming on and on keeps the point under the pointer and the page, also where the next frame is late to come.
  await number.fill('3'); await number.press('Enter'); await page.waitForTimeout(800);
  const third = page.locator(`[data-stacked-page="${published.root.pages[2].id}"]`), under = async () => { const at = (await third.boundingBox())!; return (500 - at.y) / at.height; };
  await page.mouse.wheel(0, -200); await page.waitForTimeout(800);
  const point = await under(), { height } = (await third.boundingBox())!; assert.ok(point > 0 && point < 1);
  const release = await page.evaluateHandle(() => { const frame = window.requestAnimationFrame;
    window.requestAnimationFrame = callback => frame(() => { setTimeout(() => callback(performance.now()), 500); }); return () => { window.requestAnimationFrame = frame; }; });
  await page.mouse.move(box.x + box.width / 2, 500); await page.keyboard.down('Control');
  for (const [amount, scale] of [[-100, 1.8], [100, 1]]) {
    for (let turn = 0; turn < 3; turn++) { await page.mouse.wheel(0, amount); await page.waitForTimeout(250); }
    await page.waitForTimeout(1200);
    const now = (await third.boundingBox())!.height; assert.ok(Math.abs(now / height - scale) < .1, `zoomed ${now / height} times`);
    assert.ok(Math.abs(await under() - point) * now < 8, `${point} became ${await under()}`); assert.equal(await number.inputValue(), '3');
  }
  await page.keyboard.up('Control'); await release.evaluate(restore => restore());
  for (let turn = 0; turn < 40 && await number.inputValue() !== '5'; turn++) { await page.mouse.wheel(0, 400); await page.waitForTimeout(150); }
  assert.equal(await number.inputValue(), '5');
  await stage.waitFor();
  const reopened = await app.restart(title);
  await reopened.locator('[data-page-stack]').waitFor();
  // Wheeled over while its PDF is still on its way, the paper opens where it was left all the same.
  await reopened.addInitScript(() => {
    const Real = window.Worker, waiting: (() => void)[] = []; let held = true;
    window.Worker = function (url: string | URL, options?: WorkerOptions) {
      const worker = new Real(url, options), post = worker.postMessage.bind(worker) as (...message: unknown[]) => void;
      if (String(url).includes('pdf.worker')) worker.postMessage = (...message: unknown[]) => { if (held) waiting.push(() => post(...message)); else post(...message); };
      return worker;
    } as unknown as typeof Worker;
    Object.assign(window, { pdfWaiting: () => waiting.length > 0, letPdfIn: () => { held = false; for (const send of waiting.splice(0)) send(); } });
  });
  await reopened.reload();
  const pane = reopened.locator('[data-pdf-scroller]'), steps = ['同期せずこの端末だけで使う', app.library, title].map(name => reopened.getByRole('button', { name, exact: true }));
  for (let step = 0; step < 4 && !await pane.isVisible(); step++) {
    await steps.reduce((any, button) => any.or(button), pane).first().waitFor();
    for (const button of steps) if (!await pane.isVisible() && await button.isVisible()) { await button.click(); await reopened.waitForTimeout(700); }
  }
  await reopened.waitForFunction(() => (window as unknown as { pdfWaiting(): boolean }).pdfWaiting());
  const frame = (await pane.boundingBox())!; await reopened.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
  let turning = true; const wheel = (async () => { while (turning) { await reopened.mouse.wheel(0, 2); await reopened.waitForTimeout(8); } })();
  await reopened.waitForTimeout(300); assert.equal(await reopened.locator('[data-page-stack]').count(), 0);
  await reopened.evaluate(() => (window as unknown as { letPdfIn(): void }).letPdfIn()); await reopened.locator('[data-page-stack]').waitFor(); await reopened.waitForTimeout(500);
  turning = false; await wheel; await reopened.waitForTimeout(1000);
  assert.equal(await reopened.getByLabel('ページ番号', { exact: true }).inputValue(), '5');
  await reopened.getByLabel('ページ番号', { exact: true }).fill('1'); await reopened.getByLabel('ページ番号', { exact: true }).press('Enter');
  // Seen on the second page from the first.
  await reopened.locator(`[data-stacked-page="${published.root.pages[1].id}"] [data-ink-id="${written[0].id}"]`).waitFor({ state: 'attached' });
  // Its words can be selected straight after the page has been put into the stack, and out of it.
  await reopened.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../../../tests/fixtures/sample.pdf'));
  await reopened.getByRole('heading', { name: 'Adaptive Control — Sample Paper', exact: true }).waitFor();
  const mark = reopened.getByRole('button', { name: '選択した文章をハイライト', exact: true });
  const words = reopened.locator('.react-pdf__Page__textContent span').filter({ hasText: /\S{3}/ }).first();
  for (const stacked of [true, false]) {
    if (!stacked) await reopened.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: true }).click();
    await reopened.locator('[data-page-stack]').waitFor({ state: stacked ? 'attached' : 'detached' });
    await words.waitFor(); await reopened.waitForTimeout(1000);
    const line = await words.boundingBox(); assert.ok(line);
    await reopened.mouse.move(line.x + 1, line.y + line.height / 2); await reopened.mouse.down();
    await reopened.mouse.move(line.x + line.width - 1, line.y + line.height / 2, { steps: 8 }); await reopened.mouse.up();
    await mark.waitFor(); await reopened.keyboard.press('Escape');
    if (await mark.isVisible()) { const page = await reopened.locator('[data-pdf-surface]').boundingBox(); assert.ok(page); await reopened.mouse.click(page.x + page.width - 5, page.y + page.height / 2); }
    await mark.waitFor({ state: 'detached' });
  }
  // A page that is replaced is shown at once, not only after the next change to the document.
  const heading = reopened.locator('.react-pdf__Page__textContent').filter({ hasText: 'Adaptive Control' });
  await heading.waitFor();
  await reopened.getByLabel('差し替える原文PDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../../../tests/fixtures', title));
  await reopened.getByRole('button', { name: 'PDFページを適用', exact: true }).click();
  await heading.waitFor({ state: 'detached' });
  // Closing the form lays the page out anew, which empties its words for a moment.
  await reopened.waitForTimeout(1000); assert.equal(await heading.count(), 0);
});

test('原文 and 訳文 side by side scroll together, page for page', { timeout: 180_000 }, async t => {
  const app = await ordinaryWeb(t, 'chromium'), page = app.page, title = 'shared-coordinate-pages.pdf', fixtures = path.resolve(import.meta.dirname, '../../../../../tests/fixtures');
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.join(fixtures, title));
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
  const documentId = await page.locator('[data-content-document]').getAttribute('data-content-document'); assert.ok(documentId);
  const { root: { pages } } = await committed(page, documentId);
  await page.getByLabel('取り込む訳文PDF', { exact: true }).setInputFiles(path.join(fixtures, 'sample.pdf'));
  await page.getByRole('button', { name: 'ページ番号が同じもの同士で対応させる' }).click();
  await page.getByRole('button', { name: '訳文PDFを登録する' }).click();
  await page.getByRole('button', { name: '左右', exact: true }).click();
  await page.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: false }).click();
  const original = page.locator('[data-reader-surface="original"]'), translated = page.locator('[data-reader-surface="translated"]');
  const rows = (id: string) => Promise.all([original, translated].map(side => side.locator(`[data-stacked-page="${id}"], [data-missing-page="${id}"]`).boundingBox()));
  const level = async (id: string) => { const [left, right] = await rows(id); assert.ok(left && right); assert.ok(Math.abs(left.y - right.y) <= 2, `${left.y} and ${right.y}`); return left.y; };
  await translated.locator('[data-stacked-page] canvas').first().waitFor(); await page.waitForTimeout(800);
  const before = await level(pages[1].id), box = (await translated.boundingBox())!;
  // Scrolling over the side that is not being read moves both, and does not pick it.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.wheel(0, 200); await page.waitForTimeout(800);
  assert.ok(Math.abs(await level(pages[1].id) - before + 200) <= 2);
  assert.equal(await original.getAttribute('data-active-surface'), 'true');
  // The last page has no translation: its place stays empty, level with the original.
  const number = page.getByLabel('ページ番号', { exact: true }); await number.fill('5'); await number.press('Enter');
  await translated.locator(`[data-missing-page="${pages[4].id}"]`).waitFor(); await page.waitForTimeout(800);
  await level(pages[4].id);
  // Shown a page at a time and one under another again, after the other side was scrolled: still at the same page.
  const shown = async () => { const top = await level(pages[4].id); assert.ok(top > box.y - box.height / 2 && top < box.y + box.height / 2, `${top} in ${box.y}+${box.height}`); return top; };
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.wheel(0, -40); await page.waitForTimeout(800); await shown();
  await page.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: true }).click(); await page.waitForTimeout(800);
  await page.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: false }).click(); await page.waitForTimeout(1200); await shown();
  // Also a page at a time the contents column still tells of the translation's PDF there, which has none.
  const contents = page.getByRole('button', { name: 'このPDFには目次がありません', exact: true });
  await number.fill('1'); await number.press('Enter'); await page.waitForTimeout(800); await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.locator('[data-reader-surface="translated"][data-active-surface="true"]').waitFor();
  await page.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: true }).click(); await contents.waitFor();
  await number.fill('5'); await number.press('Enter'); await translated.getByText('このページの訳文はまだありません。').waitFor();
  await page.waitForTimeout(500); assert.ok(await contents.isVisible());
  // One under another, a finger moves the side being read also where its page is missing.
  await page.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: false }).click(); await page.waitForTimeout(1200);
  const resting = await shown(), cdp = await page.context().newCDPSession(page), finger = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: box.x + box.width / 2, y, id: 1 }] });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await finger('touchStart', 500); for (let y = 520; y <= 700; y += 20) { await finger('touchMove', y); await page.waitForTimeout(20); }
  await page.waitForTimeout(150); await finger('touchEnd'); await page.waitForTimeout(1000);
  const dragged = await level(pages[4].id) - resting; assert.ok(Math.abs(dragged - 200) < 30, `moved by ${dragged}`);
  // Come to by scrolling, that page is also where the pages stand when they are put one under another again.
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await number.fill('4'); await number.press('Enter'); await page.waitForTimeout(800); await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let turn = 0; turn < 20 && await number.inputValue() !== '5'; turn++) { await page.mouse.wheel(0, 150); await page.waitForTimeout(300); }
  assert.equal(await number.inputValue(), '5'); assert.equal(await translated.getAttribute('data-active-surface'), 'true');
  await page.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: true }).click(); await page.waitForTimeout(800);
  await page.getByRole('button', { name: '縦に続けて表示', exact: true, pressed: false }).click(); await page.waitForTimeout(1200); await shown();
});
