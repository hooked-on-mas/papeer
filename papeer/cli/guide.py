"""The guide `papeer-cli guide` prints for AI agents: the same text as docs/cli.md (tests/test_cli.py checks it).

Held as a string so that the installed papeer-cli, which has no docs folder, can print it.
"""

GUIDE = r"""# papeer-cli の使い方

Papeer のライブラリ（論文の PDF と、そのノート・要約）をコマンドラインから操作します。AI エージェント（Claude Code など）が、ウィンドウを開かずに論文の取り込み・翻訳・要約・整理・ノート編集をするための道具です。

- Papeer のウィンドウが開いていれば、そのウィンドウの sidecar につなぎます。閉じていれば、ウィンドウなしの sidecar を自動で起動してつなぎます（何も依頼がなければ約 10 秒で自分で終了します。AI のジョブや Google ドライブの送信中は終了しません）。
- インストール版は `papeer-cli`（`papeer-cli setup-path` でターミナルから呼べるようになります）。ソースの開発環境は `just cli <コマンド>` で、開発用のデータ（`%LOCALAPPDATA%\PapeerDev`）を使います。**インストール版のデータは、利用者に頼まれた作業以外では変更しないでください。**
- 場所を変えるには `--home DIR`（環境変数 `PAPEER_HOME` と同じ）。接続先を直接決めるには `--url` と `--token`。

## エージェント向けの約束

- `--json`（または環境変数 `PAPEER_CLI_JSON=1`）を付けると、標準出力は JSON 1 つだけです。使い方の誤りやエラーのときも同じです。
  - 成功: `{"ok": true, "data": …, "sync": {"state": "none|pending|uploaded", "pending": 0}, "warnings": []}`
  - 失敗: `{"ok": false, "error": {"code": "…", "message": "…", "hint": "…", "details": {…}}}`（`hint`・`details` は無ければ null）
- 進捗・警告・案内は標準エラー出力に 1 行ずつ（色なし）です。キーとエラーコードは英語で固定、メッセージは日本語です。`--json` なしの出力は表と素の文字です。
- `--json` の出力は、Windows のコンソールのコードページが UTF-8 でなければ、日本語を `\uXXXX` の形で書きます（JSON として読めば同じ文字です）。`--json` なしの出力を PowerShell で読むときは、先に `[Console]::OutputEncoding = [Text.Encoding]::UTF8` を実行してください。
- `warnings` と `sync` は読み捨てないでください。`sync.state` が `pending` なら、Google ドライブへの送信待ちが残っています（終了コード 6 は、保存したのに送信が終わらなかったとき）。
- ID: 資料・フォルダー・ライブラリ・注釈・削除記録はすべて UUID で、出力は常に完全な ID です。入力は完全な ID か、読み出し系（`ls` `show` `text` `annotations` `note show` `summary` `search` と `--library`）だけは 8 文字以上の一意な先頭部分でも構いません。書き込み系は完全な ID（フォルダーはパスでも）。
- `--library ID|題名`: ライブラリが 1 つならそれ、複数なら設定の既定のライブラリ。決まらないときは終了コード 2（`library-required`）で一覧を返します。
- ページ番号は、ウィンドウで見える文書の位置（1 から）です。`--pages 1-3,7` のように書きます。
- 同じ指示をやり直しても安全にしてあります: `add` は同じ中身の PDF を追加せず既存の ID を返し、`translate`・`summarize` はライブラリに結果があれば AI を呼びません（作り直すには `--replace`）。`note edit` は版が合うときだけ書きます。

| 終了コード | 意味 | エラーコード |
|---|---|---|
| 0 | 成功 | |
| 1 | その他の失敗 | `internal` |
| 2 | 使い方の誤り・ID があいまい・ライブラリ未指定 | `usage` `ambiguous-id` `library-required` |
| 3 | sidecar につなげない（`--no-spawn` など） | `no-sidecar` |
| 4 | 見つからない | `not-found` |
| 5 | 競合（版が違う・競合が未解決・訳文の置き換えで訳文や書き込みが失われる） | `conflict` `conflict-unresolved` `translation-would-lose` |
| 6 | 保存したが、Google ドライブへの送信（同期）が終わらなかった。結果は `ok: true`（保存は済んでいる） | `sync-incomplete` |
| 7 | AI が未設定・失敗 | `ai-not-configured` `ai-failed` |
| 8 | Google ドライブにつなげない・ライブラリに書けない（書き込みなら何も保存していない） | `drive-unavailable` `drive-login-required` |
| 130 | 中断（Ctrl+C） | `interrupted` |

## 共通のオプション

`--json` `--library ID|題名` `--home DIR` `--no-spawn`（sidecar を起動しない。なければ終了コード 3） `--idle 秒`（起動した sidecar が何もなければ終了するまで。既定 10） `--url` `--token` `--quiet`（進捗と補足を出さない） `--no-resume`（AI のジョブ中に sidecar が引き継がれても、やり直さず失敗にする）。コマンドの前でも後ろでも指定できます。

## コマンド

`data` は `--json` のときの中身です。

| コマンド | 主な引数 | data |
|---|---|---|
| `status` | | `{sidecar:{launcher, version, home, pid, port, idleExit}, libraries:[{id, title, storage, items, pendingUploads, conflicts}], jobs}` |
| `library list` | | `[{id, title, storage: local\|google-drive, default}]` |
| `ls [FOLDER]` | `--kind pdf\|markdown\|notebook\|attachment` `--all`（下のフォルダーも） `--owner ID`（付属するノート・要約・添付） `--tag T`（何度か指定すると、すべて付いたもの）か `--untagged`（どちらも下のフォルダーまで探す） | `[{id, kind, title, folder:{id,path}, ownerId, tags, read, bibliography:{author,year,venue,doi,arxiv_id}, pageCount, translatedPages, summaryId}]` |
| `folders` | | `[{id, path, parentId, items}]` |
| `show ID` | | `ls` の行＋ `children` `links` `annotationCounts` `translatedPageNumbers` |
| `text ID` | `--pages 1-3` `--side original\|translation` | `{pages:[{page, text}]}`（訳のないページの text は null） |
| `annotations ID` | `--pages` `--kind sticky\|highlight\|text\|pen\|line\|arrow\|rect\|ellipse` | `[{id, kind, side, page, text, quote, color}]` |
| `note show ID` | `--export-images DIR` | `{id, title, version, content, images}`（`content` の画像は `papeer://resource/…` のまま。書き出すと `images[].file`） |
| `summary ID` | `--export-images DIR` | PDF の要約ノートの `note show`（なければ終了コード 4） |
| `search QUERY…` | `--fulltext`（PDF の本文も） `--kind` `--limit`（既定 50） | `[{id, kind, title, where: title\|tag\|bibliography\|folder\|markdown\|annotation\|pdf, page, snippet}]` |
| `add PATH…` | `--folder F`（なければ作る） `--title T`（1 件のとき） `-r`（フォルダーの中の PDF を全部） | `[{path, id, title, status: added\|exists}]` |
| `translate-file 原文.pdf -o 訳文.pdf` | `--model` `--effort` | `{output, translatedPages, smallTextPages}`（全ページを処理して別ファイルに保存。文字の小さい箇所があるページ番号も返す） |
| `translate ID` | `--pages` `--model` `--effort` `--no-wait` `--replace` | `{id, translatedPages, registered}`（`--no-wait` では `jobId` も） |
| `summarize ID` | `--pages` または `--full` `--model` `--effort` `--no-wait` `--replace` | `{id, noteId, status: created\|exists}`（`--no-wait` では `jobId` と `status: started`） |
| `note create` | `--title T` `--owner ID`（資料の付属ノートに） `--folder F` `--file F` または `--stdin` | `{id, version}` |
| `note edit ID` | `--expect-version V`（必須） `--file F` または `--stdin` `--allow-empty` | `{id, version}` |
| `note append ID` | `--file F` または `--stdin` | `{id, version}` |
| `rename ID 題名` | 資料・フォルダー共通（フォルダーはパスでも） | `{id, title}` |
| `mv ID… --to FOLDER` | `/` は一番上 | `{moved:[id]}` |
| `tag list` | | `[{tag, items}]`（多い順） |
| `tag add ID…` `tag remove ID…` `tag set ID…` | `--tag T`（何度でも） `--dry-run`。`set` は置き換え | `{changes:[{id, title, before, after}], revert}` |
| `tag rename 今の名前 新しい名前` | `--dry-run`。付いているすべての資料で変える。今あるタグの名前にすると 1 つにまとまる | 同上 |
| `biblio set ID` | `--author`（筆頭著者） `--year` `--venue` `--doi` `--arxiv`（指定した項目だけ。`""` で消す） `--dry-run` | 同上 |
| `apply` | `--file F` または `--stdin`（変更の JSON） `--dry-run` | 同上 |
| `folder create PATH` | `親/子`。なければ順に作る | `{id, path}` |
| `folder move ID --to PARENT` | `--dry-run` | `{id, path}` |
| `folder delete ID` | `--dry-run`（中身は 1 つ上へ移る） | `{id, path, parent, folders, items}` |
| `delete ID…` | `--dry-run` `--force`（20 件を超えるとき） | `{deletionId, items:[{id, title, kind}]}` |
| `restore DELETION_ID` | | `{restored:[id]}` |
| `sync` | `--timeout 秒`（既定 600） `--pull-only`（受け取るだけで送らない） | `{libraries:[{id, title, pulled, uploaded, pending, complete}]}` |
| `job list` `job show ID` `job wait ID` `job cancel ID` | | ジョブ（`job_id kind status message done total running paper_id result error`） |
| `server stop` | ウィンドウなしの sidecar を止める（ウィンドウのものは止めない） | `{running, stopped, pid}` |
| `setup-path` | `--remove` | |
| `guide` | | `{guide}`（この文書） |

`add` は、指定のファイルが 1 つでも読めない・壊れているときは何も追加しません。

書き込みのコマンド（`add` `translate` `summarize` `note create` `note edit` `note append` `rename` `mv` `tag add` `tag remove` `tag set` `tag rename` `biblio set` `apply` `folder create` `folder move` `folder delete` `delete` `restore`）は `--sync` を受け付けます（下の「Google ドライブのライブラリ」）。

ファイルは、CLI がパスを渡して sidecar が直接読みます（同じ PC の同じ利用者）。`--file` は相対パスでも構いません。`--stdin` は UTF-8 の本文を標準入力から読みます（Windows PowerShell 5.1 のパイプは UTF-8 にならないので、`--file` を使ってください）。画像は `![](fig.png)` のようにローカルのファイルを書くと、ライブラリの画像として取り込まれます（`--file` のあるフォルダー、`--stdin` なら今のフォルダーから）。

## 翻訳と要約

- `papeer-cli translate-file paper.pdf -o paper-ja.pdf` で、ライブラリに登録せずに訳文を確認できます。保存先は既存のフォルダーにある未使用の PDF 名を指定します。同じ原文の AI 作業キャッシュは更新され、再利用できる段落の訳はそのまま使います。新しく翻訳する本文は設定済みの AI 接続先へ送ります。普段のキャッシュも分けたい場合は `--home` で AI 設定済みの別フォルダーを指定してください。
- `translate`・`summarize` は、AI のジョブが終わるまで待ちます（進捗は標準エラー出力。Ctrl+C でジョブを中止）。始める前にライブラリを見て、指定のページすべてに訳文がある（`--replace` がない）・要約ノートがある場合は、AI を呼ばずに終わります（`translate` は `registered: false`、`summarize` は `status: exists`）。訳した段落は保存されていて、同じモデルなら `--replace` を付けても AI を呼ばずにそれを使います。訳し直させるには `--replace` と一緒に別の `--model` を指定します（`--effort` だけを変えても訳し直しません）。
- 要約ノートがある PDF の `summarize` は、`--pages` などを指定しても作り直さず `status: exists` で終わります。別のページや設定で作り直すには `--replace` を付けます。AI を呼んで作り直し、新しい要約ノートを保存して、それがこの PDF の要約になります。前の要約ノートは削除され、結果の `deletionId` を `restore` に渡すと戻せます。`--no-wait` とは一緒に指定できません。
- 要約ノートを削除した後の `summarize`（`--replace` なし）は、前に作った結果があれば AI を呼ばずにそれを登録し直します（`--pages`・`--full` は使いません）。
- 30 ページ以上の PDF の要約は、`--pages` か `--full` が要ります（なければ終了コード 2）。`--pages` の番号は文書の位置です。
- 時間がかかるときは `--no-wait` でジョブ ID を受け取り、`job wait ID` で待ち（失敗なら終了コード 7）、そのあと**同じ `translate`／`summarize` をもう一度**実行してください。できあがった結果を AI を呼ばずに登録します。やり直しても安全です。
- ウィンドウなしの sidecar はジョブが終わると約 10 秒で終了するので、そのあとの `job wait` は終了コード 3（`no-sidecar`）になります。ジョブはもう終わっているので、同じ `translate`／`summarize` をもう一度実行して結果を反映してください。
- 今の訳文のページに書き込みがある、または今は訳文のあるページが新しい訳で訳文を失う場合は、登録せず終了コード 5（`translation-would-lose`。`details` に `lostPages` と `annotations`）。置き換えてよいときだけ `--replace` を付けて、同じコマンドをもう一度実行してください（直後なら、アプリの「元に戻す」で戻せます）。
- 同じ PDF のジョブがすでに動いていると終了コード 5（`details.jobId`）。`job wait` で待ってからやり直します。
- AI の接続先が使えない（コマンドが見つからない・モデル名がない）と、ジョブを始める前に終了コード 7（`ai-not-configured`）。設定はアプリの設定画面で行います。
- `--model`・`--effort` はその回だけの指定です。

## ノートの編集

- `note show ID` が返す `version` を `note edit --expect-version` に渡します。読んだ後にノートが変わっていれば何も書かず終了コード 5（`details.currentVersions`）。読み直してからやり直してください。
- 読んだ本文を直して書き戻すときは、`note show ID --json` の `data.content` を使います（`--json` なしの `note show` は題名・ID・版の行も出力します）。
- 本文が空（空白だけも）の `note edit` は、何も書かず終了コード 2 です。本文を消すときは `--allow-empty` を付けます。
- ノートに足すだけなら `note append`（末尾に空行を挟んで足します）。ノートの競合がすでにあると終了コード 5（`conflict-unresolved`）。アプリで直してもらってください。

## タグ・書誌・まとめての変更

- 何件も変えるときは、1 件ずつではなく `apply` で 1 回にまとめてください（大きなライブラリでは、コマンド 1 回に数秒かかります）。タグのない資料は `ls --untagged --kind pdf`、今のタグの一覧は `tag list` で分かります。似たタグを増やさないよう、先に `tag list` を見てください。
- `apply` に渡すのは、資料ごとの変更の配列です。`id` のほかは、変えるものだけを書きます。

```json
[
  {"id": "（完全な ID）", "addTags": ["強化学習"], "removeTags": ["TOREAD"]},
  {"id": "（完全な ID）", "tags": ["数理最適化"], "bibliography": {"author": "Ada Lovelace", "year": "2024"}, "folder": "ショベル/掘削計画"}
]
```

- `tags` は置き換え（`[]` ですべて外す）で、`addTags`・`removeTags` とは一緒に使えません。`bibliography` は書いた項目だけが変わり、`null` か `""` で消えます。`folder` は今あるフォルダーのパスか ID です（`/` は一番上。なければ先に `folder create`）。
- 書誌は PDF の資料だけに付けられます。年は 4 桁、DOI と arXiv ID は URL のままでも構いません（保存するときに ID だけにします）。
- 1 件でも問題があれば何も保存せず、`details.errors` に問題のある変更をすべて（`entry` は何件目か。1 件につき最初の問題）返します。
- まず `--dry-run` で `changes` の `before` と `after` を確かめ、件数が多いときは利用者にも見せてください。
- **元に戻すには、`--json` で返ってきた `revert` の配列をファイルに保存して `apply --file` に渡します**（`--dry-run` の `revert` も同じ内容です。タグは変更前の一覧に置き換わり、フォルダーの中の並び順は戻りません）。複数の資料の書誌、別々のフォルダーへの移動、種類の違う変更をまとめた `apply` は、アプリの「元に戻す」では戻せず、それより前の操作にもさかのぼれなくなります。

## 削除と復元

- `delete` はすぐ戻せる削除です（`restore DELETION_ID`）。資料に付属するノート・要約・添付も一緒に削除されます。まず `--dry-run` で対象を確かめると確実です。`deletionId` は控えてください。
- 書き込み系は完全な ID だけを受け付けます。

## してはいけないこと

- **利用者がウィンドウで開いている PDF は翻訳・要約しない。開いているノートは編集しない。** ウィンドウの保存と分岐して、競合が出ます。
- ローカルのライブラリをウィンドウで開いている間の CLI の変更は、ウィンドウを開き直すまで一覧に出ません。
- 利用者に頼まれていない削除・改名・移動をしない。`status` に競合（`conflicts`）が出たら、直さず利用者に知らせてください。

## Google ドライブのライブラリ

読み出しは、ウィンドウがなくてもオフラインでもできます（手元に受け取ってある分を読みます）。

- 書き込みは、ウィンドウがそのライブラリを開いていればウィンドウの接続を借り、開いていなければ（CLI が起動したウィンドウなしの sidecar が）保存済みの Google ログインで自分でつなぎます。ログインがない・期限切れ・オフラインのときは何も保存せず終了コード 8（`drive-login-required` `drive-unavailable`。`hint` に直し方）。ウィンドウが開いている間は、ウィンドウが開いていない別の Google ドライブのライブラリには書けません（つなぎ直すとウィンドウの接続を切ってしまうため。同じく終了コード 8）。
- 書く前に必ず、他の端末の変更を一度受け取ります。これで、別の端末が変えたあとに書いても履歴が枝分かれしません。受け取れない・大きなライブラリで受け取りが終わらないときは、何も書かず終了コード 8。`sync --pull-only` で受け取ってから、やり直してください。
- 書いたあとの送信は、ウィンドウなしの sidecar ではバックグラウンドのジョブ（最長 10 分。動いている間は sidecar は終了しません）が行い、ウィンドウがあればウィンドウが数秒ごとに送ります。`sync.pending` が送信待ちの件数で、`sync.state` が `uploaded` なら送信済みです。
- 送信が終わるまで待つには、書き込みのコマンドに `--sync`（最長 600 秒）を付けます。終わらなければ終了コード 6（`sync-incomplete`）で、結果は `ok: true`（保存はされています）。`warnings` に残りの件数が出ます。同じコマンドをもう一度実行すると続きから送ります。
- `sync` は、Google ドライブのライブラリ全部（`--library` で 1 つだけ）を、受け取ってから送る形で終わるまで同期します（待つのは `--timeout` 秒、既定 600）。`--pull-only` は受け取るだけで、何も送りません。終わらなければ終了コード 6。ウィンドウが別のライブラリを開いているなどで接続できないライブラリは、警告を付けて飛ばします（どれも同期できなければ終了コード 8）。この PC のライブラリは対象外です。

## 保守

- `maint verify`: データベース（`PRAGMA integrity_check`）と、すべての資料ファイル（有無・大きさ・SHA-256）を確かめます。問題があれば終了コード 1。
- `maint gc [--dry-run] [--min-age-seconds SEC]`: どの資料からも参照されず、指定秒数（既定 86400 秒 = 1日）より古いファイルだけを消します。
- `maint copy-library --from A --to B [--take-pc-version] [--sync] [--timeout SEC]`: ライブラリ A の現在の内容（フォルダー・資料・リンク・注釈・訳文・書誌・タグ・画像）をライブラリ B へ写して確かめます（削除済みと取り消し履歴は除きます。同じコマンドの再実行で続きから写せます）。複数の版がある資料があると、一覧を出して何も書かず終了コード 5（`conflict-unresolved`）です。`--take-pc-version` を付けると、PC で未送信の版が1つだけの資料はその版を写し、結果の `pcVersionDocuments`（id・題名）で知らせます。どの版がこの PC のものか決められない資料が残る場合は止まるので、複製元で版を選んでから実行します。使わなかった版は複製元に残ります（切り替え前に PC が受け取っていた版はバックアップにもあります）。再実行にも同じオプションを付けます。利用者に一覧を見せて了解を得てから付けてください。
- `maint forget-library LIBRARY --confirm-title TITLE`: 指定したライブラリの記録だけをこの PC のデータベースから外します（確認のため題名の完全一致が必要。不要になったファイルは `maint gc` で消します）。
"""
