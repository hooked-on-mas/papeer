# Papeer 構成の整理と CLI — 設計書

作成 2026-12-15。作業の正本は [plan.md](plan.md)（この設計の各段は plan.md にチェックボックスで載せる）。進め方は [AGENTS.md](../AGENTS.md)。この文書は「構成の整理（2026-12-05 決定）」と「CLI（2026-12-15 決定）」の設計で、実装担当（サブエージェント）がこの文書とコードだけで各段を進められることを目標にする。

**実データの保護（全段共通）:** Stage 5 までは `%LOCALAPPDATA%\Papeer*`・`.Papeer-shared-app`・`PapeerSync`・`local.paperdesk` を開かない・写さない・変えない。インストール版も更新しない。作業と確認は開発モード（§3.1）か、利用者の承認を得て作った複製で行う。

用語: **sidecar**＝PC版の裏で動く Python の処理役（CLI がウィンドウなしで起動することもある）。**版**＝資料ごとの最新の編集の位置（head）。版が2つ以上ある状態が「競合」。**スコープ**＝DB の中の1つのライブラリの区画。

## 1. 目的と範囲

目的: 計画なしに増えた構成を整理し、AI エージェント（Claude Code など）がウィンドウを開かずに CLI だけで、論文の取込・翻訳・要約・整理・ノート編集・Google Drive への送信をできるようにする。

やること:
- 使っていない旧コード・旧経路の削除、リポジトリの残骸の片付け、Python のソース構成の整理（移動と改名）
- PC の保存形式: PDF・画像を DB の外の普通のファイルへ（中身の SHA-256 が名前）。メタデータと編集は DB に残す
- PC の保存場所: アプリとデータを別フォルダーに、名前を分かりやすく、AI 設定を旧フォルダーから出す
- 開発モードの本当の分離（データ・認証・ロック・ログ・開発版ウィンドウの WebView2）
- CLI の作り直し（ウィンドウなしで動く、機械が読める出力、ローカル／Drive 両方のライブラリ）
- Drive ライブラリの作り直しと PC・iPad の接続し直し、旧データの片付け（利用者が承認したものだけ）

やらないこと:
- Web（iPad）側の保存形式（IndexedDB）と Drive 上の形式の変更
- インストール先・Tauri の identifier（`local.paperdesk`）の変更（§3.1）
- PC ウィンドウの同期の仕組みの作り直し（ウィンドウは今の 5 秒ごとの送信のまま。ただし Python の1回の同期処理は、大きなライブラリで終わるように直す。§4.10）
- 旧 PC→Drive 送信が止まっていた原因の深い調査（ライブラリを作り直すため。新しい送信はリハーサルで全件送って確かめ、複製したログで最後の送信エラーだけ見る）
- 同時編集の端ケース、複数アカウント、チャット（M6）
- 旧ライブラリの用語集（共通辞書・分野辞書）とチャット履歴の再接続（新エンジンは今も読まない。旧 `library.sqlite3` と `papers\*\glossary.json` を cutover バックアップに残し、別の作業で扱う）

## 2. 現状の問題（要点）

1. PDF・画像が 3.1 GB の SQLite（`.Papeer-shared-app\content.sqlite3`）の中。2 スコープで 1.09 GB 重複し、AI 用にさらに `ai-cache\<sha>\original.pdf` へもう1部。
2. インストール先 `%LOCALAPPDATA%\Papeer` が旧データ（library.sqlite3、papers\ 2.4 GB）を兼ね、新データはその名前から作る兄弟 `.Papeer-shared-app`。AI 設定は旧フォルダーの `settings.json`。
3. 開発モードが分離されていない。`paths.device_directory()` が `PAPEER_DATA_DIR` を無視し、開発版と本番が Google 認証・起動ロックを共有。開発版ウィンドウ（`tauri dev`）も本番の WebView2 領域を使う。
4. 編集の組み立て（取込・改名・削除・Markdown・訳文登録・要約保存）は TS だけ。Drive 送信もウィンドウのタイマーだけが起こす。既存 CLI は旧ライブラリにしか書けない。
5. 旧コードが大量に残り、新経路のモジュールが旧モジュールを import している（§6 Stage 1 の「切る辺」）。旧ルートも sidecar に載ったまま。
6. PC の Drive ライブラリ「ライブラリ」の 224 件が未送信（11/29 の移行分）。iPad は PC の移行データを受け取れていない可能性が高い。
7. PDF 全体が base64 でウィンドウと sidecar の間を往復する（取込・確認・AI への送付）。
8. リポジトリに残骸（worktree 14、output・tmp に実データの複製、古い文書）、PC に約 20 GB の古いバックアップ。

## 3. 完成後の姿

### 3.1 PC のフォルダー（Windows）

| 場所 | 中身 | バックアップ |
|---|---|---|
| `%LOCALAPPDATA%\Papeer\` | インストールしたアプリだけ（papeer.exe、uninstall.exe、`sidecar\` に papeer-sidecar.exe・papeer-cli.exe） | 不要 |
| `%LOCALAPPDATA%\PapeerData\library\` | `library.sqlite3`（メタデータと編集）、`resources\<先頭2文字>\<sha256>`（PDF・画像・添付の中身）、`tmp\`（書き込み途中） | **対象** |
| `…\PapeerData\device\` | Google 認証 `google-drive-credentials.dpapi`、`settings.json`（AI 接続設定と端末の設定を1つに）、`prompts\`、`instances\`（起動中 sidecar の案内とロック） | しない（この PC 専用） |
| `…\PapeerData\ai-work\<原文sha256>\` | 翻訳・要約の作業ファイル（抽出結果、途中経過、translated.pdf、article.md、図）。原文は `resources` のハードリンク | 任意（消すと、途中まで訳した PDF の残りを訳すときに既訳ページを引き継げず、訳し直しになる） |
| `…\PapeerData\cache\` | フォント変換、OCR データ、本文検索の抽出 | しない（作り直せる） |
| `…\PapeerData\logs\` | sidecar.log | しない |
| `%LOCALAPPDATA%\PapeerDev\` | 開発モード。中の構成は PapeerData と同じ＋`webview\`（開発版ウィンドウの WebView2） | しない |
| `%LOCALAPPDATA%\local.paperdesk\`、`%APPDATA%\local.paperdesk\` | インストール版ウィンドウの WebView2（PC の下書き・表示設定）とウィンドウ位置。Tauri が決める | しない |
| `%LOCALAPPDATA%\PapeerDeveloper\` | ビルド用の Google OAuth クライアント JSON（開発者用、変更なし） | — |

- 切り替えは環境変数 **`PAPEER_HOME`** の1つだけ（データ・device・ai-work・cache・logs・ロック・認証がすべて従う）。既定はインストール版（PyInstaller でビルドした sidecar・CLI）が `%LOCALAPPDATA%\PapeerData`、**ソースから動かしたもの（`just dev-sidecar`・`just cli`・テスト）は `%LOCALAPPDATA%\PapeerDev`**。実データを扱う一時スクリプトは必ず場所を引数で明示する。
- 廃止: `PAPEER_DATA_DIR`、`storage-location.json`（保存先の変更）、`.Papeer-shared-app` の名前からの導出、`PapeerSync`、CLI の `--data-dir`（`--home` に）。
- **インストール先を移さない理由:** Tauri の NSIS テンプレートは currentUser のとき `$LOCALAPPDATA\${PRODUCTNAME}` を既定にし、前回のインストール先をレジストリから戻す。移すには独自テンプレートの保守が要る。データを外へ出せば「アプリとデータを分ける」は満たせる。切り替え後、`%LOCALAPPDATA%\Papeer` の旧データは承認を得て消し、アプリだけが残る。
- アンインストーラーの「アプリのデータを削除」は `local.paperdesk` を消す（PC の下書き・表示設定が消える）。PapeerData は消さない。
- macOS・Linux は同じ構成を各 OS のデータフォルダーの下に置く（今は使わない。既存のパス処理とテストは残し、新しいテストは足さない）。

### 3.2 保存形式（DB とファイルの分担）

| 何 | どこ |
|---|---|
| 編集（batch・publication）、各資料の現在の形（projection）、資料のメタデータ（`edit_resources`: id・sha256・種類・大きさ・PDF ページ寸法）、ライブラリの設定・Drive との結び付き・送信状況 | `library\library.sqlite3` |
| PDF・画像・HTML 添付の中身 | `library\resources\ab\<sha256>`（拡張子なし） |
| Drive 参加の準備中に受け取った資料 | 同じ `resources\`。表 `canonical_provider_resource_bytes` は sha256 だけを持つ表に変える |

- 同じ中身は全ライブラリで1ファイル（重複が消える）。`edit_resource_bytes` 表は廃止（ファイルと `edit_resources` で足りる）。合わせて直すもの: `edit_repository.initialize_edit_schema`（BLOB 表を作らない）、`sidecar/canonical_host.py` の `_COLUMNS`・`_PRIMARY`・`provision()`（新しい DB に `user_version=2` を付ける。付けないと新しいライブラリが開けない）、`papeer/core/bootstrap/canonical_initialization_sqlite.py` の表一覧、`papeer/core/edits/provider/activation.py`、`sidecar/provider/offline/snapshot.py`（準備中の資料を BLOB から読んで `_verify_dataset_resources` を呼ぶ）。
- **書く順番:** ①`library\tmp\` に書いて大きさと SHA-256 を確かめる →②`os.replace` で置く（既にあれば置かない）→③DB の行を入れる。途中で落ちても「行のないファイル」が残るだけ。
- **読むとき:** 大きさと SHA-256 を確かめる（今の `read_resource` と同じ）。合わなければ `stored-data-invalid`。
- ファイルは普段消さない（編集は追記だけ）。`maint gc` が「どの行からも参照されず、1日以上前のファイル」だけを消す（手動）。`maint verify` が全行のファイル有無・SHA-256・`PRAGMA integrity_check` を確かめる。
- DB の `PRAGMA user_version = 2` を新形式の印にする。2 でない DB は開かず「移行ツールを実行してください」と出す。本番の既定の場所（`PapeerData`）が空で旧データがある起動も同じく止める（開発用の `PAPEER_HOME` では止めない）。
- AI: `ai-work\<sha>\original.pdf` は `resources` のファイルへのハードリンク（作れなければコピー）。エンジン（`PaperFiles(folder).original_pdf` を使う箇所が多い）は変えない。CLI の翻訳・要約は sidecar がライブラリから直接用意する（`prepare-source`）。PC ウィンドウは今の `PUT /api/ai/sources/{sha}` を使い続けるので残す。
- ウィンドウとの間の base64（`/api/edits/store-resource` など）は今回は変えない（§7）。

### 3.3 ソースコードの構成

Python（Stage 2 の後。クラス名・関数名は変えない）:

| 新しい場所 | 中身 | 元 |
|---|---|---|
| `papeer/infra/` | paths, fileio, file_lock, errors, shared_json, code_version, instance, device_authority | `papeer/core/` |
| `papeer/store/` | repository（←edit_repository）, model（←edit_model）, contracts（生成物）, schema_validator, content_hash, geometry, db（←edit_storage）, resource_files（Stage 4）, `edits/`, `bootstrap/`, `provider/`（activation, prepare_plan） | `papeer/core/edit_*`, `edits/`, `bootstrap/` |
| `papeer/drive/` | auth（←cloud_drive_auth）, config（←cloud_drive_config）, client（`cloud_drive.Drive` を抜き出し）, edit_drive, data_plane, transport, verifier, principal, request_group | `papeer/core/cloud_drive*`, `edit_drive`, `providers/drive/` |
| `papeer/ai/` | service, translation_run, translation_status, terminology, `glossary/`, prompts（＋文面）, settings（←config）, `summary/`, ai_work（←ai_cache）, `backends/`（←`papeer/providers/`: base, claude_code, codex, openai_compat, registry, common） | `papeer/core/`, `papeer/providers/` |
| `papeer/pdf/`, `papeer/layout/`, `papeer/translation/` | 翻訳エンジンの下回り。`papeer/pdf/` に pdf_outline と書誌抽出（Stage 1c）が加わる | |
| `papeer/assets/` | フォント・ライセンス文 | `papeer/core/assets/` |
| `papeer/commands/`（Stage 3） | library_ops, publications, markdown, ai_results, reading, search, copy, title | 新規（`tools/migrate_legacy_data.py` の部品を移す） |
| `papeer/cli/` | 薄い HTTP クライアント（標準ライブラリだけ。今の制約のまま） | 作り直し |
| `sidecar/` | app, deps, errors, edit_schema, `host/`（canonical_host, commands_host）, `provider/`（＋headless）, `lifecycle/`, `routes/`（edits, bootstrap, provider_owner, ai, settings, system, commands） | |

- 消すもの（Stage 1）: 旧ライブラリ（`storage.py`・`library_*.py` など）と周辺、旧 Drive 同期、旧移行、旧ルート。一覧は §6 Stage 1。
- TS: 構成は今のまま（features／adapters／runtime）。消すのは `src/migrations/` 全部、`web/drive.ts` の旧メソッドと旧 Drive 読み取り、bootstrap の旧保留。`adapters/desktop/ai` の翻訳・要約の登録はウィンドウ用に TS のまま残す（CLI 用の Python 版と共通 fixture で揃える。§4.6）。`src/api/schema.d.ts` は旧ルート削除後に作り直して小さくなる。
- tools に残すもの: generate_edit_contracts, build_edit_fixtures, export_openapi, build・license・audit・notices 系, place/sign/smoke_sidecar, bump_version, clean, stop_stale_dev.ps1, e2e_pdfs, e2e_stub_ai, review_*（エンジンの品質確認）。`migrate_legacy_data.py` は Stage 3a で部品を移してから消す。追加は `migrate_storage_2026.py`（一時、Stage 4b）。
- docs: plan.md・worklog.md・shared-app-design.md・shared-app-acceptance.json・法務系（publication-risk-review, distribution-source, rust-dependency-review, dependency-license-inventory.json）・web-pwa.md・translation.md を残し、cli.md は作り直す。古いもの（runtime-architecture, google-drive-web, google-drive-sync, web-platform-plan, web-research, notebooks, organize, html-documents, storage-location, annotations, reading-flow, migration-runbook, history-remediation）は `docs/archive/` へ。

### 3.4 Drive 側

- 1ライブラリ＝1フォルダー（記述子、manifest・checkpoint、`edit-*.json`、`resource-<sha256>`）。形式は変えない。
- 切り替え後は新しく作るライブラリ1つだけを使う。旧「ライブラリ」「テスト用」と旧形式（「Papeer Library」フォルダー、papeer-library.json、blob-*、ink-v1 など）は、2週間ほど普段使いしてから利用者が Drive の画面で消す（承認後）。旧形式を読み書きするコードは Stage 1 で消す。
- 開発モードでは名前が「開発」で始まる Drive ライブラリしか作成・参加・同期できない（開発版が本番のライブラリに触れないため。同じ OAuth クライアントなので一覧には見える）。

## 4. CLI 設計

### 4.1 しくみ

```
papeer-cli（標準ライブラリだけの薄いクライアント。組み立てはしない）
   │ HTTP 127.0.0.1＋トークン（device\instances\ の案内ファイルで接続先を探す。既存の仕組み）
   ▼
sidecar ── /api/commands/* ── papeer/commands（読み出し・組み立て） ── repository ── library.sqlite3・resources\
   ├─ AI ジョブ（既存の /api/jobs） ── ai-work\
   └─ Drive 送受信（sync_once／ProviderReplicationOwner）
```

| 状況 | 接続先 | 読む | 書く（ローカル） | 書く（Drive） | 送信 |
|---|---|---|---|---|---|
| ウィンドウが開いている | ウィンドウの sidecar | 読み取り専用の許可（Drive 接続なしで全ライブラリ） | sidecar 内部の許可 | ウィンドウが今開いている同じライブラリの接続を借りる。書く前に受信だけを1回。ほかの Drive ライブラリは何も書かず終了コード 8 | ウィンドウの 5 秒ごとの送信。`--sync`・`sync` はその場で1回送らせて完了を待つ |
| ウィンドウが閉じている | CLI が起動したヘッドレス sidecar（既存） | 同上 | 同上 | 保存済みの Google 認証で sidecar 自身が接続し、書く前に受信だけを1回（**ネットワークが要る**） | 書いた後に裏で送信ジョブを1回。`--sync`・`sync` は完了を待つ。ジョブ中は自動終了しない（最大10分） |

- ウィンドウを起動すると、ヘッドレス sidecar は既存の仕組みで引き継いで終わり、CLI は新しい sidecar へつなぎ直す（翻訳は ai-work から続き）。
- Drive ライブラリへの書き込みは、生きた Drive の許可（`verify_fresh`）がないとできない。PC の DB は Drive より遅れていることがある（iPad の変更は送信 `sync_once` の中で受信されるが、それは書いた後）ので、Drive に書くコマンド（add・rename・mv・delete・restore・folder 系・note create/edit/append・翻訳/要約の登録・copy-library）は組み立ての前に受信だけの1回（`--pull-only` と同じ送らない `sync_once`）を行う。受信に失敗した・認証がない・切れた・オフライン・ウィンドウが別のライブラリを開いている場合は、何も書かず終了コード 8。`hint` は「アプリでそのライブラリを開くか、アプリを閉じてネットワークにつないで再実行」「アプリで一度 Google に接続してください」など。

### 4.2 排他と同時編集

- 1つの `PAPEER_HOME` につき sidecar は1つ（既存の instances ロック。キーは `library\` フォルダー）。DB に書くのはその sidecar だけ。sidecar を通さず書く道具（移行ツール）は、書き込む**新しい場所**のロックを取れたときだけ動く（旧の場所のロックは取らない。§5.1-1）。
- CLI の書き込みは「最新の版を読む→組み立てる→保存」を1つの DB トランザクションで行う（`SqliteEditRepository` に `commit_built(target_id, build)`／`publish_built(build)` を足す）。Drive ライブラリでは直前に受信を済ませる（§4.1）ので、CLI 自身が競合を作るのは、受信から保存までの短い間にほかの端末が同じ一覧・資料を変えたときだけ。
- ウィンドウと CLI がほぼ同時に同じライブラリ一覧を変えると、まれに一覧の版が2つになる（ウィンドウは読んでから保存までに間がある）。既存の「表示する版を選ぶ」で直す。CLI の `status` は競合を報告し、エージェントは利用者に知らせる。
- ローカルライブラリをウィンドウで開いている間の CLI の変更は、開き直すまで一覧に出ない（Drive ライブラリは同期のたびに出る）。既知の制限とする。

### 4.3 コマンド一覧

共通オプション: `--json`、`--library ID|題名`、`--home DIR`、`--no-spawn`、`--idle 秒`、`--url`/`--token`、`--quiet`、`--no-resume`（既存）。

| コマンド | 主な引数 | data の中身（`--json`） |
|---|---|---|
| `status` | | sidecar（launcher, version, home）、libraries（id, title, storage, items, pendingUploads, conflicts）、jobs |
| `library list` | | `[{id, title, storage: local\|google-drive, default}]` |
| `ls [FOLDER]` | `--kind pdf\|markdown\|notebook\|attachment`、`--all`（下位フォルダーも）、`--owner ID` | `[{id, kind, title, folder:{id,path}, ownerId, tags, read, pageCount, translatedPages, summaryId}]` |
| `folders` | | `[{id, path, parentId, items}]` |
| `show ID` | | 項目＋書誌（metadata の author/year/venue/doi/arxiv_id）＋子（付属ノート・要約・添付・リンク）＋注釈の種類別件数＋訳文のあるページ |
| `text ID` | `--pages 1-3`、`--side original\|translation` | `{pages:[{page, text}]}`（訳のないページは `null`） |
| `annotations ID` | `--pages`、`--kind` | `[{id, kind, side, page, text, quote, color}]`（ペン・図形は種類とページだけ） |
| `note show ID` | `--export-images DIR` | `{id, title, version, content, images}` |
| `summary ID` | | PDF の要約ノートの `note show` と同じ（なければ終了コード 4） |
| `search QUERY` | `--fulltext`、`--kind`、`--limit` | `[{id, kind, title, where: title\|tag\|folder\|markdown\|annotation\|pdf, page, snippet}]` |
| `add PATH…` | `--folder F`（なければ作る）、`--title T`（1件のとき）、`-r`、`--sync` | `[{path, id, title, status: added\|exists}]` |
| `translate ID` | `--pages`、`--model`、`--effort`、`--no-wait`、`--replace`、`--sync` | `{id, translatedPages, registered}` |
| `summarize ID` | `--pages`\|`--full`、`--model`、`--effort`、`--no-wait`、`--replace`、`--sync` | `{id, noteId, status: created\|exists}` |
| `note create` | `--title`、`--owner ID`、`--folder F`、`--file F`\|`--stdin`、`--sync` | `{id, version}` |
| `note edit ID` | `--expect-version V`（必須）、`--file`\|`--stdin`、`--sync` | `{id, version}` |
| `note append ID` | `--file`\|`--stdin`、`--sync` | `{id, version}`（末尾に足す。1トランザクション） |
| `rename ID 題名` | | `{id, title}`（資料・フォルダー共通） |
| `mv ID… --to FOLDER` | | `{moved:[id]}` |
| `folder create PATH`／`folder move ID --to PARENT`／`folder delete ID` | `--dry-run` | |
| `delete ID…` | `--dry-run`、`--force`（20件超） | `{deletionId, items:[{id,title,kind}]}` |
| `restore DELETION_ID` | | `{restored:[id]}` |
| `sync` | `--timeout 秒`（既定 600）、`--pull-only` | `{libraries:[{id, pulled, uploaded, pending}]}` |
| `job list`／`job show ID`／`job wait ID`／`job cancel ID` | | 既存の形 |
| `server stop`、`setup-path` | | 既存 |
| `guide` | | エージェント向けの使い方（docs/cli.md と同じ文。`papeer/cli/guide.py` に文字列で持つ） |
| `maint verify`／`maint gc`／`maint copy-library`／`maint forget-library` | §5 | 保守用（Stage 4） |

- `translate`・`summarize` は待つのが既定（進捗は標準エラー）。AI ジョブを始める前に**ライブラリ**を見る（今の AI ジョブはキャッシュを見ずに要約を作り直すため）: `summarize` は PDF に要約ノート（`papeer.summary`）があれば `status: exists` で終わり、無くても ai-work に完成した article.md があればそれを登録するだけ。`translate` は指定ページすべてに訳文があり `--replace` がなければ何もしない（ai-work の無い、別の端末や手動取込の訳文も同じ扱い）。`--no-wait` はジョブ ID を返し、`job wait` の後にもう一度同じコマンドを実行すると、生成済みの結果を登録だけ行う（やり直しても安全）。今の訳文ページに注釈があるとき、または訳文を失う原文ページがあるときは、登録せず終了コード 5（`details` に件数）。置き換えは `--replace` を付けたときだけ（ウィンドウの「反映」ボタンを出す条件と同じ）。
- guide に書くこと: 利用者がウィンドウで開いている PDF は翻訳・要約しない、開いているノートは編集しない（ウィンドウの保存と分岐するため）。
- ファイルは CLI がパスを渡し sidecar が直接読む（同じ PC・同じ利用者。アップロードしない）。`--export-images` は CLI がバイト列を受け取って書く。

### 4.4 AI エージェント向けの約束

- `--json`（または `PAPEER_CLI_JSON=1`）のとき標準出力は JSON 1つだけ。成功 `{"ok":true,"data":…,"sync":{"state":"none|pending|uploaded","pending":0},"warnings":[]}`、失敗 `{"ok":false,"error":{"code":"…","message":"…","hint":"…","details":{…}}}`。進捗・注意は標準エラーに1行ずつ（色なし）。
- キーとエラーコードは英語で固定、メッセージは日本語。`--json` なしの出力も表と素の文字だけ（エージェントが読める）。
- ID: 資料・フォルダー・ライブラリ・注釈・削除記録はすべて UUID。出力は常に完全な ID。入力は完全な ID か、**読み出し系だけ** 8 文字以上の一意な先頭部分。ライブラリは ID か題名。
- `--library` 省略時: ライブラリが1つならそれ、複数なら `device\settings.json` の `cli.defaultLibrary`、なければ終了コード 2 と一覧。
- 冪等: `add` は同じ中身（sha256）がライブラリにあれば追加せず既存 ID（`status: exists`）。`translate`・`summarize` はライブラリに訳文・要約ノートがあれば AI を呼ばず何もしない。`translate` は注釈・訳文を失う置き換えをしない（`--replace` なしなら終了コード 5）。`note edit` は版の一致が条件。
- 実データはインストール版の `papeer-cli`（`setup-path` で PATH に）。`just cli` は開発用データ。

| 終了コード | 意味 | 主なエラーコード |
|---|---|---|
| 0 | 成功 | |
| 1 | その他の失敗 | `internal` |
| 2 | 使い方の誤り・ID があいまい・ライブラリ未指定 | `usage`, `ambiguous-id`, `library-required` |
| 3 | sidecar に接続できない（`--no-spawn` など） | `no-sidecar` |
| 4 | 見つからない | `not-found` |
| 5 | 競合（版が違う・競合が未解決・題名の不一致・訳文の置き換えで注釈や訳文が失われる） | `conflict`, `conflict-unresolved`, `translation-would-lose` |
| 6 | 保存はしたが送信が終わらない（時間切れ・送信の失敗） | `sync-incomplete` |
| 7 | AI の未設定・失敗 | `ai-not-configured`, `ai-failed` |
| 8 | Drive ライブラリに書けない（何も保存していない） | `drive-unavailable`, `drive-login-required` |
| 130 | 中断（Ctrl+C） | |

sidecar は失敗を今の形 `{"detail","code"}` で返し、CLI が `code` を上の表へ写す。終了コード 6 のときだけ `ok` は true（PC には保存済みで、次の送信で送られる）。

### 4.5 読み出しで返す内容

- 原文: PDF から pymupdf の `get_text("text", sort=True)`。ページ番号は原文の番号。
- 訳文: 資料の `translation` の対応（bindings）から訳文 PDF の該当ページを読む（手動で取り込んだ訳文も同じ）。
- 要約: PDF が所有し `metadata["papeer.summary"]` を持つ Markdown。ノート: Markdown の本文（画像は今の URI のまま、`--export-images` で書き出し）。手書きノートはページ数と注釈件数だけ。
- 注釈: 付箋（text・quote）、ハイライト（quote＝選んだ本文、text＝メモ、color）、文字（text）、ペン・図形（種類とページ）。
- 検索: 題名・タグ・フォルダー名・Markdown 本文・付箋とハイライトの文。`--fulltext` で PDF 本文も（抽出は `cache\text\<sha>.json` に保存）。読み出しはすべて Python の `EditGraph` の現在の版から作る。

### 4.6 翻訳・要約の登録（CLI 用に Python でも）

PC ウィンドウは今の TS の登録（`aiDocument.ts`・`summaryMarkdown.ts`・`translationMapping.ts`・`aiApi.ts`）をそのまま使う。ウィンドウの編集は自分が読んだ版を親にして保存するので、開いている資料を Python が裏で書き換えると版が分かれるため。Python の登録は CLI だけが使い、TS と同じ結果になることを共通 fixture（§4.9）で確かめる。

`papeer/commands/ai_results.py`（Stage 3a）:
- `prepare_source(repo, document_id)`: 原文＝最初の PDF 背景の resource（`aiDocument.ts` の `sourceResourceId` と同じ）。ai-work に置く（Stage 4 以降はハードリンク）。sha を返す。
- `register_translation(repo, document_id)`: `CachedPaper.status()` の translated.pdf と翻訳済みページを読む。登録済み（`translation.pages[0].background.sourceRevision` が translated.pdf の sha と同じ）なら何もしない。今の訳文ページに注釈がある、または今は訳文のある原文ページが新しい対応で訳文を失う（`lostTranslationPages` と同じ判定）なら、`replace=True` でない限り何も書かず `translation-would-lose`（件数つき）。新しい訳文ページの注釈は空になるため。translated.pdf を `store_resource` し、訳文の各ページ（新しい UUID）と、翻訳済みページ i ↔ 原文の `pdfPage` i のページの対応を作り、`{type:'translation', expectedRevision, translation:{pages, bindings}}` の document batch を最新の版の上に保存する（`TranslationPdfImportSession.submit` と同じ形）。
- `save_summary(repo, document_id)`: PDF が既に要約ノートを持つなら何もしない（CLI はジョブの前にも同じ判定をする。§4.3）。図を `image/png` で保存し、画像 URI と引用リンクを書き換え（`summaryMarkdown.ts` と同じ規則。`migrate_legacy_data.py` の `_rewrite_markdown_media`・`_rewrite_summary_citations` を移す）、`{kind:'markdown', title:'要約', ownerId, metadata:{'papeer.summary':'v1','papeer.summaryArticle':sha}}` を publication で作る。
- ルート: `POST /api/commands/ai/prepare-source`・`register-translation`・`save-summary`。翻訳・要約のジョブは今の `/api/ai/sources/{sha}/translate|summary`。CLI が呼ぶ（許可は §4.9）。TS のコードは消さない。

### 4.7 Markdown 編集の競合

- `note show` が返す `version` を `note edit --expect-version` に渡す。1トランザクションで「版が1つで V と同じ」なら parents `[V]` の markdown batch を保存。違えば何も書かず終了コード 5（`details.currentVersions`）。エージェントは読み直してやり直す。
- 版が既に2つ以上（競合中）なら `conflict-unresolved`。アプリの競合表示（F35、両方残る）で直してから。
- 画像: 本文中のローカル画像（`![](fig.png)`、`--file` の場所からの相対）を resource にして URI に書き換える。既存の画像 URI はそのまま。`imageResources` は本文に残る URI から作る（`MarkdownEditSession.ts` と同じ規則）。
- ウィンドウで同じノートを編集中だと、ウィンドウの自動保存が分岐を作ることがある（既存の競合表示で両方残る）。guide の注意は §4.3 の末尾。

### 4.8 削除の安全策

- 削除は削除記録（`put-deletion`）で行い、`restore` で戻せる。DB の行もファイルも消えない。
- `delete`・`folder delete` は完全な ID だけを受け付ける。対象（所有する付属ノート・要約・添付を含む）は TS の `resolveLibraryDeleteTargets`・`removeLibraryFolder` と同じ規則で決め、全件と `deletionId` を出力する。`--dry-run` で対象だけ表示。20件を超えるときは `--force` が要る。
- `maint forget-library`（スコープごと DB から外す）は利用者の承認がある作業でだけ使い、`--confirm-title` に題名の一致を求める。

### 4.9 sidecar 側（`sidecar/host/commands_host.py`、`/api/commands/*`）

CLI の1コマンド＝1ルート（POST、JSON）。組み立ては `papeer/commands` で行い、許可は次の4種類を sidecar の中で用意する（トークンは sidecar 自身のもの。ウィンドウの許可を偽れない作りは変えない）。

| 許可 | 用途 | 作り方 |
|---|---|---|
| 読み取り専用 | 全ライブラリの読み出し（オフライン・未ログインでも） | `NativeAuthority.admit_read_only` を新設。今の `_proof` は `allow_provider` でローカルか Drive の片方しか通さないので、「どちらでもよい」指定を足す。この許可には読み取り専用の印を付け、`transaction` は印があれば同じ指定で証明し直し、書き込み操作を拒む。`library list` は `discover()` が Drive ライブラリを飛ばすので、`canonical_profiles` を直接読む |
| ローカル書き込み | ローカルライブラリ | sidecar の lease（`authority.issue`）＋`admit` |
| Drive 書き込み（ウィンドウあり） | ウィンドウが開いている Drive ライブラリ | `NativeProviderHub.live_admission(scope)` を新設し、そのスコープの開いている replication の lease・admission を借りて `bind_repository` |
| Drive 書き込み（ヘッドレス） | launcher が `cli` のときだけ | `sidecar/provider/headless.py`: `reconnect_saved` →そのスコープの active な binding の requestId で `open_installed` →`inspect_handle` →admission →`open_replication`。1 sidecar に1つ |

- ウィンドウがいるときヘッドレスの接続を作らない理由: `GoogleDriveProviderHost.reconnect_saved` は既存の転送を無効にするので、ウィンドウの接続が切れる。
- 送信: 借りた replication か自前の replication の `flush`。`sync` は「受信→送信」を未送信 0 か進まなくなるまで繰り返す。`sync_once` に「送らない」引数を足す（記録も受領通知も Drive へ書かない）。これを `--pull-only`（切り替え用）と、Drive に書くコマンドの組み立て前の受信（§4.1。借りた replication でも自前でも同じ）に使う。ヘッドレスの裏送信と `maint copy-library` はジョブ（既存のジョブの仕組み）として走らせ、自動終了の判定に数える。
- Python の組み立てと、規則の手本にする TS:

| Python（papeer/commands） | TS の手本 |
|---|---|
| library_ops: 改名、フォルダー作成・改名・移動・削除、資料の移動、削除・復元、末尾の位置 | `features/library/canonicalLibraryOperations.ts` |
| publications: PDF 取込、Markdown 作成 | `features/library/LibrarySession.ts`（importPdf・retryAttachment・create） |
| markdown: 編集 batch、画像 URI、引用リンク | `MarkdownEditSession.ts`、`runtime/markdown/markdownImages.ts`・`markdownCitations.ts` |
| ai_results: 訳文の変更、要約の書き換え | `TranslationPdfImportSession.ts`、`adapters/desktop/ai/summaryMarkdown.ts` |
| title: PDF の題名推定（メタデータか1ページ目の最大文字、失敗はファイル名） | `pdfTitleReader`（規則が同じならよい） |

Python が作る batch は保存時に既存の契約検査と `EditGraph` を通るので、全操作の言語間照合はしない。共通 fixture（`tests/fixtures/library-commands.json`）は、TS と Python の両方に残る規則（削除対象の決め方、訳文・要約の登録と置き換えの判定）だけ。TS のテストで作り、TS（`frontend/tests/libraryCommandFixtures.test.ts`）と Python（`tests/commands/test_fixtures.py`）の両方が照合する。

### 4.10 大きな Drive ライブラリの同期（Stage 3c）

今の問題: 1回の同期（`replication.py` の `flush` → `sync_once`）全体に 120 秒の上限が1つだけある（`verifier.py` の `new_request_group` → `ProviderRequestGroup(timeout=120)`）。受信は毎回フォルダー内の全ファイルを読み直し（1件につき header・本体・header の3リクエスト）、「受信済み」の記憶はメモリだけ（最大 1000 件、例外で全部消える）。数百〜1000 件超のライブラリでは、sidecar を起動し直すたび（ヘッドレスは毎回）受信が時間内に終わらず、CLI の Drive 書き込みは終了コード 8、ウィンドウの同期も止まる。資料の送信は送った後に全体を読み戻して確かめるので、大きな PDF は上限内に終わらず毎回やり直しになる（224 件が送れなかった原因の可能性がある）。

直すこと:
1. 受信済みの状態を `library.sqlite3` に持つ（ライブラリごと。Drive のファイル ID・一覧で得た header（`version` を含む）・本体の正規化 JSON かその SHA-256）。新しい処理でもフォルダーの一覧を1回取り、新しいか header が変わったファイルだけを読む。
2. 途中で切れても進んだ分を残す: 読んだファイルはその場で保存し、次の回は続きから。資料のダウンロードも1件ずつ保存（今も `store_resource` は1件ずつ）。送信は今も1記録ずつ `acknowledge` し、Drive 上の ID は `TransferIds` が DB に持つので、続きから送れる。
3. 時間の上限を「1回の同期全体」から「1リクエストごと／一定時間進まない」に変える。中断（suspend・終了・引き継ぎ）でソケットを切る今の仕組みは残す。
4. `sync` は、未送信が減るか新しいファイルを読めた間は繰り返す（§4.9）。

実装で守ること（今の安全策を弱めない）:
- ファイルは不変: 一覧の header が保存したものと違うファイルは読み直し、本体の SHA-256 が前と違えば今と同じく `immutable-drive-file-changed`（今の `_seen` の役目を保存した状態で続ける）。読む前後の header 一致の確認も残す。
- 保存した状態は許可ではない: 毎回の `_guard` の前後確認（`verify_fresh`・`assert_admitted`・記述子とフォルダー ID の一致）と、`acknowledge_pull` の「repository が受け入れたものだけを受信済みにする」規則（今の `_applied`）は変えない。状態はスコープとフォルダー ID ごとに持ち、違えば捨てる。
- `download_resource` は `_references`（資料 ID → メタデータと blob ID）を使う。受信を飛ばした資料記述子でも、まだ PC に無い資料を落とせるよう、資料記述子の blob ID も保存した状態から戻す。
- 受信の総量上限 `MAX_PULL_BYTES`（128 MiB）は今、読み直さなかった分も数える（`data_plane.py` の `pull`）。新しく読んだ分だけを数え、超えたらその回はそこまで（次の回で続き）にする。
- `read_published_dataset`（参加・有効化の時の全読み）は今どおり全部読む（作成直後のライブラリは中身が空なので軽い）。PC がほかで作られた大きなライブラリに初めて参加する場合も、1・2 により何回かに分けて全部受け取れること。
- 送信の確かめ（`_put` が送った後に全体を読み戻して比べる）は残す。同じ ID の再送は 409 から確かめに進むので、再アップロードはしない。
- Web（iPad）側の同期は変えない。

## 5. データ移行と切り替え

### 5.1 移行ツール `tools/migrate_storage_2026.py`（一時スクリプト。アプリには入れない）

引数: `--from-root DIR`（旧の `Papeer`・`.Papeer-shared-app`・`PapeerSync` がある場所。既定なし）、`--to-home DIR`（空のフォルダー。インストーラーが新版を自動起動して作る `device\instances\` と `logs\` だけはあってよい）、`--with-credentials`（Google 認証も写す。本番の切り替えだけ）、`--dry-run`。`--from-root`・`--to-home` に `%` が残っていたら拒む（PowerShell は `%LOCALAPPDATA%` を展開しない）。

1. 旧の sidecar が動いていないこと（本番の切り替え＝`--from-root` が実際の `%LOCALAPPDATA%` のときだけ。旧 instances の案内 JSON を読むだけで、その pid が生きていないこと、`papeer-sidecar.exe` のプロセスが無いこと。旧ロックは取らない＝旧フォルダーにファイルを作らない。複製を使うリハーサルでは、普段のアプリを動かしたままでよい）、新しい場所に sidecar がいないこと、空き容量（旧 BLOB の合計＋1 GB）を確かめる。旧の `storage-location.json` があればそれに従って旧データを探す。
2. 旧 DB は WAL モード。`content.sqlite3-wal` が無いか 0 バイトであることを前提にする（違えば利用者にアプリを1回起動して閉じてもらう）。そのうえで読み取り専用（`mode=ro`）で開く。`immutable=1` は使わない（未反映の WAL を黙って無視するため）。約束は「**旧 DB の中身を変えない**」（`-shm` などの付属ファイルができることはある）。旧フォルダーにそれ以外は書かない。
3. `edit_resource_bytes`・`canonical_provider_resource_bytes` の中身を sha256 ごとに1回だけ `resources\` へ（§3.2 の書く順番）。
4. 新 DB: 旧の表と索引の定義（`sqlite_master`。`edit_resource_bytes` は除く。`canonical_profiles(account,request_id)` の一意索引や部分索引 `canonical_intent_library` は開くときに確かめられる）を写し、BLOB の表以外の全行を写す。準備中の表は sha256 だけに。`user_version=2`。
5. device: 旧 `Papeer\settings.json` と `PapeerSync\device-settings.json` を `device\settings.json` に統合、prompts（あれば）と tessdata をコピー。認証は `--with-credentials` のときだけ。instances・logs・font-cache（作り直せる）・旧の `<libkey>.*`（旧ライブラリ用）は写さない。
   ai: `.Papeer-shared-app\ai-cache\<sha>\` があれば `ai-work\<sha>\` へ全部コピー（既訳ページの引き継ぎはここにしか無い。`translation_run.py` の `_reuse_saved_translations`・`_keep_earlier_pages`）。`original.pdf` は `resources` へのハードリンクにする。空き容量の確認（手順 1）にこの分も足す。
6. 検証（失敗したら新しいフォルダーを消して終了）: 表ごと・スコープごとの行数一致、`edit_resources` の全行のファイルの大きさと SHA-256、各ライブラリの全資料の現在の版を新旧で読み比べ（`EditGraph` の snapshot を正規化して比較）、`integrity_check`。結果を `<to-home>\migration-report.json` に。
7. `--dry-run` はライブラリごとの一覧（題名・種類・資料数・未送信数・競合・大きさ・注釈を作った最新の日時 `latestAnnotationCreatedAt`）を出すだけ。旧データに日時はほかに無いので、これは最後の編集日時ではない（取り込み・フォルダー操作・ペン・ノートの編集だけなら null）。利用者の判断材料にする（最近の作業が「ライブラリ」側で、「移行済みライブラリ（ローカル）」側でないことは、利用者の記憶と資料数・未送信数でも確かめる）。

戻し方: 旧フォルダーは変わらないので、新しいフォルダーを消して旧版を入れ直せば元どおり（旧版 0.2.0 のインストーラーを残しておく）。Drive 上の新ライブラリは別に消す。

### 5.2 リハーサル（Stage 4c、承認後）

1. 利用者がアプリを閉じ、`Papeer\settings.json`・`.Papeer-shared-app\content.sqlite3`（`-wal` があればそれも）・`PapeerSync\device-settings.json`・`PapeerSync\logs\sidecar.log` だけを `%LOCALAPPDATA%\PapeerRehearsal\from\` へ複製（認証は写さない）。複製後すぐアプリを再開してよい。作業側は複製したログで最後の送信エラーを探し、原因になりそうな資料があれば手順 4 の前に知らせる。
2. `--dry-run` の一覧を利用者に見せる → 本実行 → 検証。
3. `PAPEER_HOME=<to-home>` で開発版を起動し、ローカルライブラリを開いて見た目を確認。Drive ライブラリは `just cli ls/show/text` で読む（読み取り専用の許可）。
4. 作り直しの練習（本番と同じ量）: copy-library は1つの `PAPEER_HOME` の中で写すので、利用者が `<to-home>` の開発版で Google に1回ログインする（開発ガードにより旧「ライブラリ」は同期されない）。「開発-複製テスト」を作り、`maint copy-library --from <ライブラリ> --to <開発-複製テスト>` で**全件**写して `sync`（約 2 GB。送れない資料・記録がここで分かる）。その後 sidecar を止めて、新しい処理で `sync --pull-only` と CLI の Drive 書き込み1回（ヘッドレス）の所要時間を測る（§4.10 が効いていること）。PC のブラウザーの Web 開発版で参加して表示を確かめ、終わったら利用者が Drive で消す（ゴミ箱も空に）。
5. 所要時間と結果を worklog に数行。複製は Stage 5 の後に消す。

### 5.3 Drive ライブラリの作り直し

- 方針: PC の「ライブラリ」（Drive スコープ。未送信 224 件を含む）を正とする。中身を新しい空の Drive ライブラリへ写し、PC と iPad をそちらへ接続し直す。
- `maint copy-library --from A --to B`: フォルダー、資料（PDF・手書きノート・Markdown・添付）、所有関係、リンク、タグ、既読、書誌、各資料の現在の内容（注釈・訳文・画像を含む）を publication で写す。削除済みは写さない。編集の履歴（Undo の記録）は写さない。所有者を先に作る。Markdown の引用 URI のライブラリ ID を B に書き換える。ファイルは同じ中身なので増えない。
- A のライブラリ一覧の版が2つ以上（PC と iPad が別々に追加した、など）なら、**全部の版の資料・フォルダーの和集合**を写す。同じ ID で中身が違えば PC 側の版を使い、どれかの版で削除されていても写す（消すのは後で利用者が）。アプリの「表示する版を選ぶ」で先に直さない（片方の追加が落ちる）。
- 資料1つの版が2つ以上なら止めて一覧を出す（旧ライブラリでは PC と iPad が同じ資料を持たないので通常起きない。起きたら利用者と相談し、よければ `--take-pc-version` で PC の未送信の版を写す。結果に対象の資料が出て、使わなかった版は旧ライブラリに残る。未送信の版が1つに決まらない資料は自動で選ばない）。
- 途中で止まったら（ウィンドウがライブラリを切り替えて借りた許可が切れた、ヘッドレスがウィンドウに引き継いでジョブが止まった、など）同じコマンドをもう一度実行すれば続きから写す。B に同じ ID が既にあり内容（snapshot）が同じなら飛ばし、違えば止めて一覧を出す（同じ ID の再保存は repository が拒むため）。
- 最後に資料ごとの内容を比べる検証を行い、結果を出す。
- iPad 側の旧ライブラリの片付け方は切り替え時に利用者が決める（§7）。

### 5.4 切り替えの手順（Stage 5。各手順の前に利用者の了解を取る）

先に知っておくこと: 旧「ライブラリ」の一覧の版が2つ（PC と iPad で別々に変えた）なら、片方で削除した資料も新ライブラリに戻る（手順 7 が和集合を写すため）。戻ったものは新ライブラリで削除し直す。

コマンドは PowerShell で打つ（`%LOCALAPPDATA%` は展開されないので `$env:LOCALAPPDATA` と書く）。移行ツールはこのリポジトリの直下で `uv run python` から動かす。インストール版の `papeer-cli` は PATH に無ければフルパスで呼ぶ（環境変数 `PAPEER_HOME` を設定した窓は使わない）。窓を開くたびに:

```powershell
$cli = "$env:LOCALAPPDATA\Papeer\sidecar\papeer-cli.exe"
```

1. [利用者] iPad をオンラインにしてアプリを開き、未送信が 0 になったのを確かめる。以後、終わるまで iPad で書かない。 このとき版が2つある資料が画面に出ていれば、ここで（旧版のうちに）使う版を選んで直しておく。
2. [利用者] PC のアプリを閉じる。新しいバックアップ `$env:LOCALAPPDATA\PapeerBackup-<日付>-cutover\` に `.Papeer-shared-app`・`PapeerSync`・`Papeer\settings.json`・`Papeer\library.sqlite3`・`Papeer\papers\*\glossary.json`（旧用語集とチャット履歴の唯一の置き場）を写す（作業側が手順を示し、写したことを一緒に確かめる）。
   続けて、**手順 3 で旧アプリを上書きする前に**下見（何も書かない）をする:
   ```powershell
   uv run python tools/migrate_storage_2026.py --from-root $env:LOCALAPPDATA --to-home "$env:LOCALAPPDATA\PapeerData" --dry-run
   ```
   「未反映の WAL」で止まったら、**旧**アプリを起動して閉じ、バックアップを取り直してから下見をやり直す（手順 3 の後では直せない）。
3. 新版をビルドし、通常のインストーラーで上書きインストール（アプリはまだ使わない。インストーラーが自動で起動したら閉じる。新版は移行前の起動を止める）。
4. 移行して、検証レポートを利用者と見る:
   ```powershell
   uv run python tools/migrate_storage_2026.py --from-root $env:LOCALAPPDATA --to-home "$env:LOCALAPPDATA\PapeerData" --with-credentials
   ```
5. iPad の書き込みを受け取り（旧フォルダーへは何も送らない。終了コード 6 なら繰り返す）、版の数を見る:
   ```powershell
   & $cli sync --pull-only --library "<旧ライブラリ>"
   & $cli status
   ```
   この後の `status`・`ls` は旧ライブラリの競合を「アプリで直してください」と警告するが、**一覧の版の競合は直さない**（手順 7 が和集合を写す）。資料の版の競合は手順 7 で扱う。
6. [利用者] アプリを起動し、新しい Drive ライブラリを作る（名前は §7 の質問）。**以後、新版のアプリで旧ライブラリを開かない**（開くと 5 秒ごとの送信が未送信 224 件・約 2 GB を旧フォルダーへ送り、旧ライブラリに参加したままの iPad がそれを受け取る）。
7. アプリで新ライブラリを開いたまま写し（検証まで行う）、送る（約 2 GB。時間切れの終了コード 6 なら、未送信 0 になるまで `sync` を繰り返す）:
   ```powershell
   & $cli maint copy-library --from "<旧ライブラリ>" --to "<新ライブラリ>"
   & $cli sync --library "<新ライブラリ>" --timeout 14400
   ```
   - 版が2つ以上の資料があると、`copy-library` は何も書かず一覧を出して止まる（`conflict-unresolved`）。利用者と一覧を見て、よければ同じコマンドに `--take-pc-version` を付ける（PC で未送信の版が1つだけの資料はその版を写し、結果に対象が出る。使わなかった版は旧ライブラリに残る。手順 2 より前に PC が受け取っていた版はバックアップにもある）。以後の再実行にも付ける。それでも止まる資料はどの端末の版か決められないので、利用者と相談して旧ライブラリで版を選ぶ（新版で開くと旧 Drive フォルダーへの送信が始まる点も伝える）。
   - 途中で止まったら同じコマンドを再実行する（続きから写す）。アプリが別のライブラリを開いていると終了コード 8 になるので、新ライブラリを開くか、アプリを閉じてから再実行する。
8. [利用者] PC で新ライブラリを開いて確認。iPad は本体の空き容量（約 2 GB＋余裕）とアプリの保存容量表示を確かめてから、新ライブラリに参加して確認。
9. [利用者] 1〜2週間、新ライブラリで普段使い（実機確認＝最終）。
10. 承認を得て片付け: PC の旧スコープを `maint forget-library` → `maint gc`、旧 Drive フォルダー（利用者が Drive で）、§5.5 の旧フォルダーとバックアップ（最新の cutover バックアップは残す）。`--take-pc-version` で使わなかった版が要るなら、片付ける前に取り出す。

### 5.5 利用者の承認が必要な操作

| 操作 | いつ | 戻せるか |
|---|---|---|
| 開発モードで Google に1回ログイン（開発用 Drive ライブラリの作成・同期テスト） | Stage 3c | ― |
| 実データの複製を作る（§5.2-1） | Stage 4c | 複製は消せる |
| リハーサル用フォルダーの開発版で Google にログインし、「開発-複製テスト」へ約 2 GB 送る（§5.2-4。終わったら Drive で消す） | Stage 4c | Drive のゴミ箱にある間だけ |
| 実データの複製を含むリポジトリの残骸（`output\install-backup\*`、`output\shared-trial-runtime\`、`tmp\` の library.sqlite3 の写し）を消す | Stage 1a | 不可 |
| worktree の削除（マージ済み・切り離し済みも。`%TEMP%` の切り離し済み2つは未コミットの作業が残っているかもしれない）、未マージの古い worktree・ブランチ（feature/drive-api-sync、review-0929 系など）と `checkpoints/`、31 の未マージのローカルブランチの整理 | Stage 1a | ブランチ・未コミット分は不可 |
| 切り替え（§5.4 の 1〜8 の各手順）、新版のインストール、認証の写し、新 Drive ライブラリの作成と約 2 GB の送信 | Stage 5 | 新フォルダーを消し旧版を入れ直せば戻る |
| iPad の旧ライブラリの片付け（サイトデータ削除を含む場合は特に） | Stage 5 | 不可 |
| PC の旧スコープを外す（旧「ライブラリ」「移行済みライブラリ（ローカル）」「テスト用」） | 普段使いの後 | バックアップからのみ |
| 旧 Drive フォルダー（旧「ライブラリ」「テスト用」、旧形式）の削除 | 普段使いの後 | Drive のゴミ箱にある間だけ |
| 旧 PC フォルダーの削除: `Papeer\` 内の旧データ（library.sqlite3、papers\ 2.4 GB、backups\、settings.json、ui-state.json、window.ini、`sidecar.backup-*`・`sidecar.before-*` 約 1.15 GB）、`.Papeer-shared-app`（3.0 GB）、`PapeerSync`、`Papeer.before-migration-20260929-230339`、`PapeerBackup-20261129`〜`20261206-2`（約 20 GB）、`PapeerRehearsal` | 普段使いの後 | 不可（cutover バックアップは残す。旧用語集・チャット履歴はそこにしか残らない） |

作業の再生成できる出力（`build\`、`dist\`、`.pytest_cache`、`.ruff_cache`）だけは承認なしで消してよい。

## 6. 段階ごとの実装計画

共通: 各段（a, b… も）は単独でコミットでき、アプリ（開発モード）が動く順序にする。コードとテストは同じコミット。変更ごとに関係するテストだけを実行し、段の終わりに `just lint`・`just test`・主要 E2E（`just e2e` の library・reader・aiTranslationSummary と `pnpm test:web`）を1回。段の終わりに独立レビュー（サブエージェント）を1回。同期・保存形式・移行の変更（3c, 4a, 4b, 4c）はその小段ごとにもレビュー。高・中だけ直す。Stage 4 から Stage 5 までインストール版は更新しない（新版は旧 DB を開かないため）。Web の公開は通常どおり（Drive 形式は不変）。

### Stage 0 開発モードの分離
- `papeer/core/paths.py`: `PAPEER_HOME` を導入。この段では「Papeer のフォルダーを置く親」（今の `%LOCALAPPDATA%` の代わり）。既定は frozen なら `%LOCALAPPDATA%`（今と同じ）、ソースなら `%LOCALAPPDATA%\PapeerDev`。データ・`.Papeer-shared-app`・device・cache・logs・instances がすべて従う（macOS・Linux の既存の基準フォルダーの処理も同様に直す。新しいテストは足さない）。
- `frontend/src-tauri/src/lib.rs`: デバッグ版は WebView2 の保存先を `PAPEER_E2E_DIR`、なければ `<PAPEER_HOME>\webview`（未設定なら `%LOCALAPPDATA%\PapeerDev\webview`）にし、window-state プラグインを使わない（今の E2E の作りを一般化）。
- Drive の開発ガード: 開発モード（ソース実行、または `PAPEER_HOME` が本番の既定でない）では、`sidecar/provider/create_service.py`（prepare・open_installed・open_selected）と `join_service.py`（prepare）で、名前が「開発」で始まらないライブラリを拒む。Web 開発版でも同じ規則を AGENTS.md に1行。
- テスト: `tests/conftest.py` が `PAPEER_HOME` を一時フォルダーに、`tests/_isolation.py` の `APP_FOLDERS` に `.Papeer-shared-app`・`PapeerDev`・`PapeerData`・`PapeerRehearsal`・`local.paperdesk` を追加。`frontend/e2e/lib/env.ts` も `PAPEER_HOME` を設定。
- plan.md に段の一覧（チェックボックス）を追加、README の開発手順に1段落。
- 完了条件: `just dev-sidecar`・`just dev-frontend`・`just cli status` が `%LOCALAPPDATA%\PapeerDev` だけを作り使う。インストール版の動きは変わらない。
- 検証: tests/test_paths.py・test_instance.py・test_cli_spawn.py、`cargo build`、`just e2e` を1本。

### Stage 1 片付け
- **1a 残骸**: worktree は一覧（未コミットの変更の有無つき）を利用者に見せ、承認されたものだけ `git worktree remove`（他セッションが使っていることもある）、未登録の `.claude\worktrees\baseline-check` を削除、再生成できる出力を削除、実データの複製と未マージ分は §5.5 の承認後。古い docs を `docs/archive/` へ。
- **1b 到達不能なコード**: Python `papeer/core/drive_sync_v2.py`・`folder_sync.py`・`papeer/providers/antigravity.py`（registry の登録も）。TS `src/migrations/` 全部、`web/drive.ts` の旧メソッド（libraries, legacyDriveRead, manifest, annotationFiles, annotation, saveAnnotation, noteFiles, saveNote, file, parseManifest, itemFiles, fileLabel）、`adapters/browser/legacyDrive.ts`、`adapters/desktop/bootstrapHostDriver.ts` の `getNativePreparation`、`canonicalBootstrapWire.ts` の `/api/edits/legacy-startup/read` と `legacyPresence`。対応するテスト（`frontend/tests/legacy*.test.ts`、`tests/migrations/*Bridge.ts`、`webDrive.test.ts` の旧部分）。
- **1c 切る import の辺（この順）**:
  1. `edit_drive.py`・`providers/drive/transport.py` → `cloud_drive.py`: `Drive` クラス（HTTP 部分）を `papeer/core/drive_client.py` へ抜き出す。
  2. `ai_cache.py` → `library_papers.write_document`: 関数を ai_cache 側へ移す。
  3. `service.py`・`translation_run.py`・`summary/scope.py`・`routes/ai.py` → `storage.Library` 等: エンジンが使う最小の型（Protocol。CachedPaper が満たす）に替える。`service.py` から旧前提の機能（`ask`＝旧チャット、web_research、`html_text` の HTML 資料、コレクション、フォルダー単位の用語集 `glossary_for_folder`）を外し、translate と article だけ残す。`translation_run.py` の `exports.discard_interleaved` 呼び出しを外す（`translation_status` は残して `papeer/ai/` へ）。
  4. `pdf/pdf_engine.py` → `bibliography`: `extract_bibliography`（と使う補助）を `papeer/pdf/` へ移す。
  5. `routes/settings.py` → `scholarly_lookup`: Semantic Scholar の API キー設定を外す（使う調査機能が消え、画面からも使われていない）。`lifecycle/job_types.py`・`schemas/ai_jobs.py` → `schemas.research/discovery`: 旧ジョブの種類（調査・発見・地図・整理など）と旧チャットの型を外す（`/api/jobs` は job_types を使うので残す）。
  6. `canonical_host.py`・`provider/hub.py`・`routes/canonical_bootstrap.py` → `legacy_startup`: `_require_clear` と移行保留を外す（3ファイルとも `_require_clear` を import している）。
  7. `deps.py` → `storage.Library`・`legacy_startup`: `get_library`・`require_library_folder`・`read_native_startup_presence` などを外す。
  8. `routes/system.py` → `sidecar.migrations`（`preparation`・`preview_gate`。終了処理で使う）・`ui_state`: 移行の待ち合わせと `/api/ui-state` を外す。`routes/edits.py` → `core/migrations/legacy_*`: 旧グループと import を外す。
  9. `app.py`: 旧ルートと旧ミドルウェア（ProtectLegacyStartup、BACKGROUND_SYNC_READS、旧スナップショット保護）の登録を外す。`papeer/cli/commands.py` → `collection_paths`: 旧 CLI を `status`・`job`・`server stop`・`setup-path` だけに削る。`features/notebooks/paperSpec.ts` の `NotebookPaper` 型を schema.d.ts から写して自前で持つ。
- **1d 旧モジュールの削除**: 1c の後に到達できなくなるもの。予想: `papeer/core/` の storage, library_*, notebook, notes, cloud_notes, cloud_annotations, cloud_drive の残り, drive_sync, local_history, sync_store, sync_client, backup, memo_migration, opened_papers, reading_state, reading_choices, reading_tools, item_relations, html_text, ocr, ai_ocr, exports, citations, bibliography, bibtex, reference_catalog, reference_pdf, paper_metadata, scholarly_lookup, web_research, discovery, history_restore, paragraph_revisions, search, search_index, semantic_graph, storage_location, terminology_feedback, terminology_research, translation_plan, map_timing, map_groups, destinations, collection_paths, ink, ink_model, `migrations/` 全部、使われない glossary・pdf のモジュール。sidecar の routes（papers, attachments, item_links, notebooks, notes, ink, ocr, reading, research, discovery, drive, cloud_drive, storage, ai_jobs）、html_documents.py、ui_state.py と `/api/ui-state`、`/ws/events`（使われていなければ）、schemas の旧分、`migrations/` 全部、edits.py の `/legacy-backup`・`/backup-artifacts`・`/legacy-drive`・`/legacy-startup`・`/legacy-inputs`・`/drive/*`。tools の migrate_legacy_data 以外の旧ツール（legacy_drive_fixture, repair_summaries, repair_summary_images, review_publish, verify_review_publish, verify_summary_quality, profile_paper_map, apply_layout_review, compare_layout, make_ocr_fixtures）。旧 CLI は 1c-9 で削った形のまま（旧ライブラリにしか書けず役に立たないため。Stage 3b で作り直す）。テストは `tests/legacy/` と旧モジュールを使うもの。`tools/smoke_sidecar.py` は `/api/ai/sources/*` を使う形に直す。`just gen-api` で openapi.json と schema.d.ts を作り直す。
  - 残す根: `sidecar.app`、`papeer.cli`、残す tools とテスト。消したら一時的な AST の import 検査（コミットしない）と pyright・全テストで、残ったコードが消したモジュールを参照していないことを確かめる。
- **1e**: README の旧機能の節を削る。
- 完了条件: 旧ルートが sidecar に無い、`papeer/core` に旧モジュールが無い、アプリの日常操作と翻訳・要約（代役 AI）が動く。
- 検証: 段の終わりの全体一式＋`just smoke-sidecar --source`。

### Stage 2 コード整理（移動と改名だけ。動作は変えない）
- §3.3 の表どおりに `git mv` し、一時スクリプト（コミットしない）で import と文字列参照（`monkeypatch.setattr("papeer.core…")` など）を書き換える。justfile の `python -m papeer.core.cloud_drive_config`・`papeer.core.code_version`、`sidecar.spec`（prompts・assets の datas も）、`pyproject.toml`（pyright の ignore）、`.github` のワークフロー、`tools/`、E2E の Python（`frontend/e2e/fixtures/editApi.py`・`fixtures/provider/compositionGoogleBoundary.py`）、assets のパスを持つ `frontend/buildLicenses.ts`・`frontend/tests/reader/pdf/export/vectorWriter.test.ts` も直す。旧パスの互換用モジュールは作らない。
- 他のブランチに Python の作業中の変更が無い時期に1コミットで行う（並行セッションとの衝突を避ける）。
- 完了条件: `papeer/core` と `papeer/providers` が無い。検証: 全体一式＋`just build-sidecar`（PyInstaller とスモークで取りこぼしを見つける）。

### Stage 3 CLI
- **3a Python の組み立てと読み出し、CLI 用の AI 登録**: `papeer/commands/`（§4.6・§4.9 の表）、`SqliteEditRepository` の `commit_built`・`publish_built`、`sidecar/host/commands_host.py`（読み取り専用・ローカル書き込み・ウィンドウからの借用の3種類）、`/api/commands/*`、共通 fixture。PC ウィンドウの AI 登録は TS のまま変えない。`tools/migrate_legacy_data.py` を消す。完了条件: 共通 fixture が TS・Python の両方で通り、ウィンドウの翻訳・要約の反映が今と同じに動く。検証: Python・TS の単体、`just e2e` の aiTranslationSummary。
- **3b CLI の作り直し（ローカル・ウィンドウあり）**: §4.3 の Drive 送信以外の全コマンド、§4.4 の約束、`guide`、`docs/cli.md`。`papeer/cli/commands.py` を作り直し、`connect.py`・`client.py`・`jobs.py`・`output.py`・`setup_path.py` は流用。完了条件: 一時 `PAPEER_HOME` のローカルライブラリに対し、ヘッドレスで add→ls→text→translate（代役 AI）→summarize→note create/edit/append→rename→mv→delete→restore が通り、`--json` の形と終了コードが表どおり。検証: `tests/test_cli.py` を本物のヘッドレス sidecar 相手の結合テストに作り直す（既存の準備関数 `tests/_native_owner_api.py` などを使う）、test_cli_spawn.py。
- **3c ヘッドレスの Drive**: まず §4.10 の同期の直し（受信済み状態の保存、途中からの再開、リクエストごとの時間上限）。次に `sidecar/provider/headless.py`、`NativeProviderHub.live_admission`、`sync`・`--sync`・`--pull-only`、書く前の受信、裏送信ジョブ。完了条件: 偽の Drive ホストで 1500 ファイルのライブラリを、新しい処理から時間上限に掛からず受信でき、途中で切っても続きから終わる。開発モードで「開発-CLI テスト」を作り、ウィンドウを閉じたまま add→translate→summarize→sync、Web 開発版（`web-google`）で参加して見える。Web 版で一覧を変えた後、ウィンドウを閉じたままの CLI の add が競合（一覧の版2つ）を作らない。ウィンドウを開いたままの CLI 書き込みもウィンドウに出る。検証: 単体（hub と headless は偽の Drive ホストで）、実 Google での上の手順を1回（利用者のログインが要る）。レビュー対象。

### Stage 4 保存形式と場所
- **4a 保存形式**: `papeer/store/resource_files.py`（§3.2）、`store_resource`・`read_resource`・`_verify_dataset_resources`・activation・offline の snapshot・準備中の表をファイルへ、`initialize_edit_schema` から BLOB 表を外す、`provision()` で `user_version=2` を付けて開くときに確かめる、ai-work のハードリンク、`maint verify`・`maint gc`。この段より前に作った開発用データは消して作り直す。完了条件: 新しく作ったライブラリで取込・表示・翻訳・同期（開発用 Drive）が動き、DB に BLOB が無い。検証: 関係テスト＋`just e2e` 主要＋3c の Drive 手順を1回。レビュー対象。
- **4b 場所と移行ツール**: `PAPEER_HOME` を §3.1 の意味（データの根: library・device・ai-work・cache・logs）に変え、本番の既定を `%LOCALAPPDATA%\PapeerData` に。AI 設定と prompts を `device\` へ（`Settings.load/save` の場所、`prompts._custom_dir`）。`PAPEER_DATA_DIR`・`storage-location.json`・`edit_storage_root` の導出を削除（`PAPEER_DATA_DIR` を使う Rust のテスト `frontend/src-tauri/src/sidecar.rs` と `frontend/e2e/lib/env.ts` も `PAPEER_HOME` に）。instances のキーを `library\` に。本番の既定の場所が空で旧データがあるときは起動を止めて案内（開発用は止めない）。`tools/migrate_storage_2026.py`（§5.1）。開発用の旧構成のデータで移行ツールを試す。完了条件: 開発モードで旧構成→新構成の移行と検証が通り、移行後のデータでアプリと CLI が動く。レビュー対象。
- **4c 切り替え用の道具とリハーサル**: `maint copy-library`・`maint forget-library`、§5.2 のリハーサル、§5.4 の手順書を worklog に短く確定。完了条件: リハーサルの全手順が通る。レビュー対象（Stage 4 の終わりのレビューを兼ねる）。

### Stage 5 切り替え（実データ）
§5.4 を利用者と一緒に1手順ずつ。終わったら plan.md の M4「PC版の既定を共通版に切り替え」と、この設計の段にチェック。

## 7. リスクと未決事項

リスク（対策込み）:
- ウィンドウと CLI のほぼ同時の一覧変更で版が2つになる（§4.2。まれ。既存の表示で直す）。
- ローカルライブラリを開いたままの CLI の変更がウィンドウに出ない（開き直す。必要になったら 10 秒ごとの再読込を足す）。
- 新しい送信が実ライブラリで初めて大量（約 2 GB）に動く。リハーサルで同じ全件を開発用ライブラリへ送って事前に確かめ（資料 128 MiB・記録 16 MiB の上限超えもここで分かる）、切り替え当日は時間を取る。
- 切り替え中に新版で旧ライブラリを開くと、未送信分が旧フォルダーへ送られる（データは失われないが時間と容量の無駄）。§5.4-6 で利用者に伝える。
- Stage 2 の大きな移動が並行セッションの作業と衝突する。作業中の変更が無い時期に行う。
- ハードリンクは同じドライブの中だけ（同じ PapeerData の中なので可。失敗したらコピー）。
- PC の下書き・表示設定は WebView2 に残る（アンインストール時に「アプリのデータを削除」を選ぶと消える）。sidecar へ移すのは今回しない。
- ウィンドウとの base64 の往復（§2 の 7）は残る。遅さが気になったら、resource をファイルのまま返すルートを足す。

利用者の判断が要ること（切り替え前までに）:
1. 新しい Drive ライブラリの名前と、PC に残すライブラリ。「移行済みライブラリ（ローカル）」（中身は「ライブラリ」とほぼ重複）と「テスト用」（空）は、切り替え後に外してよいか。
2. iPad に PC に無い書き込み・資料があるか（無ければ §5.4-5 の受信を省ける）。iPad の旧ライブラリは、アプリに外す操作が無い場合、Safari のサイトデータ削除で片付けるか、残しておくか。
3. 未マージの古い worktree・ブランチ（feature/drive-api-sync、review-0929 系）と `checkpoints/` を消してよいか。
4. バックアップは切り替え時の cutover バックアップだけを残し、それより古い 5 つ（約 20 GB）を普段使いの確認後に消してよいか。
