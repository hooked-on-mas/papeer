import assert from 'node:assert/strict';
import path from 'node:path';
import { runInfo, scenario } from '../lib/app.ts';

const libraryName = 'AI isolated library';

scenario('翻訳と要約を実行して資料へ登録し、本文と要約を切り替える', { timeout: 300_000 }, async (app, t) => {
  const { page } = app;
  await app.api.call('PUT', '/api/settings', { provider: 'api', model: 'papeer-e2e-stub', translation_concurrency: 1,
    provider_options: { api: { base_url: `${runInfo().stubUrl}/v1`, model: 'papeer-e2e-stub' } } });
  await page.getByRole('button', { name: '同期せずこの端末だけで使う', exact: true }).click();
  await page.getByLabel('新しいライブラリの名前').fill(libraryName);
  await page.getByRole('button', { name: '作成', exact: true }).click();
  // Creating the library opens it.
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../tests/fixtures/sample.pdf'));

  const open = page.getByRole('button', { name: '翻訳・要約', exact: true });
  await open.waitFor({ timeout: 60_000 });
  await open.click();
  const dialog = page.getByRole('dialog');
  t.diagnostic('phase: translate');
  await dialog.getByRole('button', { name: '翻訳を開始', exact: true }).click();
  await dialog.getByText('訳文を表示に反映しました。「訳文」「左右」で見られます。', { exact: true }).waitFor({ timeout: 150_000 });
  await dialog.getByText(/（表示に反映済み）/).waitFor();

  t.diagnostic('phase: summary');
  await dialog.getByRole('tab', { name: '要約', exact: true }).click();
  await dialog.getByRole('button', { name: '要約を生成', exact: true }).click();
  await dialog.getByText('要約を保存しました。', { exact: true }).waitFor({ timeout: 120_000 });

  t.diagnostic('phase: settings');
  await dialog.getByRole('tab', { name: 'AI接続設定', exact: true }).click();
  await dialog.getByLabel('接続先', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '接続を確認', exact: true }).click();
  await dialog.getByRole('button', { name: '接続を確認', exact: true }).waitFor();
  await page.keyboard.press('Escape');

  t.diagnostic('phase: switch between body and summary');
  const tabs = page.getByRole('navigation', { name: '本文と要約の切り替え' });
  await tabs.getByRole('button', { name: '要約', exact: true }).click();
  // The stand-in AI answers with the evidence, which has the heading again.
  await page.getByRole('heading', { name: 'サマリー', exact: true }).first().waitFor();
  await page.waitForTimeout(1500);
  // A summary is only read, and it is not among the notes.
  assert.equal(await page.getByRole('textbox', { name: 'Markdownノート', exact: true }).count(), 0);
  await tabs.getByRole('button', { name: '本文', exact: true }).click();
  await open.waitFor();
  await page.getByRole('button', { name: '付属ノート・添付を開く', exact: true }).click();
  const panel = page.getByRole('region', { name: '付属ノート・添付', exact: true });
  await panel.getByText('付属ノート・添付はまだありません。').waitFor();
  await panel.getByRole('button', { name: '要約', exact: true }).click();
  await panel.getByRole('heading', { name: 'サマリー', exact: true }).first().waitFor();
  await open.waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
});
