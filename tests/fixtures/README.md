# Test fixture provenance

On 2026-10-18, the repository owner confirmed that the existing `sample.pdf` is
their own work and may be publicly distributed. The original two-page synthetic
test document is retained. It uses the PDF standard Helvetica font by reference,
without embedding a downloaded font file. No replacement fixture is needed.

OCR fixture images in `ocr/` are synthetic (made for these tests, not taken from a publication).
Other JSON fixtures contain test cases maintained in the repository.

## PC・Web編集契約の共通fixture

`shared-edits.json`はTypeScriptとPythonの同じdomain/保存試験で使います。`shared-coordinate-pages.pdf`のSHA-256と実際のページ寸法、PDF・ノート・Markdown・添付の作成bundleも含みます。この小さなPDFは原点の異なるCropBox、全4方向のRotate、UserUnitと小数のboxを含む決定的なfixtureです。実ユーザーの資料は使いません。

再生成は`uv run python tools/build_edit_fixtures.py`、型と構造validatorの再生成は`python tools/generate_edit_contracts.py`です。ブラウザ側はPDF.js、Python側はPyMuPDFで背景の寸法を独立に解析し、検証済みの公開元metadataを保持します。

`checkpoint`には初期root、完全batch、親待ちの枝、作成bundleと履歴を含め、SQLiteと実IndexedDBの初回取込・再起動・途中失敗の共通corpusにしています。

`translation`は原文3pageと、物理page4/5を参照する別IDの訳文2pageを持ちます。原文2の対応は欠落のままとし、訳文への描画・訳文差替え・旧編集の後着を同じ文書DAGで検証します。TypeScriptの共通履歴が生成するUndo/Redo batchもPythonの実SQLiteへ受け入れる試験を行います。

`intents`には送信前・送信した可能性あり・Undo待ち・逆batch固定の4段階を持たせます。同じcorpusをCAS/単調な更新の規則、native abort・再起動・実HTTP応答消失の回復試験に使います。

`editRecords`は通常編集・Undo・Redoの完全な転送記録です。履歴actionを含む同じcorpusをTS・Python・実IndexedDB/APIへ逆順でも渡し、親待ちからの復元・native abort・再起動を検証します。checkpointなしの通常同期でも文書履歴が復元できることを確認します。

`datasetManifest`はscope・固定checkpointの内容digest・全依存resourceを結び付ける完成manifestです。TypeScript/Python/実IndexedDB/APIで同じ内容を取り込み、取込markerの最後の書込で失敗しても本文・項目・履歴・receiptが残らないことを確認します。`contentHashes`はJSONの表記差へ依存しない照合用encodingのcorpusです。binary64の上下限・小数・±0・Unicode key順序・型境界を含めます。実ユーザーのデータを変換するfixtureではありません。

`datasetControls`は初回有効化と、別epochへの切替/rollbackのcontrol recordです。prepared/published/activated/rolled-backとactive pointer・epoch履歴・固定planの同じcorpusをTSとPythonへ渡します。native abort時にpointerだけ、またはoutboxだけが切り替わらないこと、再起動と応答消失後に同じplanを再開できることを確認します。

`shared-migration-ids.json`は一回変換の安定IDの固定golden値です。Pythonのversion付きcontent codecで計算したhashを、TypeScriptのconverterでも照合します。IDはlibrary・種類・source key配列から作る独自UUIDv8で、UUIDv5として扱いません。原文/訳文、Unicode、区切り文字の曖昧性を含み、run ID・epoch・列挙順に依存しません。通常のfixture再生成では書き換えず、ID規則の変更が必要な場合に意図的に更新します。

`shared-edits.json`の`annotations`は、付箋・本文highlightの共通契約です。文字offsetが既知/未索引の場合、分類/コメント/引用、未知の日時/色、UTC日付境界と最大6桁の秒小数、壊れたrange/quad/metadata/ID/色を含みます。TypeScriptとPythonで同じvalid/invalid値を検証します。

`legacyMigrationHolds`は起動admission recordのTS/Python共通corpusです。UUID/newline、versionのboolean/別値、欠落field、不明なautoReleaseを両言語で同じく拒否します。実UI試験は両本番entryを使い、recordの確認前に旧composition/storeをimportしないこと、元のlocalStorageとsession grantが変わらないこと、IDB v1 artifactの保持・hold追加abort/reload/競合を検証します。recordがあることを、起動済みwriterの停止完了や全領域移行の証跡にはしません。
