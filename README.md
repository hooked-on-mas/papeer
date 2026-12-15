# Papeer

英語の学術論文 PDF を日本語に翻訳し、原文と並べて読むための Windows 向けデスクトップアプリです。翻訳・要約には、ChatGPT（Codex CLI）、Claude Code CLI、または OpenAI 互換 API を使います。

## 主な機能

PC 版（Windows）と Web 版（iPad などのブラウザー）が、Google Drive を介して同じライブラリを使います。翻訳と要約は PC 版で実行し、結果は Web 版でも読めます。

| 機能 | 内容 |
| --- | --- |
| 読む | 原文・日本語訳・左右の表示、拡大・縮小、目次と PDF 内リンクでの移動と戻る・進む、本文検索、読んでいた位置の復元 |
| 書き込み | ペン・蛍光ペン・直線・矢印・四角・楕円・文字、範囲選択と投げ縄、移動・拡縮・回転、コピーと貼り付け、消しゴム、元に戻す、非表示・ロック |
| 付箋・ハイライト | 本文の付箋と色分けしたハイライト、一覧と検索 |
| ノート | 手書きノート（A4・B5・A5・Letter・16:9、無地・横罫・方眼・ドット・コーネル、白・クリーム・ダーク） |
| メモ | Markdown のメモ（テンプレート、画像、プレビュー、PDF からの引用と切り抜き） |
| 翻訳（PC 版） | ページを選んで日本語訳の PDF を作る。数式は元の描画を使い、表のセルと参考文献は原文のまま。中止・エラーの後は続きから。別に作った訳文 PDF の取り込みもできる |
| 要約（PC 版） | ページを選んで要約を作り、Markdown の資料として保存する |
| ライブラリ | フォルダー、タグ、既読・未読、題名などの検索、書誌情報の編集、資料どうしの関連付け |
| 書き出し | 原文・訳文を書き込み入りの PDF にする。範囲を画像にしてコピー・保存・メモへ追記する |
| 同期とオフライン | Google Drive で PC と Web を同期。Web 版はオフラインでも使える（[docs/web-pwa.md](docs/web-pwa.md)） |
| コマンドライン | `papeer-cli` で接続先の状態とジョブの確認、ヘッドレスの sidecar の停止、PATH の登録（[docs/cli.md](docs/cli.md)） |

翻訳の詳しい挙動と制限は [docs/translation.md](docs/translation.md) を参照してください。

以前の版にあったチャット、OCR の画面、用語辞書、AI でのフォルダー分け、論文マップ、参考文献の調査と取り込み、BibTeX、バックアップ・復元、保存先の変更、CLI のライブラリ操作は、今の版にはありません。

## 構成

```text
papeer/        翻訳・PDF 処理と、保存・同期のコア (Python)
  infra/          パス、ファイルの読み書きとロック、起動中の sidecar の案内（標準ライブラリだけ）
  store/          ライブラリの保存（編集の DB、契約、初期化）
  drive/          Google Drive の認証と同期
  ai/             翻訳・要約のサービス層、設定、プロンプト、用語
    backends/     AI 接続（Codex / Claude Code / OpenAI 互換 API）。1 接続 1 モジュール
  assets/         同梱フォントとライセンス文
  layout/         読み順・数式・表・図・参考文献のレイアウト解析
  pdf/            PDF の抽出と生成 (PyMuPDF)
  translation/    翻訳バッチ処理とプレビュー
  cli/            papeer-cli（コマンドライン）。標準ライブラリだけで sidecar に HTTP で接続する（docs/cli.md）
sidecar/          papeer を HTTP で公開する FastAPI サーバー
  routes/         API のルート。入力を解釈して papeer を呼ぶだけにし、処理の中身は papeer に置く
  host/           この PC のライブラリを開く許可（sidecar が持つ）
  schemas/        API のリクエスト・レスポンスのモデル（ルーターごと。ジョブの結果は job_types.py）
frontend/         PC の画面 (Tauri 2 + React 19 + Tailwind v4) と Web 版
  src/            React アプリ（web/ が Web 版の入口）
  tests/          node:test によるフロントエンドのテスト
  src-tauri/      Tauri (Rust)。本番では sidecar を子プロセスとして起動
tests/            pytest によるバックエンドのテスト
tools/            開発用スクリプト (翻訳レイアウトの検証、スモークテスト、掃除、版の更新など)。exe には含めない
docs/             仕様ドキュメント
.github/          GitHub Actions (タグでインストーラーを作るリリース)
```

PC 版のフロントエンドは sidecar の REST API でバックエンドと通信します。本番ビルドでは Tauri が空きポートと起動ごとの認証トークンを決め、PyInstaller でフォルダー形式（onedir）にまとめた sidecar を起動します。翻訳・同期などの仕様は [docs/](docs/) にあります。

## 開発環境のセットアップ

Windows 11 x64 を対象にしています。macOS（13.3 以上、Apple Silicon・Intel）と Linux（Ubuntu 22.04 以降、x86_64 の `.deb`）向けのビルドと検査も CI で行っていますが、実機では確かめていません（「リリース」）。次のツールを用意してください。

- [uv](https://docs.astral.sh/uv/)（Python 3.12 は uv が自動で導入します）
- [Node.js](https://nodejs.org/) 22.18 以上と [pnpm](https://pnpm.io/)（フロントエンドのテストは Node が `.ts` を直接実行します）
- [Rust](https://www.rust-lang.org/tools/install) と [Tauri の前提条件](https://tauri.app/start/prerequisites/)
- [just](https://github.com/casey/just) 1.47 以上（`winget install Casey.Just`。レシピの環境変数を `[env(...)]` で付けるため）

```bash
just setup
```

### 開発時の起動

開発時は sidecar とフロントエンドを別々のターミナルで起動します。デバッグビルドの Tauri は sidecar を起動せず、`127.0.0.1:8000` に接続します。そのため `just dev-frontend` は `TAURI_CONFIG` で `bundle.resources` を外し、同梱用の sidecar のフォルダー（`frontend/src-tauri/sidecar`、`just build-sidecar` で作るもの）がなくても起動できます。

```bash
just dev-sidecar    # ターミナル 1: FastAPI サーバー (ポート 8000)
just dev-frontend   # ターミナル 2: Tauri + Vite
```

ソースから動かすもの（`just dev-sidecar`・`just cli`・`just dev-frontend` のウィンドウ・テスト）は、インストール版のデータを使いません。ライブラリ・Google の接続情報・ロック・ログ・ウィンドウの WebView2 は、すべて `%LOCALAPPDATA%\PapeerDev` の下にできます（`PAPEER_HOME` で別のフォルダーにできます）。開発版（Web の開発版を含む）で作成・参加する Google Drive ライブラリは、名前を「開発」で始めてください（sidecar はそれ以外を拒みます）。

コマンドライン（`papeer-cli`）は `just cli <コマンド>`（例: `just cli status`、`just cli job list`）でソースから実行できます。`just dev-sidecar` を動かしていれば（同じライブラリなら）その sidecar に、なければヘッドレスの sidecar を自動で起動して接続します。使い方は [docs/cli.md](docs/cli.md) を参照してください。

sidecar は `/health` 以外のすべての API に認証トークンを求め、`PAPEER_TOKEN` が未設定なら起動しません。`just dev-sidecar` は開発用の固定トークン `dev_token` で起動し、デバッグビルドの Tauri も同じ値をフロントエンドへ渡します。Tauri を使わずブラウザーで Vite を開く場合も、開発サーバーでは同じ値を既定で使います（別の値にするときは `VITE_PAPEER_TOKEN` を指定）。本番ビルドでは Tauri が起動ごとに OS の乱数生成器で 256 bit のトークンを作ります。API ドキュメント（`/docs`、`/openapi.json`）は配信しません。

### テストと lint

```bash
just test   # pytest、TypeScript の型チェック、フロントエンドのテスト (node:test)
just lint   # ruff, pyright, ESLint, tsc
```

静的チェックの範囲と約束は次のとおりです。

- ruff: `papeer`・`sidecar`・`tests`・`tools` に `ruff check` だけを使います（`pyproject.toml` の `[tool.ruff.lint]`）。E/F/W に加え、`except` 内の `raise` に原因を付ける B904、何でも受け止める `except Exception` を理由付きに限る BLE001・S110、ループ内で作った関数がループ変数を使う B023（`papeer`・`sidecar` のみ）を検査します。すべての例外を握りつぶすのが意図どおりの箇所（UI を止めない、後始末はベストエフォート、など）は `# noqa: BLE001 - 理由` と書きます。`ruff format` は全体には適用しません（手で揃えた書式を保ち、履歴を追いやすくするため）。
- pyright: `papeer` と `sidecar` を検査します（`[tool.pyright]`）。PyMuPDF・fontTools の型情報が実際と合わない行が多い 4 ファイル（`math_layout.py` 16 件、`table_layout.py` 13 件、`pdf_engine.py` 13 件、`pdf_fonts.py` 10 件。2026-09 時点）だけは対象外で、一覧と件数は `pyproject.toml` にあります。
- ESLint: React のフックの規則（`react-hooks/rules-of-hooks` と `react-hooks/exhaustive-deps`）だけを検査します（`frontend/eslint.config.js`、`pnpm lint`）。型は tsc が見ます。依存配列を足すと effect の走り方が変わる箇所は、理由を添えた `// eslint-disable-next-line react-hooks/exhaustive-deps -- 理由` にしています。

pytest は `tests/conftest.py` で `PAPEER_HOME`・`LOCALAPPDATA`・`XDG_DATA_HOME`・`XDG_STATE_HOME`・`XDG_CACHE_HOME`（Windows 以外では `HOME` も）と `PAPEER_DATA_DIR` をテストごとの一時フォルダーに向けます（`tests/_isolation.py` の `point_pc_folders`）。実際のデータフォルダー（`%LOCALAPPDATA%\Papeer`、`PaperDesk`、`PapeerSync`、`.Papeer-shared-app`、`PapeerDev`、`local.paperdesk` など。macOS・Linux では同じ役目のフォルダー）でファイルを開いたり書き込んだりすると、そのテストは失敗します。同梱フォントの変換結果（約30秒かけて作る）だけは `PAPEER_FONT_CACHE_DIR` で `.pytest_cache` 内に置き、次回以降の実行でも使い回します。

CI（`.github/workflows/ci.yml`）は push ごとに Windows と Linux（ubuntu-22.04）で、`just lint`・`just test` と同じ検査に加えて `frontend/openapi.json` とライセンス台帳が最新か（`--check`）、Rust の `cargo fmt --check`・`cargo clippy --release --all-targets -- -D warnings`・`cargo test --release`（`lib.rs`・`sidecar.rs` の単体テスト）を実行します。フロントエンドの検査（tsc・ESLint・node:test・`pnpm build`）は OS に依存しないため Windows だけで行います。同じリポジトリのブランチからの pull request は push したときの結果を使い、pull request として検査するのは fork からのものだけです。実際の AI は呼びません。

GitHub の Actions の画面から手動で実行（Run workflow）すると、macOS（Apple Silicon）での同じ検査と、各 OS で sidecar を `just build-sidecar` で作ってスモークテストし、`sidecar.rs` の `#[ignore]` のテスト（作った sidecar をアプリと同じように起動し、`/shutdown` と、標準入力のパイプが閉じたときに自分で終わること）を通すジョブ、Linux と macOS のライセンス台帳を作るジョブ（`licenses`。「依存ライブラリ」）も選べます。非公開のリポジトリでは Actions の実行時間が無料枠から引かれ、Linux の 1 分は 1 分、Windows は 2 分、macOS は 10 分として数えられるため、macOS と sidecar のビルドは push では動かしません。

### E2E テスト

```bash
just e2e              # すべてのシナリオ（例: just e2e aiTranslation で名前に aiTranslation を含むファイルだけ、just e2e --repeat 3 で 3 回続けて）
```

実際のアプリの画面（デバッグ版の `papeer.exe` と WebView2）を、playwright-core の `connectOverCDP` で操作して確かめます（`frontend/e2e`、node:test）。Windows 11 と WebView2 ランタイムが前提で、所要時間は約 5 分です（シナリオごとにライブラリ・sidecar・アプリを起動し直すため、1 本あたり 15〜40 秒。初回だけ、同梱フォントの変換に約 30 秒余計にかかります。変換結果は pytest と同じ `.pytest_cache` 内に置いて使い回します）。`just e2e` はまず `cargo build`（デバッグ版。変更がなければすぐ終わる）を行い、次に `frontend/e2e/run.ts` が共通の準備をして、シナリオごとに新しいライブラリ・sidecar・アプリを起動します。この `cargo build` は sidecar のフォルダーなしで通るよう `just clippy` と同じく `TAURI_CONFIG` で `bundle.resources` を外します（`just dev-frontend` も同じ設定なので、交互に使っても作り直しません）。

- デバッグ版のアプリは sidecar を `127.0.0.1:8000`、画面を Vite の `1420` から読むため、`just dev-sidecar`・`just dev-frontend` を止めてから実行します（使われていれば始める前に止まります）。CDP のポートは毎回空いているものを選びます。
- 実際のデータには触れません。守り方は次の 3 段です。
  - 予防（アプリ側）: Tauri は `LOCALAPPDATA`・`APPDATA`・`USERPROFILE` などの環境変数を見ず、Windows の既知フォルダー（`%LOCALAPPDATA%\local.paperdesk` の WebView2 のプロファイル、`%APPDATA%\local.paperdesk\.window-state.json` のウィンドウの位置）を直接使います。そこでデバッグ版に限り、メインウィンドウの WebView2 のプロファイルを `PAPEER_E2E_DIR`（なければ `PAPEER_HOME`、それもなければ `%LOCALAPPDATA%\PapeerDev` の中の `webview`）に作り、ウィンドウの位置を覚えるプラグイン（window-state）を登録しません（`frontend/src-tauri/src/lib.rs`。リリース版にはこの分岐自体が入りません）。E2E はこれに実行ごとの一時フォルダーを渡すので、アプリは実際の `local.paperdesk` を読みも書きもしません。
  - 隔離（環境変数）: ライブラリ（`PAPEER_DATA_DIR`）、`PAPEER_HOME`、`LOCALAPPDATA`・`APPDATA`・`TEMP`/`TMP`、`WEBVIEW2_USER_DATA_FOLDER`、sidecar のホームフォルダー（`USERPROFILE`・`CODEX_HOME`）はすべて実行ごとの一時フォルダーに向け、終われば消します。アプリ本体だけは `USERPROFILE` を変えません（変えると WebView2 がデバッグ用のポートを開かないためです。Tauri はホームフォルダーを使わず、アプリ自身もそこのファイルを読みません）。
  - 検出（二重の守り）: 起動直後に WebView2 のプロセスのコマンドラインの `--user-data-dir` が一時フォルダーの中かを確かめ、違えばすぐにアプリを止めて失敗にします。起動ごとに、既知フォルダーの `local.paperdesk` の `.window-state.json` と `EBWebView\Local State` の更新時刻を比べ、変わっていれば失敗にします（テストの間に本物の Papeer を使うと、これで失敗することがあります）。アプリは必ず強制終了で止め、アプリが自分で終了する IPC（`plugin:process|exit` など）もテスト側で受け止めます。
- 後始末: シナリオの終わりに、その一時フォルダーを名指しするプロセス（WebView2 など）がなくなるまで待ちます（20 秒を超えると残っているプロセスを表示し、180 秒を超えると失敗。強制終了した WebView2 の親プロセスは、PC が混んでいると 1 分以上残ることがあります）。次のシナリオも、前のシナリオのプロセスがなくなってから起動します。実行の最後には、この実行で起動したアプリ・sidecar・代役 API とその子プロセスを止めます。中断などで前回の実行の残り（`%TEMP%\papeer-e2e-*` を名指しするプロセスと、そのフォルダー）があれば、次の実行の始めに片付けます。
- 実際の AI は呼びません。翻訳と要約は `tools/e2e_stub_ai.py`（`tools/smoke_sidecar.py` と同じ代役 API）が `127.0.0.1` で答えます。PATH から claude・codex・agy のあるフォルダーを外し、API キーの環境変数も消します。
- 失敗したシナリオの画面・ページのコンソールのエラー・sidecar とアプリのログの末尾は `tmp/e2e-results/` に残ります。
- CI では実行しません（Windows の実機の画面が要り、時間もかかるため）。UI を変えたときや、リリースの前に手元で実行してください。

シナリオ（`frontend/e2e/tests`）は、通常の起動から手書きの保存・元に戻す・再起動、翻訳と要約の実行と資料への登録、ライブラリの作成や保存の結果が分からないときに終了を止めて回復することです。待ち合わせは画面や API の状態を待つ形にします。

clippy は手元では `just clippy` で CI と同じように実行できます。tauri-build はビルドのたびに `bundle.resources` の sidecar のフォルダー（`frontend/src-tauri/sidecar`）を写すため、フォルダーなしで通るよう、このコマンドの間だけ `TAURI_CONFIG` で `bundle.resources` を外します。PowerShell で直接実行するなら `$env:TAURI_CONFIG='{"bundle":{"resources":[]}}'; cargo clippy --release --all-targets -- -D warnings; Remove-Item Env:TAURI_CONFIG` のように、終わったら必ず外してください（付けたまま `just build` すると sidecar の入っていないインストーラーができます）。`just build-sidecar` の後なら、外さなくても通ります。

### API の型

sidecar の API の形（ルートと、`sidecar/schemas/`・`sidecar/lifecycle/job_types.py` の Pydantic モデル）が、フロントエンドの型の元です。モデルやルートを変えたら `just gen-api` を実行し、次の 2 つを作り直してコミットします（食い違いは `tests/test_openapi_schema.py` が検出します）。

- `frontend/openapi.json`: `tools/export_openapi.py` が `app.openapi()` から書き出します（sidecar は `/openapi.json` を配信しません）。
- `frontend/src/api/schema.d.ts`: その JSON を openapi-typescript（`frontend/package.json` の `gen-api`）で変換したものです。`--default-non-nullable false` を付け、TypeScript の省略可能なキー（`?:`）はスキーマの `required` のとおりにします。既定値があっても必ず送る応答モデルは `json_schema_serialization_defaults_required=True`（`sidecar/lifecycle/job_types.py` の `Sent` など）で必須にします。

応答モデル（`response_model`）は、モデルにないキーを捨て、型の違う値を 500 にします。そのため、応答の形を変えずに付けること（`tests/test_response_models.py` でルートの返す値と比べています）。以前の版が書いたファイル（翻訳レポートなど）や外部のサービスから来る値は `Stored[...]`（`sidecar/schemas/common.py`）にして、形だけを型に書き、検証せずにそのまま返します。

## ビルド

```bash
just build
```

次の処理を順に行います。

1. `code-version.txt`（抽出・PDF 生成コードの識別値）と、同梱ソースと依存関係の内容ハッシュを生成する
2. PyInstaller で `sidecar.spec` から sidecar をフォルダー形式（onedir）で作る。`dist/sidecar/` に起動用の `papeer-sidecar.exe`（macOS・Linux では `papeer-sidecar`）、コマンドラインの `papeer-cli.exe`（同じく `papeer-cli`）、Python・ライブラリ・同梱データの入った `_internal/`（2 つの exe で共有）ができる。`papeer-cli` は標準ライブラリだけで動く小さな exe で、重いライブラリと同梱データ（プロンプト・フォント）は持たない。`papeer.exe`（アプリ本体）とは別の名前にしている
3. macOS では、その中の Mach-O ファイル（2 つの起動用のプログラムと、Python・拡張モジュール・`.dylib`）すべてに ad-hoc 署名して確かめる（`tools/sign_sidecar.py`。ほかの OS では何もしない）
4. そのフォルダーを `just smoke-sidecar` と同じ手順で試す（次節）。失敗したらここで止まる
5. 試したフォルダーを `frontend/src-tauri/sidecar/` に置き（`tools/place_sidecar.py`。隣にコピーしてから名前の変更で入れ替えるので、途中で失敗しても中途半端なフォルダーは残らない）、成功したら 1 の内容ハッシュを `sidecar-sources.txt` に記録する
6. `code-version.txt` と sidecar が現在のソースから作られたこと（と `frontend/src-tauri/sidecar/papeer-sidecar(.exe)`・`papeer-cli(.exe)` があること）を確かめ（`just check-sidecar`）、`pnpm tauri build` でインストーラーを作る（Windows は NSIS と MSI、macOS は `.app` と `.dmg`（`tauri.macos.conf.json`）、Linux は `.deb`（`tauri.linux.conf.json`））

インストーラーは `frontend/src-tauri/target/release/bundle/` に出力されます。sidecar のフォルダーは `tauri.conf.json` の `bundle.resources` でそのまま同梱され、インストール先では `papeer.exe` の隣の `sidecar\` に入ります。アプリはリソースフォルダーの中の `sidecar\papeer-sidecar.exe` を起動し（`frontend/src-tauri/src/sidecar.rs`）、ジョブオブジェクトに入れて、終了時は `/shutdown` で自分で終わるのを待ちます（30 秒で終わらなければジョブごと止める）。以前の onefile の exe と違い、起動のたびに `%TEMP%\_MEI*` へ展開しないため、起動が速く、強制終了しても何も残りません。

アプリがどう終わっても（異常終了・強制終了を含む）sidecar と、それが動かしている CLI が残らないよう、次を組み合わせています（`sidecar.rs`）。

- どの OS でも、sidecar の標準入力はアプリが何も書き込まないパイプで、アプリのプロセスが終わると閉じます。アプリは `PAPEER_WATCH_STDIN=1` を付けて起動し、sidecar はパイプが閉じたら `/shutdown` と同じようにジョブ（と CLI）を止めて終わります（`sidecar/routes/system.py` の `watch_stdin`）。
- Windows では、上のジョブオブジェクトがアプリの終了と一緒に sidecar と CLI を止めます。
- macOS・Linux では、sidecar を専用のプロセスグループで起動し、`/shutdown` で終わらなければグループに SIGTERM を、15 秒たっても残っていれば SIGKILL を送ります。AI の CLI は、sidecar がそれぞれを止められるように別のセッションで動かしているため、このグループには入っていません。sidecar は動いている CLI を覚えておき、SIGTERM を受けたとき・標準入力のパイプが閉じたときは、ジョブを取り消してすぐ、それぞれのグループに SIGTERM を、2 秒後に SIGKILL を送ってから終わります（終了する直前にも、残っている CLI を止めます）。Linux では、アプリのプロセスが終わると sidecar に SIGTERM が届くようにもしています（`PR_SET_PDEATHSIG`）。
- macOS・Linux では、Finder や Dock から開いたアプリの PATH は最小限（`/usr/bin:/bin:/usr/sbin:/sbin`）なので、ログインシェル（`$SHELL`、なければユーザーの設定のシェル）から PATH を読み、先頭に足して sidecar を起動します。読むのはアプリの起動の初めから別のスレッドで行い、5 秒で答えなければ使いません。端末から起動したときは読みません。絶対パスの項目だけを使います。

NSIS のインストーラーは、ファイルを置く前にインストール先の古い `sidecar\` と 0.2.0 以前の `sidecar.exe` を消します（`frontend/src-tauri/windows/hooks.nsh`）。ただし Papeer か sidecar、`papeer-cli.exe` が動いている間は `sidecar\` を消しません（このフックはアプリを閉じるよう求める確認より前に動くため、そこで取り消されても起動できなくならないように）。MSI は置き換える版のファイルを自分で消します。インストーラーは PATH を編集しません（長い PATH を切らないため）。`papeer-cli` を名前だけで呼べるようにするには、インストール後に `papeer-cli setup-path` を実行します（macOS・Linux ではシンボリックリンクの作り方を表示します。[docs/cli.md](docs/cli.md)）。

`target/release/papeer.exe` をインストールせずにそのまま起動するときは、`target/release/sidecar/` を使います。tauri-build はビルドのたびにこのフォルダーへ上書きでコピーするだけなので、前のビルドにしかないファイルが残ることがあります。おかしいときは `target/release/sidecar/` を消してからビルドし直してください（インストーラーには `frontend/src-tauri/sidecar/` の中身だけが入ります）。

PyInstaller は依存グループ `build` にあり、`just build-sidecar` が `uv run --group build` で使います。

### sidecar のスモークテスト

`just smoke-sidecar`（`tools/smoke_sidecar.py`）は、`just build-sidecar` で作った `dist/sidecar/papeer-sidecar(.exe)` を Tauri と同じように乱数のトークンと空きポートで起動し、次を確かめます。PyInstaller の `hiddenimports`・`datas` の漏れ（同梱し忘れたモジュール・プロンプト・フォント）は、ここで起動や翻訳の失敗として見つかります。

1. `/health` が応答し、`version` がソースの版（`MAJOR.MINOR.PATCH`）、`code_version` がソースの抽出・PDF 生成コードの識別値（`code-version.txt` と同じ値）と一致する（版か抽出・PDF 生成のコードが変わった後に exe を作り直していなければ失敗する。それ以外のコードの変更はどちらの値にも表れないため、ここでは見つからない。同梱ソース全体の一致は `just check-sidecar` が確かめる）
2. トークンなし・誤ったトークンは 401、正しいトークン（`Authorization` ヘッダーと `token` クエリ）は 200 になる
3. 同梱のプロンプトが `papeer/ai/prompts` と一致し、設定を保存できる
4. `tests/fixtures/sample.pdf` を AI の作業キャッシュへ送れる
5. その PDF を翻訳し、同梱の日本語フォント（源ノ明朝）を埋め込んだ `translated.pdf` ができる。翻訳の依頼先は、スクリプトが `127.0.0.1` で動かす OpenAI 互換の代役サーバーで、実際の AI は呼ばず、PC の外にも通信しない。翻訳の指示に共通部分（`papeer/ai/prompts/_*.txt`）が差し込まれていることも確かめる
6. 同じフォルダーの `papeer-cli(.exe)` を、`--url` と環境変数 `PAPEER_TOKEN` でこの sidecar に接続して実行し、`--json status` と `job list` がここまでの手順と合った結果を返す（`--source` では `python -m papeer.cli`。ヘッドレスの sidecar は起動しない）
7. `/shutdown` でプロセスが終了コード 0 で終わる。起動してから終わるまで、一時フォルダーに `_MEI*`（onefile の展開フォルダー）が作られない（作られたら onefile の exe を試している）
8. アプリと同じように（`PAPEER_WATCH_STDIN=1`、標準入力をパイプにして）起動し直し、パイプを閉じると（アプリが異常終了したときと同じ）終了コード 0 で終わる
9. macOS・Linux では、もう一度起動し直し、SIGTERM で終了コード 0 で終わる

データフォルダー、この PC のフォルダーの元になる変数（`PAPEER_HOME`、Windows の `LOCALAPPDATA`、macOS・Linux の `HOME` と `XDG_DATA_HOME`・`XDG_STATE_HOME`・`XDG_CACHE_HOME`・`XDG_CONFIG_HOME`）、一時フォルダー（`TEMP`・`TMP`・`TMPDIR`）は毎回新しい一時フォルダーに向けるため、実際のライブラリや PC ごとの設定には触れません（一時フォルダーに何も展開されないことも、そこで正確に確かめられます）。PC ごとの設定が保存される場所は、`papeer.infra.paths.device_directory()` と同じ規則で確かめます。失敗すると、失敗した確認と sidecar のログの末尾を表示して終了コード 1 で終わります。どの場合も sidecar は止め（応答しなければ強制終了）、一時フォルダーは消します。`--keep` で一時フォルダー（データとログ）を残し、`--exe` で別の場所の exe（インストーラーを展開したフォルダーの `sidecar\papeer-sidecar.exe` など）を、`--source` で exe の代わりに `python -m sidecar` を同じ手順で試せます（`tests/test_smoke_sidecar.py` はこちらを使い、exe なしでスクリプト自体を検査します）。`just build-sidecar`（`just build` とリリースのワークフローも使う）は sidecar を作った直後にこのテストを実行し、通ったフォルダーだけを `frontend/src-tauri/sidecar/` に置きます。

`just clean` はリポジトリ直下の `build/`・`dist/`・`tmp/` とその容量を一覧表示するだけで、`just clean yes` で削除します。`output/` と `checkpoints/` を含むそれ以外のフォルダーは消しません。

## リリース

アプリの版は `MAJOR.MINOR.PATCH`（数字のみ）で、`pyproject.toml`・`papeer/__init__.py`・`frontend/package.json`・`frontend/src-tauri/tauri.conf.json`・`frontend/src-tauri/Cargo.toml` と、ロックファイル（`uv.lock`・`Cargo.lock`）の自パッケージの項目、`frontend/openapi.json` に同じ値を書きます。手で書き換えず `just bump` を使ってください（一致は `tests/test_version.py` で検査します）。`-beta` などの接尾辞は MSI が受け付けないため使えません。sidecar の `/health` は `version` にこの版を、`code_version` に抽出・PDF 生成コードの識別値（`code-version.txt` と同じ。翻訳キャッシュの識別には使わない）を返し、ステータスバーには前者を表示します。

1. 変更点を `CHANGELOG.md` の `[Unreleased]` に書く（日々の変更のたびに追記しておく。ブランチごとの追記は `.gitattributes` の `merge=union` で両方残るので、マージ後に重複と順序を確かめる）
2. `just bump 0.3.0` で全ファイルの版を書き換え、`[Unreleased]` の内容を `[0.3.0] - 日付` の節に移す（版を下げる・`[Unreleased]` が空のときは何も変更せずに止まる）
3. 差分を確認してコミットし、`git tag v0.3.0` を付けて、コミットとタグを push する

タグ `v*` の push で `.github/workflows/release.yml` が動き、OS ごとのランナーで `just build`（sidecar を含む）と配布物の検査を実行します。この通常実行はインストーラーを公開しません。公開配布するときは、Actions の手動実行で対象の `v*` タグを選び、`publish_installers` を有効にします。依存監査と配布物の検査が通ると、次のインストーラーを公開リポジトリの成果物および下書き Release に添付します。

| OS | ランナー | インストーラー |
| --- | --- | --- |
| Windows x64 | windows-latest | NSIS のセットアップ（`.exe`）と MSI |
| macOS（Apple Silicon） | macos-latest | `Papeer_<版>_aarch64.dmg` |
| macOS（Intel） | macos-15-intel | `Papeer_<版>_x64.dmg` |
| Linux x64 | ubuntu-22.04 | `Papeer_<版>_amd64.deb`（glibc 2.35 でビルドするので Ubuntu 22.04・Debian 12 以降） |

PyInstaller は両方のアーキテクチャを含む sidecar（universal2）を作れないため、Mac は 2 つのディスクイメージに分けています。リリースノートは `CHANGELOG.md` の該当する節です。タグと全ファイルの版が一致しないときはビルドしません。内容を確かめてから GitHub 上で下書きを公開してください。ビルドするジョブはリポジトリの読み取り権限だけで動き、Release を作る後続のジョブだけが書き込み権限を持ちます。依存のキャッシュは使わず、毎回まっさらな状態からビルドします。

MSI は Tauri が WiX Toolset v3 で作り、WiX v3 は Windows の VBScript（オプション機能）に依存します。GitHub のランナーや手元の PC で VBScript が無効・削除されていると MSI の作成に失敗するため、最初のリリースでは実機（または Actions の実行結果）で MSI と NSIS の両方ができ、インストールと起動ができることを確認してください。

このワークフローは自動で発行される `GITHUB_TOKEN` だけを使い、追加のシークレットは不要です。インストーラーはコード署名をしていないため、初回の実行時に Windows SmartScreen の警告が出ます（署名する場合は証明書をシークレットに登録し、`tauri.conf.json` の `bundle.windows` に署名の設定を加えます）。自動更新は未対応です。

Actions の手動実行も、既定ではビルドと検査のみです。`publish_installers` を有効にした実行は、Release が下書きでも Artifacts から取得できる公開配布です。既存の Release は下書きも含めて上書きせず、変更には新しい版とタグを使います。

非公開のリポジトリでは、Actions の実行時間が無料枠から引かれます（Linux の 1 分は 1 分、Windows は 2 分、macOS は 10 分として数える）。見積もりは次のとおりです（実測ではありません）。

- CI の push 1 回：Windows の 2 倍を中心に、約 60〜80 分相当
- リリース（タグ 1 回、または手動の試し 1 回）：Mac 2 つのビルドの 10 倍が大半で、約 750〜1100 分相当

Intel の Mac の `macos-15-intel` は、GitHub が用意する最後の Intel のイメージです。提供が終わったら、Intel 版の行を外すか、Apple Silicon のランナーで Rosetta を使って作る方法に切り替えます。

### macOS・Linux 版

Apple の開発者登録をしていないため、Mac 版は Developer ID で署名しておらず、公証（notarization）もしていません。アプリ全体（`tauri.macos.conf.json` の `signingIdentity: "-"`）と、同梱の sidecar の中のプログラムとライブラリ一つひとつ（`tools/sign_sidecar.py`）に ad-hoc 署名だけをしています（Apple Silicon は署名のないプログラムを実行しないため）。リリースのワークフローは `codesign --verify` でこれを確かめます。動作の条件は macOS 13.3 以上（Safari を 16.4 以上に更新した 13.x を含む。PDF の表示に使う pdf.js の legacy 版が Safari 16.4 の WebKit を必要とするため）です（`tauri.macos.conf.json` の `minimumSystemVersion` は 13.0）。初めて開くときは次の手順が必要です。

1. ディスクイメージから「アプリケーション」フォルダーにコピーする（ダウンロードフォルダーのまま開くと、読み取り専用の仮の場所から動いてしまう）
2. 開くと「“Papeer”は開いていません」と出るので「完了」を押し、「システム設定」→「プライバシーとセキュリティ」の下にある「このまま開く」を押す
3. 「壊れているため開けません」と出る場合は、ターミナルで `xattr -dr com.apple.quarantine /Applications/Papeer.app` を実行してから開く

ad-hoc 署名は版ごとに変わるため、更新するたびに書類フォルダーなどへのアクセスの許可を聞き直されることがあります。

Mac 版で保存・確認を通して終わるのは、⌘Q とメニュー、ウィンドウを閉じる操作です。Dock の「終了」とログアウト、Apple Event による終了は、その処理を通らずにすぐ終わります。ライブラリへの書き込みは sidecar の終了処理で守られます。

Mac 版はメニューバーにアプリのメニュー（「Papeer」「編集」「ウインドウ」）と、白黒のアイコンを出します。アイコンは左クリックでウィンドウの表示・非表示、右クリックでメニューです（キーの違いは「キーボードショートカット」）。

Linux 版は `.deb` だけで、WebKitGTK 4.1 と GTK 3 に依存します。タスクトレイのアイコンは `libayatana-appindicator3-1` があるときだけ表示し（推奨パッケージ。ないときはトレイなしで動きます）、日本語の表示には `fonts-noto-cjk` を推奨します。NVIDIA のドライバー（`/proc/driver/nvidia/version` があるとき）では、WebKitGTK の画面が真っ白になる既知の問題を避けるため、`WEBKIT_DISABLE_DMABUF_RENDERER=1` を付けて起動します（自分で設定した値があればそれを使います）。

どちらも、CI でのビルドとテスト（sidecar のスモークテストを含む）までしか確かめていません。

## 依存ライブラリ

### ライセンス台帳

[docs/dependency-license-inventory.json](docs/dependency-license-inventory.json)（Windows。ほかの OS は下記）に、ロックファイル（`uv.lock`・`frontend/pnpm-lock.yaml`・`frontend/src-tauri/Cargo.lock`）にあるすべての依存の版・宣言されたライセンス・本番/開発の区別と、同梱のフォント・PDFium などを記録しています。依存を追加・更新したら `just licenses`（`tools/license_inventory.py`）で作り直し、台帳もコミットしてください。

- ネットワークは使いません。依存関係はロックファイルから、ライセンスは手元にインストール済みの情報（`.venv` の METADATA、`frontend/node_modules` の `package.json`、`cargo metadata --offline` で読む Cargo のキャッシュ）から読みます。先に `just setup` を実行し、Rust の crate は一度ビルドするか `frontend/src-tauri` で `cargo fetch` を実行して取得しておいてください。
- 台帳は配布する OS ごとに作ります。Windows x64 のものが `docs/dependency-license-inventory.json`、macOS（Apple Silicon・Intel）と Linux x64 のものが `docs/dependency-license-inventory.macos-arm64.json`・`.macos-x64.json`・`.linux-x64.json` です。OS ごとに使う依存（Python の環境マーカー、npm の `os`・`cpu`・`libc`、Rust の target）と、インストールされたライセンスの情報が違うため、それぞれの OS の上で作ります。Windows のものは Windows で `just licenses`、macOS と Linux のものは CI を手動で実行して `licenses` を選ぶ（Mac は `macos` も選ぶ）と作られるので、成果物をダウンロードして `docs/` にコミットしてください。まだ作っていない OS の台帳は `--check` で確かめません。作った macOS・Linux の台帳がロックファイルより古くなったときは、`--check` は標準エラーに警告を出すだけで失敗にしません（Windows の台帳が古いときだけ失敗です）。これらの台帳は各 OS でしか作れず、Mac の実行時間は 10 倍で数えられるため、依存を更新するたびに CI を落とさないようにしています。作り直すには CI を手動で実行して `licenses` を選び、成果物を `docs/` にコミットします。
- 台帳には元にしたロックファイルの sha256（`sourceFiles`）を記録します。直接依存もロックファイルに記録されるので、依存を変えればロックファイルが変わり、台帳を作り直すまで `tests/test_license_inventory.py` が失敗します（ツールの設定や scripts だけの変更では失敗しません）。`just licenses check` はこの一致だけを確かめます。
- 並列のブランチで台帳がマージ時に衝突したら、どちらか片方を採ってから `just licenses` で作り直してください。
- `just bump` は自パッケージの版しか変えないため、台帳が最新なら同時にハッシュを書き換えます（最新でなければ `just licenses` を促します）。
- 他の OS/CPU 向けの optional バイナリなど、手元にインストールされないパッケージのライセンスは `unknown` になります。Windows で使うパッケージに `unknown` がないことはテストで確かめます。

### 更新の通知（Dependabot）

`.github/dependabot.yml` で、uv・npm（pnpm）・Cargo・GitHub Actions（SHA で固定したアクション）の更新を毎週月曜にまとめて Pull Request にします。まとめ方は次のとおりで、どのグループにも入らない major の更新は 1 つずつ出ます。

| エコシステム | グループ |
| --- | --- |
| uv | `python`: すべての minor・patch |
| npm（pnpm） | `tauri`: `@tauri-apps/*`（major も含む）、`frontend-production`: 本番依存の minor・patch、`frontend-development`: 開発依存の minor・patch |
| Cargo | `tauri`: `tauri`・`tauri-*`（major も含む）、`rust`: すべての minor・patch |
| GitHub Actions | `actions`: すべて（major も含む） |

公開から 7 日たった版だけを提案します（脆弱性を直すセキュリティ更新はこの設定とは別で、GitHub のリポジトリ設定で有効にすると待たずに届きます）。Dependabot は台帳を作り直せないため、Pull Request のブランチで `just setup` と `just licenses` を実行して台帳をコミットしてください。tauri の crate と `@tauri-apps/*` は同じ minor にそろえる必要があるので、両方の「tauri」の Pull Request を一緒にマージします。

### 脆弱性の確認

```bash
just audit              # Python・JavaScript・Rust をすべて確認
just audit python rust  # 一部だけ確認
```

`tools/audit_dependencies.py` が次の 3 つを順に実行し、最後に結果をまとめます。すべて実行できて脆弱性がなければ終了コード 0、脆弱性が見つかった・実行に失敗した（ネットワークがないなど）・ツールがないときは 1 です。

| 対象 | ツール | 外部との通信 |
| --- | --- | --- |
| Python（`uv.lock` の全グループ） | `uv export` の結果を `uvx pip-audit@2.10.1` で確認（版は `tools/audit_dependencies.py` の `PIP_AUDIT` で固定し、初回に uv が自動で取得） | 各依存の名前と版を PyPI の JSON API に問い合わせる |
| JavaScript（`pnpm-lock.yaml`） | `pnpm audit` | 依存の名前と版の一覧を npm レジストリの監査 API に送る |
| Rust（`Cargo.lock`） | `cargo audit`（`cargo install cargo-audit --locked` で導入。無ければ導入方法を表示して、ほかの確認は続ける） | RustSec のアドバイザリ DB を取得して手元で照合する（取り下げ済みの版を調べるため、crates.io のインデックスから各 crate の情報も取得する） |

外部のアドバイザリ DB に送るのは依存の名前と版だけで、ライブラリ・論文・メモ・設定・API キーなどのユーザーデータは読みも送りもしません。Rust は他の OS 向けの crate も含めて `Cargo.lock` 全体を確認するため、Windows では使わない crate の指摘が出ることがあります。

mermaid が使う chevrotain は脆弱性のある `lodash-es` 4.17.23 に固定しているため、`frontend/pnpm-workspace.yaml` の `overrides` で 4.18.1 以上に上げています（pnpm 12 は `package.json` の `pnpm` フィールドを読みません）。chevrotain が `lodash-es` の固定を 4.18.1 以上に上げたら、この上書きを外してください。

## AI 接続

アプリ内の「接続・設定」で接続先を選びます。CLI 経由の接続では、各 CLI にログインしたアカウントの利用枠を使います。

| 接続先 | 必要なもの |
| --- | --- |
| ChatGPT | [Codex CLI](https://developers.openai.com/codex/cli)。アプリ内の「ログイン」でブラウザー認証 |
| Claude | [Claude Code](https://docs.anthropic.com/claude-code) の `claude` コマンド |
| OpenAI 互換 API | ベース URL と API キー |

CLI は PATH と既定のインストール先から自動検出します（macOS・Linux では `~/.local/bin`、Homebrew（`/opt/homebrew/bin`・`/usr/local/bin`）、nvm・fnm・Volta・`~/.npm-global` など npm の置き場所も探し、CLI を起動するときの PATH にもそのフォルダーを足します。npm 版の CLI は Node.js で動くため）。見つからない場合は設定画面でパスを指定してください。npm・pnpm 版の `.cmd` は cmd.exe を経由するためそのまま実行せず、`.cmd` と同じフォルダー配下にある本体（npm の既定の配置、なければ `.cmd` が起動するもの）を直接起動します（JavaScript なら Node.js で、`.exe` ならそのまま）。本体が見つからない `.cmd`・`.bat`・`.ps1` は使えないので、yarn などで入れた場合は `.exe` か npm 版のパスを指定してください。macOS・Linux の npm 版（`#!/usr/bin/env node` で始まるスクリプト）は、1 行目が指す node、なければスクリプトと同じフォルダーの node（nvm・Homebrew・Volta は CLI をそれを入れた Node.js と同じフォルダーに置く）、なければ CLI の PATH の最初の node で起動します。node が見つからないときは、何も起動せずにそう伝えます。API キーはファイルに保存せず、起動中のセッションだけで保持します。

アプリ内の「ログイン」は、Windows では新しいコンソール、macOS ではターミナル、Linux では端末（`x-terminal-emulator`、なければ GNOME 端末・Konsole・xterm など）を開いて CLI のログインを実行します（`claude auth login` は端末が必要です）。端末は、CLI を探したときと同じ PATH で CLI を起動し、終わったら Enter キーで閉じます。端末を開けないときは、実行するコマンドを表示します。

Antigravity 連携は提供を終了しました。[個人向け追加規約 §6](https://antigravity.google/terms) が第三者ソフトウェアからのアクセスを禁止しているため、接続先一覧から除外し、以前の設定からの起動も拒否します。旧設定を使っている場合は、AI 接続を選び直してください。Claude Code は未改変の公式 CLI を利用者本人が公式のフローで認証して使います。適用条件は [Anthropic の説明](https://code.claude.com/docs/en/legal-and-compliance) を確認してください。

PDF の本文は信頼できない入力として扱い、翻訳・要約では Web 検索やローカル操作のツールを無効にします。Claude Code は MCP サーバー・プロジェクト設定・スキルを無効にし、Codex は読み取り専用サンドボックスでシェル・プラグイン・アプリと `config.toml` の MCP サーバーを無効にします。本文はコマンドラインではなく標準入力で渡します（Windows のコマンドライン長の上限を超える長い本文も送れます）。CLI には Papeer 自身の環境変数（`PAPEER_*`、sidecar の認証トークンなど）を引き継ぎません。

翻訳・要約を実行したときだけ、必要なテキストが選択した AI へ送られます。

### 接続先の追加・変更（開発者向け）

接続先ごとの処理は `papeer/ai/backends/` に 1 モジュールずつ置いています。翻訳・要約は共通の `ProviderBackend.generate()` を使い、接続先は同じレジストリから生成します。CLI のフラグや出力形式が変わったときは、その接続のモジュールだけを直します。

1. `papeer/ai/backends/base.py` の `ProviderBackend` を継承し、`spec`（表示名・説明・設定項目）と `_generate()` を実装する。CLI なら `common.CliBackend` も継承すると、パス検出・ログイン・接続確認が付く。
2. `papeer/ai/backends/registry.py` の `BACKENDS` に 1 行追加する。
3. `papeer/infra/code_version.py` の `RENDER_EXCLUDED` に新しいファイルを追加する（`tests/test_code_version.py` が未分類のファイルを検出する）。

設定画面の選択肢と入力欄は `GET /api/providers` から作られるため、フロントエンドの変更は不要です。接続先ごとの設定のうち、最後に選んだモデルと effort はライブラリの `settings.json` の `provider_options` に、CLI のパスと API URL（`config.DEVICE_OPTION_KEYS`）は PC ごとの `%LOCALAPPDATA%\PapeerSync\device-settings.json` に保存されます。後者は `settings.json` に書かれていても使いません（以前の版の `settings.json` にあった値は、初回の読み込み時に一度だけ PC ごとの保存先へ移します）。モデル名は半角英数字と `. : / @ [ ] + - _` だけ（先頭の `-` は不可）を受け付けます。保存済みのモデル名が不正な場合は、接続先の既定のモデルを使います。`settings.json` にこの版が知らない項目（新しい版の Papeer が書いたもの）があると、`GET /api/settings` の `unknown_keys` で返します。それらの項目はこの版では使わず、設定を保存すると消えます（sidecar のログに記録します）。

翻訳キャッシュはコードではなく接続先・モデル・プロンプト・原文で区別するため、`papeer/ai/backends/` を編集しても既存の訳文は訳し直しません。依頼の送り方や応答の検証を変えて訳し直すべきときは、`papeer/translation/translation.py` の `TRANSLATION_PROTOCOL` を上げます（[翻訳](docs/translation.md#翻訳キャッシュの識別値)）。

## データの保存場所

インストール版（Windows）は次の 3 つのフォルダーを使います（`papeer/infra/paths.py`・`papeer/store/db.py`）。ソースから動かすと、代わりに上の「開発時の起動」の `PapeerDev` の下に同じ構成ができます。

| フォルダー | 中身 |
| --- | --- |
| `%LOCALAPPDATA%\Papeer` | アプリ本体（インストール先）と、AI の設定 `settings.json`・変更したプロンプト `prompts\`。以前の版のライブラリ（`library.sqlite3`・`papers\`）は残っていても読みません |
| `%LOCALAPPDATA%\.Papeer-shared-app` | ライブラリ（論文・書き込み・ノート・メモの DB）と、翻訳・要約の作業ファイル `ai-cache\` |
| `%LOCALAPPDATA%\PapeerSync` | この PC だけのファイル。CLI のパスと API URL（`device-settings.json`）、Google Drive の接続情報、起動中の sidecar の案内（`instances\`）、ログ（`logs\`）、フォントの変換結果（`font-cache\`。消しても作り直す） |

手でコピーするときは、アプリを閉じてから上のフォルダーをコピーしてください。macOS・Linux では、同じものを各 OS のデータフォルダー（`~/Library/Application Support`、`$XDG_DATA_HOME` など）に置きます。

## 環境変数

| 変数 | 用途 |
| --- | --- |
| `PAPEER_HOME` | 上の表のフォルダー全部を、指定したフォルダーの下の `Papeer`・`PapeerSync`（キャッシュとログもこの中）にまとめる。未設定なら、インストール版は上の表、ソースからは `%LOCALAPPDATA%\PapeerDev`。デバッグ版ウィンドウの WebView2 はこの中の `webview` |
| `PAPEER_DATA_DIR` | データの保存先を変更する |
| `PAPEER_PORT` | sidecar の待ち受けポート（既定 8000） |
| `PAPEER_TOKEN` | sidecar の認証トークン。必須で、未設定なら sidecar は起動しない（本番は Tauri が起動ごとに生成、開発は `just dev-sidecar` が `dev_token` を設定） |
| `PAPEER_FONT_CACHE_DIR` | 同梱フォントの変換結果の置き場所（既定は Windows `%LOCALAPPDATA%\PapeerSync\font-cache`、macOS `~/Library/Caches/Papeer/font-cache`、Linux `~/.cache/papeer/font-cache`。pytest は `.pytest_cache` 内を使う） |
| `PAPEER_DEV_NO_AUTH` | `1` のとき、`PAPEER_TOKEN` なしで認証なしの sidecar を起動する（開発専用。PyInstaller で作った sidecar では無視） |
| `PAPEER_API_KEY` | API 接続で使う API キーの初期値（未設定なら `OPENAI_API_KEY`、次に `GEMINI_API_KEY`） |
| `PAPEER_LAUNCHER` | sidecar を起動した主体（`app`・`dev`・`cli`）。未設定なら配布版は `app`、ソースからは `dev`。`cli` は papeer-cli が起動したヘッドレスの sidecar で、ウィンドウの sidecar が引き継ぐ相手になる |
| `PAPEER_IDLE_EXIT` | 秒数。`PAPEER_LAUNCHER=cli` の sidecar が、ジョブとリクエストがなくなってからこの秒数で自分で終了する（papeer-cli が `--idle`、既定 10 秒で設定する）。ほかの起動主体では無視 |
| `PAPEER_CLI_URL` | papeer-cli の接続先の sidecar の URL（`--url` が優先。認証は `PAPEER_TOKEN`）。使い方は [docs/cli.md](docs/cli.md) |
| `PAPEER_WATCH_STDIN` | `1` のとき、標準入力が閉じたら（パイプの向こうのアプリが終わったら）ジョブを止めて終了する。本番のアプリが sidecar に付ける |
| `PAPEER_E2E_DIR` | E2E テスト専用（デバッグ版のアプリだけが読む）。メインウィンドウの WebView2 のプロファイルをこのフォルダーに作る（README「E2E テスト」）。デバッグ版はウィンドウの位置を保存・復元しない |

sidecar は、ポートが使用中なら終了コード 3、ライブラリを別の Papeer（ウィンドウや、papeer-cli が起動したヘッドレスの sidecar）が使用中なら終了コード 4 で終わります。1 つのライブラリを扱う sidecar は 1 つだけで、ウィンドウの sidecar はヘッドレスの sidecar から引き継げますが、ウィンドウどうしでは引き継ぎません（終了コード 4 のとき、アプリは「このライブラリは別の Papeer が使用中です」と表示して終わります）。

## キーボードショートカット

| キー | 操作 |
| --- | --- |
| `/` | 資料の検索欄へ移動 |
| `↑` / `↓`、`Home` / `End`、`→` / `←`（資料の一覧） | 行の移動、フォルダーを開く・閉じる |
| `Enter` / `Space`（資料の一覧） | 資料を開く・フォルダーを選ぶ / 資料を選ぶ |
| `Ctrl+F` | 開いている PDF の本文検索（`Enter` / `Shift+Enter` で次・前の結果） |
| `Ctrl+G` | ページ番号を指定して移動 |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | 拡大・縮小・元の倍率 |
| `←` / `→` | 前後のページへ移動 |
| `PageDown` / `Space`、`PageUp` / `Shift+Space` | 1 画面ずつ移動し、ページの末尾・先頭では次・前のページへ |
| `Home` / `End` | 最初・最後のページへ移動 |
| `Alt+←` / `Alt+→` | PDF 内リンク・目次・本文検索で移動する前の場所に戻る・進む |
| `Ctrl+Z` / `Ctrl+Y`（書き込み中） | 元に戻す・やり直し |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` / `Ctrl+A`、`Delete`（書き込みの選択） | コピー・切り取り・貼り付け・すべて選択、削除 |
| `Esc` | 選択の解除、開いているものを閉じる、集中表示を抜ける |

タッチ画面では、PDF上を1本指で横に滑らせて離すと前後のページへ移動します（左へ滑らせると次、右へ滑らせると前）。拡大中はページ内の移動を優先し、左右の端から外向きに滑らせるとページを切り替えます。2本指のピンチで連続的に拡大・縮小できます。2本指の中点を基準に拡大し、倍率は原文と日本語訳で連動します。

タッチパッドでは、PDF上で横スライドすると前後のページへ移動できます。拡大中は横スクロールを優先し、左右の端に着いてからもう一度外向きにスライドするとページを切り替えます。1回のスライドで移動するのは1ページです。

macOS では `Ctrl` の代わりに `⌘` を使います（表示も `⌘` になります）。ほかに次のキーが Mac の慣習に合わせて違います。

- 移動する前の場所に戻る・進むは `⌘[` / `⌘]`（`⌥←` / `⌥→` も使えます）
- 削除は `delete`（`⌫`）キー
- タッチパッドのピンチで拡大・縮小

## ライセンス

Papeer のコードは AGPL-3.0-or-later で提供します。ライセンス本文は [LICENSE](LICENSE) です。

同梱の源ノ明朝・源ノ角ゴシックは SIL Open Font License 1.1 です。出典は [papeer/assets/fonts/README.md](papeer/assets/fonts/README.md) を参照してください。PyMuPDF は AGPL または商用ライセンスで提供されています。その他の依存ライブラリはそれぞれのライセンスに従います。依存ごとのライセンスは[ライセンス台帳](docs/dependency-license-inventory.json)（「依存ライブラリ」を参照）にまとめています。

### 旧名称との互換性

環境変数は `PAPEER_*` を優先し、未設定なら旧 `PAPERDESK_*` も受け付けます。インストール済みアプリと WebView のデータを引き継ぐため、Tauri の内部識別子 `local.paperdesk` は維持しています。ソースのルートディレクトリ名は変更不要です。
