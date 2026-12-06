import assert from 'node:assert/strict';
import path from 'node:path';
import { runInfo, scenario } from '../lib/app.ts';

const libraryName = 'AI isolated library';

scenario('翻訳と要約を実行して資料へ登録し、本文と要約を切り替える', { seed: false, timeout: 300_000 }, async (app, t) => {
  const { page } = app;
  await app.api.call('PUT', '/api/settings', { provider: 'api', model: 'papeer-e2e-stub', translation_concurrency: 1,
    provider_options: { api: { base_url: `${runInfo().stubUrl}/v1`, model: 'papeer-e2e-stub' } } });
  await page.getByRole('button', { name: '同期せずこの端末だけで使う', exact: true }).click();
  await page.getByLabel('新しいライブラリの名前').fill(libraryName);
  await page.getByRole('button', { name: '作成', exact: true }).click();
  await page.getByRole('button', { name: '一覧に表示', exact: true }).click();
  await page.getByRole('button', { name: libraryName, exact: true }).click();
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
  await page.getByRole('heading', { name: '要約' }).first().waitFor();
  await page.waitForTimeout(1500);
  await tabs.getByRole('button', { name: '本文', exact: true }).click();
  await open.waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
});
