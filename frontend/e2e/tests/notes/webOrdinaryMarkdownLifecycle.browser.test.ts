import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ordinaryWeb } from '../reader/p2/ordinaryWeb.ts';
import { assertOrdinaryMarkdownText, ordinaryMarkdown, ordinaryMarkdownSaved } from '../../support/ordinaryMarkdown.ts';

for (const engine of ['chromium', 'webkit'] as const) test(`ordinary Markdown autosave blur history failed commit retry and restart (${engine})`, { timeout: 240_000 }, async t => {
  const app = await ordinaryWeb(t, engine), page = app.page, title = `P3 Markdown lifecycle ${engine}`;
  let phase = 'create';
  try {
    await page.getByRole('button', { name: 'ノート作成', exact: true }).click();
    const createDialog = page.getByRole('dialog', { name: '新しいノートを作成', exact: true });
    await createDialog.getByLabel('ノートの名前', { exact: true }).fill(title);
    await createDialog.getByLabel('ノートの種類', { exact: true }).selectOption('markdown');
    await createDialog.getByRole('button', { name: 'ノートを作成', exact: true }).click();
    await createDialog.waitFor({ state: 'hidden' });
    let editor = page.getByRole('textbox', { name: 'Markdownノート', exact: true }); await editor.waitFor();
    const id = await page.locator('[data-content-document]').getAttribute('data-content-document'); assert.ok(id);
    phase = 'focused-autosave';
    await editor.fill('自動保存の本文\n');
    const first = await ordinaryMarkdownSaved(page, id, '自動保存の本文\n', 1);
    assert.equal(await editor.evaluate(element => element.contains(document.activeElement)), true, 'autosave completes while the editor retains focus');
    phase = 'blur-and-history';
    await delay(650); // Separate an actual CodeMirror history group.
    await editor.press('Control+End'); await page.keyboard.insertText('追記\n'); await editor.blur();
    const secondText = '自動保存の本文\n追記\n';
    await ordinaryMarkdownSaved(page, id, secondText, 2);
    await page.getByRole('button', { name: 'プレビューと並べる', exact: true }).click();
    editor = page.getByRole('complementary', { name: '右側の編集', exact: true }).getByRole('textbox', { name: 'Markdownノート', exact: true });
    await editor.waitFor(); assert.equal(await page.getByRole('textbox', { name: 'Markdownノート', exact: true }).count(), 1);
    await page.getByRole('button', { name: '元に戻す', exact: true }).click();
    await ordinaryMarkdownSaved(page, id, '自動保存の本文\n', 3);
    await page.getByRole('button', { name: 'やり直す', exact: true }).click();
    await ordinaryMarkdownSaved(page, id, secondText, 4);
    phase = 'actual-commit-abort';
    await page.evaluate(({ namespace, id }) => {
      const probe = { enabled: true, failures: 0, batchIds: [] as string[], retryTrusted: [] as boolean[] };
      (globalThis as unknown as { markdownCommitProbe: typeof probe }).markdownCommitProbe = probe;
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(value, key) {
        if (this.name === 'edits' && this.transaction.mode === 'readwrite' && value?.scope === namespace && value?.value?.batch?.targetId === id && probe.enabled) {
          probe.failures++; probe.batchIds.push(value.value.batch.id); this.transaction.abort();
          throw new DOMException('actual scoped Markdown edit transaction abort', 'AbortError');
        }
        return put.call(this, value, key);
      };
    }, { namespace: first.namespace, id });
    const failedText = secondText + '失敗中も保持\n';
    await editor.fill(failedText); await editor.blur();
    await page.getByRole('alert').filter({ hasText: '入力内容を保持しています' }).waitFor();
    const failed = await ordinaryMarkdown(page, id);
    assert.equal(failed.edits.length, 4); assert.equal(failed.intents.length, 1);
    await assertOrdinaryMarkdownText(editor, failedText);
    await page.getByRole('button', { name: '並べて表示をやめる', exact: true }).click();
    assert.equal(await page.getByRole('complementary', { name: '右側の編集', exact: true }).count(), 1);
    await assertOrdinaryMarkdownText(editor, failedText);
    const afterGuard = await ordinaryMarkdown(page, id); assert.deepEqual(afterGuard.intents, failed.intents);
    phase = 'same-id-retry';
    const guardAlert = page.getByRole('alert').filter({ hasText: '保存を確認してから表示位置を変更してください。' });
    await guardAlert.waitFor();
    const retry = guardAlert.getByRole('button', { name: '再試行', exact: true });
    // Keep the real storage fault active through locator/action preparation. A scheduled
    // autosave must not succeed in the gap before the user's explicit retry click.
    await retry.evaluate(button => button.addEventListener('click', event => {
      const probe = (globalThis as unknown as { markdownCommitProbe: { enabled: boolean; retryTrusted: boolean[] } }).markdownCommitProbe;
      probe.retryTrusted.push(event.isTrusted); probe.enabled = false;
    }, { capture: true, once: true }));
    const probe = await page.evaluate(() => (globalThis as unknown as { markdownCommitProbe: {
      enabled: boolean; failures: number; batchIds: string[] } }).markdownCommitProbe);
    assert.ok(probe.failures >= 1); assert.equal(new Set(probe.batchIds).size, 1, 'all failed attempts use the retained batch ID');
    await retry.click();
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as { markdownCommitProbe: { retryTrusted: boolean[] } }).markdownCommitProbe.retryTrusted), [true]);
    const recovered = await ordinaryMarkdownSaved(page, id, failedText, 5);
    assert.ok(recovered.edits.some(edit => edit.batch.id === probe.batchIds[0]));
    phase = 'typing-after-recovery';
    const finalText = failedText + '保存後の追記\n'; await editor.fill(finalText); await editor.blur();
    const final = await ordinaryMarkdownSaved(page, id, finalText, 6);
    await page.getByRole('button', { name: '並べて表示をやめる', exact: true }).click();
    assert.equal(await page.getByRole('textbox', { name: 'Markdownノート', exact: true }).count(), 1);
    phase = 'cold-restart'; const reopened = await app.restart(title);
    assert.equal(await reopened.locator('[data-content-document]').getAttribute('data-content-document'), id);
    const restored = await ordinaryMarkdownSaved(reopened, id, finalText, 6); assert.deepEqual(restored, final);
    t.diagnostic(JSON.stringify({ engine, id, focusedAutosave: true, blurFlush: true, toolbarUndoRedoAcrossPlacement: true,
      failedBatchId: probe.batchIds[0], failureAttempts: probe.failures, sameIdRetry: true, durableOperations: 6, coldRestart: true }));
  } catch (error) { console.error(JSON.stringify({ phase, error: String(error), body: await page.locator('body').innerText().catch(String) })); throw error; }
});

for (const engine of ['chromium', 'webkit'] as const) test(`attached note is edited beside its paper and receives quotes (${engine})`, { timeout: 240_000 }, async t => {
  const app = await ordinaryWeb(t, engine), page = app.page;
  const paper = 'canonical-highlight.pdf', noteTitle = '付属メモ';
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../../tests/fixtures', paper));
  await page.getByRole('heading', { name: paper, exact: true }).waitFor();
  const content = page.locator('[data-content-document]');
  const paperId = await content.getAttribute('data-content-document'); assert.ok(paperId);
  await page.getByRole('button', { name: `「${paper}」の操作`, exact: true }).click();
  await page.getByRole('menuitem', { name: '付属ノートを作成', exact: true }).click();
  const createDialog = page.getByRole('dialog', { name: '新しいノートを作成', exact: true });
  await createDialog.getByLabel('ノートの名前', { exact: true }).fill(noteTitle);
  await createDialog.getByRole('button', { name: 'ノートを作成', exact: true }).click();
  await createDialog.waitFor({ state: 'hidden' });
  // The new note opens by itself; go back to the paper before reading beside it.
  await page.getByRole('heading', { name: noteTitle, exact: true, level: 1 }).waitFor();
  await page.getByRole('button', { name: paper, exact: true }).click();
  await page.getByRole('heading', { name: paper, exact: true }).waitFor();

  await page.getByRole('button', { name: '付属ノート・添付を開く', exact: true }).click();
  const panel = page.getByRole('region', { name: '付属ノート・添付', exact: true });
  await panel.getByRole('button', { name: noteTitle }).click();
  const editor = panel.getByRole('textbox', { name: 'Markdownノート', exact: true }); await editor.waitFor();
  assert.equal(await content.getAttribute('data-content-document'), paperId, 'the paper stays the current document');
  // Long enough that its end is off screen.
  await editor.fill('横で書いた本文\n' + '行\n'.repeat(80));
  await page.keyboard.press('Control+Home');
  await panel.getByRole('status').filter({ hasText: '保存済み' }).waitFor();
  await page.getByRole('heading', { name: paper, exact: true }).waitFor();

  // A quote taken from the paper appears in the open note without leaving either.
  const writing = page.getByRole('button', { name: '書き込みツール', exact: true });
  if (await writing.getAttribute('aria-pressed') === 'true') await writing.click();
  const line = page.locator('[data-rendered="true"] .textLayer span[role="presentation"]').first();
  await line.waitFor();
  // WebKit ignores a drag made in the same instant the tool changes, so drag until it registers.
  const selection = page.locator('[data-managed-pdf-selection-overlay]').getByText('文字を選択しました');
  for (let attempt = 0; attempt < 5 && !await selection.count(); attempt++) {
    await delay(300);
    const box = await line.boundingBox(); assert.ok(box);
    await page.mouse.move(box.x + 1, box.y + box.height / 2); await page.mouse.down();
    await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 8 }); await page.mouse.up();
  }
  await selection.waitFor({ state: 'attached' });
  await page.getByRole('button', { name: '選択した文章をノートへ追加', exact: true }).click();
  const append = page.getByRole('dialog', { name: '引用をノートへ追加', exact: true });
  await append.getByRole('button', { name: 'ノートへ追加', exact: true }).click();
  // The confirmation is a passing notice, not a dialog to dismiss.
  await page.getByRole('status').filter({ hasText: 'に追加しました' }).waitFor();
  const quote = editor.locator('.cm-line').filter({ hasText: /^> / }).first();
  await quote.waitFor();
  assert.equal(await quote.evaluate(element => {
    const line = element.getBoundingClientRect(), scroller = element.closest('.cm-scroller')!.getBoundingClientRect();
    return line.top >= scroller.top && line.bottom <= scroller.bottom;
  }), true, 'the appended quote is scrolled into view');
  // The citation shows as its label alone and is deleted as one piece.
  const citation = editor.locator('.cm-citation');
  assert.match(await citation.innerText(), /^出典/);
  assert.doesNotMatch(await editor.innerText(), /papeer:/);
  await editor.locator('.cm-line').filter({ has: page.locator('.cm-citation') }).click();
  await page.keyboard.press('End'); await page.keyboard.press('Backspace');
  await citation.waitFor({ state: 'detached' });
  assert.doesNotMatch(await editor.innerText(), /出典|papeer:/);
  await page.keyboard.press('ControlOrMeta+z');
  await citation.waitFor();

  await panel.getByRole('button', { name: 'ノートを全画面で開く', exact: true }).click();
  await page.getByRole('heading', { name: noteTitle, exact: true, level: 1 }).waitFor();
  assert.notEqual(await content.getAttribute('data-content-document'), paperId);
  const full = page.getByRole('textbox', { name: 'Markdownノート', exact: true });
  await full.locator('.cm-line').filter({ hasText: '横で書いた本文' }).waitFor();
  assert.equal(await full.count(), 1, 'one note is never edited in two places');

  await page.getByRole('button', { name: '前の資料に戻る', exact: true }).click();
  await page.getByRole('heading', { name: paper, exact: true }).waitFor();
  await editor.locator('.cm-line').filter({ hasText: '横で書いた本文' }).waitFor();
  await panel.getByRole('button', { name: '付属の一覧に戻る', exact: true }).click();
  await panel.getByRole('button', { name: noteTitle }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Markdownノート', exact: true }).count(), 0);
});
