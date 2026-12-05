# 作業ログ

新しいものを上に書く。1作業＝数行。**解決した失敗の詳細は消してよい。** 未解決の問題だけ「未解決」節に残す。

## 未解決

- Web 再接続の軽微な点（独立レビュー低、未対応）：前回ライブラリを開けないと「再確認」を押すまで理由が出ない／別タブ使用中は「Googleに接続」を押して初めて理由が出る／オフラインで開いたライブラリは「前回」に記憶しない／PC 版の Drive ライブラリは名前が出ない。

## 記録

### 2026-12-05
- Web 版の再接続を改善：期限内の再読み込みは自動再接続して前回の Google Drive ライブラリを開き、閉じた後は「Googleに接続」1回で戻る。「別のアカウントで接続」を追加し、サイドバー下部にライブラリ名を表示。実 Google（内蔵ブラウザー・テスト用ライブラリ）で再読み込みと開き直し後の復帰を確認。別アカウント切替の実 Google と iPad 実機は未確認。電波はあるが通信できない状態の起動では、Google の SDK 読込を最大15秒待つ。

### 2026-11-29
- 旧 PC 実データ（原文・訳文 PDF 含む全件）をバックアップの上、本番 Google Drive ライブラリへ移行し、親フォルダーの件数バッジに子孫フォルダー配下の件数を含める修正と GitHub Pages 公開を反映した。
- リポジトリ後片付けと独立コードレビュー（Round 1〜3 収束）を実施。到達不能な旧 UI／ストア／API／旧 E2E テスト・孤立スクリプト・未使用 npm 8 パッケージ・未使用 Rust プラグイン（`tauri-plugin-notification` / `tauri-plugin-opener` / `glob`）・macOS 未接続メニュー項目・不要権限を削減し、完了済み詳細設計書と孤立 v1 文書を `docs/archive/` へ移管、ライセンス台帳・`rust-dependency-review.md`（`zbus` 系警告 3 件解消）・ワークフロー（Node 24 統一）・`vite.web.config.ts` の PC 混入ガードを更新した。
- レビューで検出した実運用不具合を修正・検証：`migrate_legacy_data.py` の書誌キー（`author`/`year`/`arxiv_id`）・2段所有平坦化・リモート向け `upload="pending"` 単一トランザクション化、PC 版 Google Drive の一時通信断耐性、日本語 76 文字超タイトル書き出しの UTF-8 200B 切り詰め、`openScope` 再認可解放リーク、`/shutdown` タイムアウトと終了拒否通知の閉じる操作、PDF 書き出しの `\t`/`\r` 正規化とワーカーバッファ転送、参照固定のページ番号表示、切り抜き時の `手書き・図形を含める` 行表示、PWA 出力フォントの遅延キャッシュ、`_handles` リーク解消、および Markdown 競合解決拒否時のロック解除（`canDiscardRejected`）。

### 2026-11-28
- M4（データ移行と PC 版の切り替え準備）を実装し、独立レビュー承認を得た。旧 PC データ（v8/v9）を読み取り専用で検査・バックアップ・変換してローカルまたは既存 Google Drive ライブラリへ取り込む一時 CLI（`tools/migrate_legacy_data.py`）と 1 枚手順書（[migration-runbook.md](migration-runbook.md)）を作成し、`SqliteEditRepository` の一括受信時の不要な再検証ループを最適化した。あわせて `tools/trial/`、`NativeRecoveryApp`、旧トップレベル入口および PC・Web の旧ブラウザデータ起動保留チェックを削除し、実データに対する一時フォルダーへの変換ドライランで警告なし完了を確認。
- GitHub Pages 配信の依存監査（Python / JS / Rust）とライセンス台帳を更新し、`origin/main` 経由で Web PWA を公開済み。

### 2026-11-26
- M3（Web PWA 配信準備・iPad オフライン利用 UI）の実装と検証を完了（実機確認・Pages 配信待ち）。本番 Web での Service Worker 自動登録と安全時のみ更新再読み込みする通知バー・ホーム画面追加案内（`WebPwaRuntime`）、起動画面・サイドバーからのオフライン利用許可／パスフレーズ起動 UI の復元と整形、Node 24 strip-only 互換修正、および Pages CI 向け `test-web.mjs` の主要スイート整理・オフライン E2E 追従を反映し、実画面スクリーンショットと独立レビュー承認を確認。

### 2026-11-23
- `dev:web` 起動時の PDF 取込み失敗を修正：`vite.web.config.ts` の Vite 最適化キャッシュを `node_modules/.vite-web` へ分離して遅延読み込み PDF/Markdown 依存を事前最適化し（`504 Outdated Optimize Dep` 解消）、Web 側リポジトリ証跡生成での `Uint8Array` 巨大 JSON 化回避と添付／PDF 取込み失敗時の安全な警告ログ出力を追加。

### 2026-11-22
- M2 実機確認 Phase 1 で見つかった Google Drive 連携の不具合を修正：ファイル作成直後の非同期 `version` 更新・`sha256Checksum` 後追い付与を前提とした検証および新規作成直後の短期リトライ対応、ログイン・一覧取得（`list`）時の不要な記述子再検証削減・並列化による往復回数削減、未完了作成リクエスト待機中の文言修正を実施。
- M2（実 Google Drive 同期）に向けた事前実装・整備を実施（実機確認待ち）。Web 側の 4 MiB 超チャンク resumable upload、PC 側の `list_files` ページング上限引き上げとランダム multipart 境界、PC 起動時の保存済み DPAPI トークン自動再接続・終了時保持（`reconnect-saved` / `release`、オフライン編集中ガードとフォールバック時の grant 回収・スコープ限定無効化を含む）、サイドバー同期ステータス表示と F35 競合パネル整形、起動画面の `<label htmlFor>` 修正および E2E 追従を反映。
- M1.5（普段使いできる GUI の復元）を完了。`WorkspaceChrome`・`LibraryRows`・`components/ui/*` を使った左リサイズ可能サイドバー（iPad 狭幅は選択後自動で閉じるオーバーレイ）・アイコン付きツリーと行メニュー・コンパクトな 2 段リーダー＆書き込みバー・各種ダイアログへ載せ替え、実画面スクリーンショットと主要 E2E（Chromium／WebKit）の通過を確認した。
- 実機確認①で本番入口が仮画面（素の HTML ボタン縦積み）のままだったことが判明。M2 の前に M1.5（元の Papeer 風 GUI の復元）を差し込み、主要 E2E のみ追従・仮画面前提の旧 E2E は整理削減する方針と、GUI 変更時の見た目確認ルールを [plan.md](plan.md)・[AGENTS.md](../AGENTS.md) へ反映した。
- M1（編集機能の仕上げ）を実施。`LibraryCatalogPanel` の WebKit 再起動後の一覧最大高さ不具合（B1）を修正し、`sharedFeatureEntries.test.mjs` で R29 の PC・Web 共通 feature モジュール import 検査を追加した。
- 旧 P4.1／P4.3 の判断待ちを利用者確認で確定し（D2〜D7・B2・D1・G-D1 は現状維持／§5 へ整理、外部リンクのみ実機確認①で確認）、backend 旧 v1 由来テスト 2 件の整理後に M1 マイルストーン末検証（全型・lint・Python/TS unit・A区分通常 Web テスト）を通過した。
- M0 完了（片付けと進め方の切り替え）。B14-4 と v2 切替前に入った B14-5a の完了・コミット後、旧 v1 文書 12 件を `docs/archive/shared-app-v1/` へ移動し、試用版配布ツール（`tools/trial/`）の作業を停止。
- backend 全テストを 1 回実行し、上記の旧 v1 由来 2 件を除き通過したため Sidecar のディレクトリ整理を完了扱いとした。
- 計画を v2（[plan.md](plan.md)）へ作り直した。67要件をA44／B17／C6に仕分け、移行は一時スクリプト、試用版配布ツールは廃止、作業ルールを [AGENTS.md](../AGENTS.md) にまとめた。
