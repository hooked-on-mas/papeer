"""papeer-cli: argument parsing, the connection, and the exit code.

The commands, their --json shapes and the exit codes are those of docs/restructure-cli.md §4 (the user's
text of them is papeer/cli/guide.py).

`main` takes what a test replaces: `transport` (a papeer.cli.client.Transport used as the connection, so
nothing is looked up or started), `connector` (to test finding, starting and reconnecting) and `out`.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import math
import os
from pathlib import Path
import sys
from typing import Any, Iterator, NoReturn, Sequence

from papeer.cli import commands
from papeer.cli.client import CliError, Session, Target, Transport
from papeer.cli.connect import DEFAULT_IDLE, Connector, Options
from papeer.cli.output import Output
from papeer.infra.paths import app_env

PROG = "papeer-cli"
EXIT_USAGE = 2
# The variables --home stands in for: PAPEER_HOME, and the ones that would move the library out of it.
_HOME_VARIABLES = ("PAPEER_HOME",)

_TRANSLATED_ERRORS = (
    ("the following arguments are required: ", "必須の引数がありません: "),
    ("unrecognized arguments: ", "認識できない引数があります: "),
    ("expected one argument", "値を 1 つ指定してください"),
    ("expected at least one argument", "値を 1 つ以上指定してください"),
    ("one of the arguments ", "次のどれかが必要です: "),
    (" is required", ""),
    ("not allowed with argument", "一緒に指定できない引数:"),
)


class UsageError(Exception):
    """What argparse refused: the message, and the usage line of the parser that did."""

    def __init__(self, prog: str, usage: str, message: str) -> None:
        super().__init__(message)
        self.prog, self.usage, self.message = prog, usage, message


class _Formatter(argparse.HelpFormatter):
    def add_usage(self, usage: Any, actions: Any, groups: Any, prefix: str | None = None) -> None:
        super().add_usage(usage, actions, groups, prefix if prefix is not None else "使い方: ")


class _Parser(argparse.ArgumentParser):
    """argparse with Japanese headings, whose usage errors main() reports (as JSON too)."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        kwargs.setdefault("formatter_class", _Formatter)
        kwargs["add_help"] = False
        super().__init__(*args, **kwargs)
        self._positionals.title = "引数"
        self._optionals.title = "オプション"
        self.add_argument("-h", "--help", action="help", default=argparse.SUPPRESS, help="このヘルプを表示して終了します")

    def error(self, message: str) -> NoReturn:
        for english, japanese in _TRANSLATED_ERRORS:
            message = message.replace(english, japanese)
        raise UsageError(self.prog, self.format_usage(), message)


def _global_options(parser: argparse.ArgumentParser, *, subcommand: bool) -> None:
    """The options every command takes, before or after its name. On a subcommand parser they have no
    default, so that giving them in one place does not undo giving them in the other."""
    def default(value: Any) -> Any:
        return argparse.SUPPRESS if subcommand else value

    group = parser.add_argument_group("共通のオプション")
    group.add_argument("--json", action="store_true", default=default(False),
                       help="結果を JSON 1 つで標準出力に出します（環境変数 PAPEER_CLI_JSON=1 でも同じ）")
    group.add_argument("--library", metavar="ID|題名", default=default(None), help="対象のライブラリ")
    group.add_argument("--quiet", action="store_true", default=default(False), help="進捗と補足のメッセージを出しません")
    group.add_argument("--home", metavar="DIR", default=default(None),
                       help="Papeer のフォルダーを置く場所（環境変数 PAPEER_HOME と同じ）")
    group.add_argument("--no-spawn", action="store_true", default=default(False),
                       help="Papeer が起動していなくても、ウィンドウなしの sidecar を起動しません（終了コード 3）")
    group.add_argument("--no-resume", action="store_true", default=default(False),
                       help="sidecar が終了・引き継ぎされても、AI の処理をやり直さずに失敗として終わります")
    group.add_argument("--idle", type=float, metavar="SEC", default=default(DEFAULT_IDLE),
                       help=f"起動した sidecar が、何もなければ終了するまでの秒数（既定 {DEFAULT_IDLE:g}）")
    group.add_argument("--url", metavar="URL", default=default(None),
                       help="接続先の sidecar の URL（環境変数 PAPEER_CLI_URL。--token か PAPEER_TOKEN とともに）")
    group.add_argument("--token", metavar="TOKEN", default=default(None), help="接続先の認証トークン（環境変数 PAPEER_TOKEN）")


def build_parser() -> argparse.ArgumentParser:
    parser = _Parser(
        prog=PROG,
        description="Papeer のライブラリをコマンドラインから操作します。Papeer のウィンドウが開いていればそこへ、"
                    "なければウィンドウなしの sidecar を自動で起動して接続します（何もしなければ自分で終了します）。",
        epilog="詳しい使い方は guide。終了コード: 0 成功 / 1 失敗 / 2 使い方の誤り / 3 接続できない / 4 見つからない / "
               "5 競合 / 6 保存したが送信が終わらない / 7 AI / 8 Google ドライブに書けない / 130 中断")
    _global_options(parser, subcommand=False)
    sub = parser.add_subparsers(dest="command", metavar="コマンド", parser_class=_Parser)

    def command(parent: Any, name: str, handler: Any, help_text: str, *, writes: bool = False) -> argparse.ArgumentParser:
        """`writes`: the command saves to the library, so it takes --sync (wait until it is sent to Google ドライブ)."""
        child = parent.add_parser(name, help=help_text, description=help_text)
        if handler is not None:
            child.set_defaults(handler=handler)
        _global_options(child, subcommand=True)
        if writes:
            child.add_argument("--sync", action="store_true",
                               help="Google ドライブのライブラリなら、書いた後に送信が終わるまで待ちます（最大 600 秒。"
                                    "終わらなければ終了コード 6。保存はされています）")
        return child

    def group(name: str, help_text: str) -> Any:
        return command(sub, name, None, help_text).add_subparsers(
            dest=f"{name}_command", metavar="操作", required=True, parser_class=_Parser)

    def item(child: argparse.ArgumentParser, help_text: str = "資料の ID") -> None:
        child.add_argument("id", metavar="ID", help=help_text)

    def note_text(child: argparse.ArgumentParser) -> None:
        source = child.add_mutually_exclusive_group(required=True)
        source.add_argument("--file", metavar="F", help="本文の Markdown ファイル（画像はそのフォルダーから）")
        source.add_argument("--stdin", action="store_true", help="本文を標準入力から読みます（UTF-8）")

    def dry_run(child: argparse.ArgumentParser) -> None:
        child.add_argument("--dry-run", action="store_true", help="何も変えずに、対象だけを表示します")

    def model_options(child: argparse.ArgumentParser) -> None:
        child.add_argument("--model", metavar="M", help="この回だけ使うモデル")
        child.add_argument("--effort", metavar="E", help="この回だけ使う推論の強さ")

    def ai_options(child: argparse.ArgumentParser) -> None:
        model_options(child)
        child.add_argument("--no-wait", action="store_true",
                           help="ジョブ ID を返してすぐ終わります（job wait の後に同じコマンドを実行すると反映します）")

    command(sub, "status", commands.cmd_status, "接続先、ライブラリ、実行中のジョブを表示します")
    library = group("library", "ライブラリを操作します")
    command(library, "list", commands.cmd_library_list, "ライブラリの一覧")

    child = command(sub, "ls", commands.cmd_ls, "資料の一覧（指定がなければ一番上のフォルダー）")
    child.add_argument("folder", metavar="FOLDER", nargs="?", help="フォルダー（パスか ID）")
    child.add_argument("--kind", metavar="種類", help="pdf / markdown / notebook / attachment")
    child.add_argument("--all", action="store_true", help="下のフォルダーの資料も表示します")
    child.add_argument("--owner", metavar="ID", help="この資料に付属するノート・要約・添付")
    tagged = child.add_mutually_exclusive_group()
    tagged.add_argument("--tag", metavar="T", action="append", default=[],
                        help="このタグの付いた資料（下のフォルダーも。何度か指定すると、すべて付いたもの）")
    tagged.add_argument("--untagged", action="store_true", help="タグのない資料（下のフォルダーも）")

    command(sub, "folders", commands.cmd_folders, "フォルダーの一覧")
    item(command(sub, "show", commands.cmd_show, "資料の詳しい情報"))

    child = command(sub, "text", commands.cmd_text, "PDF か手書きノートの本文")
    item(child)
    child.add_argument("--pages", metavar="P", help="ページ（例: 1-3,7）")
    child.add_argument("--side", choices=("original", "translation"), default="original", help="原文か訳文")

    child = command(sub, "annotations", commands.cmd_annotations, "書き込み（付箋・ハイライト・ペンなど）")
    item(child)
    child.add_argument("--pages", metavar="P", help="ページ（例: 1-3,7）")
    child.add_argument("--kind", metavar="種類", help="sticky / highlight / text / pen / line / arrow / rect / ellipse")

    note = group("note", "ノートを読み書きします")
    child = command(note, "show", commands.cmd_note_show, "ノートの本文と版")
    item(child, "ノートの ID")
    child.add_argument("--export-images", metavar="DIR", help="本文の画像をこのフォルダーに書き出します")
    child = command(note, "create", commands.cmd_note_create, "ノートを作ります", writes=True)
    child.add_argument("--title", metavar="題名", required=True)
    child.add_argument("--owner", metavar="ID", help="この資料の付属ノートにします")
    child.add_argument("--folder", metavar="F", help="置くフォルダー（パスか ID。指定がなければ一番上）")
    note_text(child)
    child = command(note, "edit", commands.cmd_note_edit, "ノートの本文を置き換えます", writes=True)
    item(child, "ノートの ID")
    child.add_argument("--expect-version", metavar="V", required=True, help="note show が返した版")
    note_text(child)
    child.add_argument("--allow-empty", action="store_true", help="本文が空でも置き換えます（ノートの本文を消します）")
    child = command(note, "append", commands.cmd_note_append, "ノートの末尾に書き足します", writes=True)
    item(child, "ノートの ID")
    note_text(child)

    child = command(sub, "summary", commands.cmd_summary, "PDF の要約ノート")
    item(child)
    child.add_argument("--export-images", metavar="DIR", help="本文の画像をこのフォルダーに書き出します")

    child = command(sub, "search", commands.cmd_search, "資料を探します")
    child.add_argument("query", metavar="QUERY", nargs="+", help="探す語（すべて含むもの）")
    child.add_argument("--fulltext", action="store_true", help="PDF の本文も探します")
    child.add_argument("--kind", metavar="種類", help="pdf / markdown / notebook / attachment")
    child.add_argument("--limit", type=int, metavar="N", help="結果の件数の上限")

    child = command(sub, "add", commands.cmd_add, "PDF を追加します（同じ中身があれば追加しません）", writes=True)
    child.add_argument("paths", metavar="PATH", nargs="+", help="PDF（-r ならフォルダーも）")
    child.add_argument("--folder", metavar="F", help="追加先のフォルダー（なければ作ります）")
    child.add_argument("--title", metavar="T", help="題名（追加する PDF が 1 件のとき）")
    child.add_argument("-r", "--recursive", action="store_true", help="フォルダーの中の PDF をすべて追加します")

    child = command(sub, "translate-file", commands.cmd_translate_file, "原文 PDF を翻訳して別ファイルに保存します（ライブラリの登録は変更しません）")
    child.add_argument("source", type=Path, metavar="PDF", help="原文 PDF のパス")
    child.add_argument("-o", "--output", type=Path, required=True, metavar="PDF", help="新しい訳文 PDF の保存先")
    model_options(child)

    child = command(sub, "translate", commands.cmd_translate, "PDF を翻訳してライブラリに反映します", writes=True)
    item(child)
    child.add_argument("--pages", metavar="P", help="ページ（例: 1-3,7。指定がなければ全ページ）")
    ai_options(child)
    child.add_argument("--replace", action="store_true", help="今の訳文や訳文への書き込みがなくなる場合も置き換えます")

    child = command(sub, "summarize", commands.cmd_summarize, "PDF の要約ノートを作ります", writes=True)
    item(child)
    scope = child.add_mutually_exclusive_group()
    scope.add_argument("--pages", metavar="P", help="対象のページ（30 ページ以上の PDF は --pages か --full が必要）")
    scope.add_argument("--full", action="store_true", help="全ページを対象にします")
    ai_options(child)
    child.add_argument("--replace", action="store_true",
                       help="要約を AI に作り直させ、前の要約ノートと入れ替えます（前のものは restore で戻せます。--no-wait とは併用不可）")

    child = command(sub, "rename", commands.cmd_rename, "資料かフォルダーの名前を変えます", writes=True)
    item(child, "資料の ID、フォルダーは ID かパス")
    child.add_argument("title", metavar="題名")
    child = command(sub, "mv", commands.cmd_move, "資料を別のフォルダーへ移します", writes=True)
    child.add_argument("ids", metavar="ID", nargs="+")
    child.add_argument("--to", metavar="FOLDER", required=True, help="移動先（パスか ID。/ は一番上）")

    tag = group("tag", "資料のタグを操作します")
    command(tag, "list", commands.cmd_tag_list, "使っているタグと、付いている資料の件数")
    for name, help_text in (("add", "資料にタグを足します"), ("remove", "資料からタグを外します"),
                            ("set", "資料のタグを、指定したものだけに置き換えます")):
        child = command(tag, name, commands.cmd_tag_edit, help_text, writes=True)
        child.add_argument("ids", metavar="ID", nargs="+")
        child.add_argument("--tag", metavar="T", action="append", required=True, help="タグ（何度でも指定できます）")
        dry_run(child)
    child = command(tag, "rename", commands.cmd_tag_rename, "タグの名前を、付いているすべての資料で変えます（今あるタグの名前にすると 1 つにまとまります）", writes=True)
    child.add_argument("old", metavar="今の名前")
    child.add_argument("new", metavar="新しい名前")
    dry_run(child)

    biblio = group("biblio", "PDF の書誌（著者・年など）を操作します")
    child = command(biblio, "set", commands.cmd_biblio_set, "書誌を書き換えます（指定した項目だけ。\"\" で消します）", writes=True)
    item(child, "PDF の ID")
    child.add_argument("--author", metavar="著者", help="筆頭著者")
    child.add_argument("--year", metavar="年", help="4 桁の数字")
    child.add_argument("--venue", metavar="掲載先", help="雑誌や会議の名前")
    child.add_argument("--doi", metavar="DOI")
    child.add_argument("--arxiv", dest="arxiv_id", metavar="ID", help="arXiv ID")
    dry_run(child)

    child = command(sub, "apply", commands.cmd_apply,
                    "資料ごとに違うタグ・書誌・移動先を、まとめて 1 回で保存します（形は guide）", writes=True)
    source = child.add_mutually_exclusive_group(required=True)
    source.add_argument("--file", metavar="F", help="変更の JSON ファイル（UTF-8）")
    source.add_argument("--stdin", action="store_true", help="変更の JSON を標準入力から読みます（UTF-8）")
    dry_run(child)

    folder = group("folder", "フォルダーを操作します")
    child = command(folder, "create", commands.cmd_folder_create, "フォルダーを作ります", writes=True)
    child.add_argument("path", metavar="PATH", help="親/子 の形。なければ順に作ります")
    child = command(folder, "move", commands.cmd_folder_move, "フォルダーを移します", writes=True)
    item(child, "フォルダーの ID かパス")
    child.add_argument("--to", metavar="PARENT", required=True, help="移動先の親（パスか ID。/ は一番上）")
    dry_run(child)
    child = command(folder, "delete", commands.cmd_folder_delete, "フォルダーを削除します（中身は 1 つ上へ移ります）", writes=True)
    item(child, "フォルダーの ID かパス")
    dry_run(child)

    child = command(sub, "delete", commands.cmd_delete, "資料を削除します（付属ノート・要約・添付も。restore で戻せます）", writes=True)
    child.add_argument("ids", metavar="ID", nargs="+")
    dry_run(child)
    child.add_argument("--force", action="store_true", help="20 件を超える削除を行います")
    child = command(sub, "restore", commands.cmd_restore, "削除した資料を戻します", writes=True)
    child.add_argument("deletion_id", metavar="DELETION_ID")

    child = command(sub, "sync", commands.cmd_sync,
                    "Google ドライブのライブラリを同期します（他の端末の変更を受け取り、未送信の分を送ります）")
    child.add_argument("--timeout", type=float, metavar="SEC", default=commands.SYNC_TIMEOUT,
                       help=f"待つ最長の秒数（既定 {commands.SYNC_TIMEOUT:g}。終わらなければ終了コード 6 で、続きは次の実行で）")
    child.add_argument("--pull-only", action="store_true", help="受け取るだけで、何も送りません")

    job = group("job", "AI のジョブを操作します")
    command(job, "list", commands.cmd_job_list, "実行中のジョブを表示します")
    for name, handler, help_text in (("show", commands.cmd_job_show, "ジョブの状態を表示します"),
                                     ("wait", commands.cmd_job_wait, "ジョブが終わるまで待ちます"),
                                     ("cancel", commands.cmd_job_cancel, "ジョブの中止を依頼します")):
        command(job, name, handler, help_text).add_argument("job_id", metavar="ID")

    server = group("server", "sidecar を操作します")
    command(server, "stop", commands.cmd_server_stop,
            "CLI が起動した sidecar を停止します（ウィンドウのものは止めません）")

    setup = command(sub, "setup-path", commands.cmd_setup_path,
                    "インストールした papeer-cli をターミナルから呼べるようにします（Windows: ユーザーの PATH に追加）")
    setup.add_argument("--remove", action="store_true", help="追加した PATH を削除します（macOS・Linux では削除用のコマンドを表示）")
    command(sub, "guide", commands.cmd_guide, "AI エージェント向けの使い方を表示します")

    maint = group("maint", "ライブラリの保守を行います")
    command(maint, "verify", commands.cmd_maint_verify, "DB と資料ファイルの整合性を確かめます")
    child = command(maint, "gc", commands.cmd_maint_gc, "どの行からも参照されない古い資料ファイルを消します")
    dry_run(child)
    child.add_argument("--min-age-seconds", type=float, metavar="SEC", default=86400.0,
                       help="この秒数より古いファイルだけを消します（既定 86400 = 1日）")
    child = command(maint, "copy-library", commands.cmd_maint_copy_library,
                    "ライブラリの現在の内容を別のライブラリへ複製します", writes=True)
    child.add_argument("--from", dest="source", required=True, metavar="LIBRARY", help="複製元のライブラリ（ID・先頭一致・題名）")
    child.add_argument("--to", dest="target", required=True, metavar="LIBRARY", help="複製先のライブラリ（ID・題名）")
    child.add_argument("--take-pc-version", action="store_true",
                       help="複数の版がある資料は、PC で未送信の版が1つだけならそれを写します（付けなければ一覧を出して止まります。使わなかった版は複製元に残ります）")
    child.add_argument("--timeout", type=float, metavar="SEC", default=commands.SYNC_TIMEOUT,
                       help=f"--sync のときに待つ最長の秒数（既定 {commands.SYNC_TIMEOUT:g}）")
    child = command(maint, "forget-library", commands.cmd_maint_forget_library,
                    "指定したライブラリの記録だけをこの PC のデータベースから外します（資料ファイルは maint gc で消します）")
    child.add_argument("target_library", metavar="LIBRARY", help="登録を外すライブラリの ID か題名")
    child.add_argument("--confirm-title", required=True, metavar="TITLE", help="誤削除を防ぐため、ライブラリの題名をそのまま指定します")
    return parser


@contextmanager
def _home(directory: str | None) -> Iterator[None]:
    """--home DIR: everything of Papeer is in DIR for this run, also for a sidecar it starts."""
    if directory is None:
        yield
        return
    saved = {name: os.environ.pop(name, None) for name in _HOME_VARIABLES}
    os.environ["PAPEER_HOME"] = str(Path(directory).expanduser().absolute())
    try:
        yield
    finally:
        for name, value in saved.items():
            os.environ.pop(name, None)
            if value is not None:
                os.environ[name] = value


def main(argv: Sequence[str] | None = None, *, transport: Transport | None = None, out: Output | None = None,
         connector: Connector | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    out = out or Output.for_process()
    wants_json = app_env("CLI_JSON") == "1"
    out.json_mode = wants_json or "--json" in argv  # Before parsing: a usage error is reported as JSON too.
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except UsageError as error:
        if out.json_mode:
            out.error(error.message, "usage")
        else:
            out.stderr.write(f"{error.usage}{error.prog}: エラー: {error.message}\n")
        return EXIT_USAGE
    except SystemExit as stop:  # --help.
        return stop.code if isinstance(stop.code, int) else 0
    out.json_mode = wants_json or bool(args.json)
    out.quiet = bool(args.quiet)
    if getattr(args, "handler", None) is None:
        if out.json_mode:
            out.error("コマンドを指定してください。", "usage")
        else:
            parser.print_help(out.stderr)
        return EXIT_USAGE
    if not math.isfinite(args.idle) or args.idle <= 0:
        out.error("--idle には 0 より大きい有限の秒数を指定してください。", "usage")
        return EXIT_USAGE
    with _home(args.home):
        return _run(args, out, transport, connector)


def _run(args: argparse.Namespace, out: Output, transport: Transport | None, connector: Connector | None) -> int:
    session = None
    if transport is not None:
        session = Session(transport, Target(base_url="injected"))
    elif connector is None:
        options = Options(url=args.url, token=args.token, no_spawn=args.no_spawn, idle=args.idle)
        connector = Connector(options, notify=out.info)
    ctx = commands.Context(out, args, connector=connector, session=session)
    try:
        return int(args.handler(ctx))
    except KeyboardInterrupt:
        out.finish_progress()
        out.error("中止しました。", "interrupted")
        return 130
    except CliError as error:
        out.error(error.message, error.code, hint=error.hint, details=error.details)
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - the last resort of a command line: one line, exit 1.
        out.error(f"予期しないエラーが発生しました（{type(error).__name__}: {error}）。", "internal")
        return 1
