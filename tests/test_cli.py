"""The command line client (papeer/cli).

Two kinds of tests. The commands against a real headless sidecar (tests/_cli_harness.py: a temporary
PAPEER_HOME, the stand-in AI of tools/e2e_stub_ai.py, the sidecar started by the CLI itself) cover what the
design promises: the documented JSON shapes and exit codes of a whole session. The rest runs the CLI
against a fake transport and fake processes: the request each command builds, the job loop (progress,
Ctrl+C, reconnecting), the error codes, finding and starting a sidecar, and what the CLI imports.

Real processes with the CLI as a program are in tests/test_cli_spawn.py.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any

import pymupdf
import pytest

from _cli_harness import Harness
from papeer.cli import jobs
from papeer.cli.client import CliError, ConnectionLost, Reply, Session, Target
from papeer.cli.connect import Connector, Options
from papeer.cli.guide import GUIDE
from papeer.cli.jobs import Interrupted, run_job
from papeer.cli.main import main
from papeer.cli.output import Output, display_width, page_ranges, table
from papeer.infra import instance as discovery

ROOT = Path(__file__).resolve().parents[1]
SAMPLE_PDF = ROOT / "tests" / "fixtures" / "sample.pdf"
SHA = "ab" * 32
ZERO = "00000000-0000-0000-0000-000000000000"


# --- A real headless sidecar ---

@pytest.fixture
def cli(tmp_path, monkeypatch):
    harness = Harness(tmp_path, monkeypatch)
    try:
        yield harness.start()
    finally:
        harness.stop()


def pdf_of(path: Path, *pages: str) -> Path:
    with pymupdf.open() as document:
        for text in pages:
            document.new_page().insert_text((72, 90), text, fontsize=20)
        document.save(path)
    return path


def test_a_session_from_adding_a_paper_to_restoring_it(cli, tmp_path):
    """The completion condition of the design (§6 Stage 3b): every step with its JSON shape and exit code."""
    shutil.copy(SAMPLE_PDF, tmp_path / "sample.pdf")
    added = cli.run("add", str(tmp_path / "sample.pdf"), "--folder", "ML/Inbox")
    assert added.code == 0
    body = added.json
    assert set(body) == {"ok", "data", "sync", "warnings"} and body["ok"] is True
    assert body["sync"] == {"state": "none", "pending": 0} and body["warnings"] == []
    (row,) = body["data"]
    paper = row["id"]
    assert row["status"] == "added" and row["title"] == "Adaptive Control — Sample Paper"
    assert Path(row["path"]) == tmp_path / "sample.pdf"
    # The same file again is not added twice.
    assert cli.ok("add", str(tmp_path / "sample.pdf"))[0] == {**row, "status": "exists"}

    (listed,) = cli.ok("ls", "ML/Inbox")
    assert listed == {"id": paper, "kind": "pdf", "title": row["title"], "folder": {"id": listed["folder"]["id"], "path": "ML/Inbox"},
                      "ownerId": None, "tags": [], "read": False,
                      "bibliography": dict.fromkeys(("author", "year", "venue", "doi", "arxiv_id")), "pageCount": 2, "translatedPages": 0, "summaryId": None}
    assert [folder["path"] for folder in cli.ok("folders")] == ["ML", "ML/Inbox"]
    assert cli.ok("show", paper)["translatedPageNumbers"] == []

    text = cli.ok("text", paper, "--pages", "1")
    assert [page["page"] for page in text["pages"]] == [1] and "adaptive controller" in text["pages"][0]["text"]
    assert cli.ok("text", paper, "--pages", "1", "--side", "translation")["pages"] == [{"page": 1, "text": None}]
    (hit,) = [hit for hit in cli.ok("search", "Adaptive") if hit["where"] == "title"]
    assert hit["id"] == paper

    # translate: the stand-in AI; progress goes to stderr and stdout stays one JSON document.
    translated = cli.run("translate", paper, "--pages", "1")
    assert translated.code == 0 and translated.stderr.strip()
    assert translated.data == {"id": paper, "translatedPages": 1, "registered": True}
    assert "スモークテスト" in cli.ok("text", paper, "--pages", "1", "--side", "translation")["pages"][0]["text"]
    # Again: nothing to do (and no AI call), until --replace.
    assert cli.ok("translate", paper, "--pages", "1") == {"id": paper, "translatedPages": 1, "registered": False}
    assert cli.ok("translate", paper)["translatedPages"] == 2

    summarized = cli.ok("summarize", paper)
    assert summarized["status"] == "created" and summarized["id"] == paper
    note = summarized["noteId"]
    assert cli.ok("summarize", paper) == {"id": paper, "noteId": note, "status": "exists"}
    again = cli.run("summarize", paper, "--pages", "1")
    assert again.data["status"] == "exists" and "--replace" in again.json["warnings"][0]
    assert cli.run("summarize", paper, "--replace", "--no-wait").error["code"] == "usage"
    replaced = cli.ok("summarize", paper, "--pages", "1", "--replace")
    assert replaced["status"] == "created" and replaced["noteId"] != note
    assert cli.ok("summary", paper)["id"] == replaced["noteId"]
    assert cli.run("note", "show", note).error["code"] == "not-found"
    assert cli.ok("restore", replaced["deletionId"])["restored"] == [note] and cli.ok("note", "show", note)["id"] == note
    assert cli.ok("delete", note)["items"][0]["id"] == note
    note = replaced["noteId"]
    assert cli.ok("show", paper)["summaryId"] == note
    assert cli.ok("summary", paper)["id"] == note

    # Notes: create, read, edit with the version read, append; a stale version is a conflict.
    created = cli.ok("note", "create", "--title", "メモ", "--owner", paper, "--stdin", stdin="# 見出し\n本文\n")
    assert set(created) == {"id", "version"}
    shown = cli.ok("note", "show", created["id"])
    assert (shown["title"], shown["version"], shown["content"]) == ("メモ", created["version"], "# 見出し\n本文\n")
    edited = cli.ok("note", "edit", created["id"], "--expect-version", created["version"], "--stdin", stdin="# 見出し\n書き換え\n")
    assert edited["version"] != created["version"]
    stale = cli.run("note", "edit", created["id"], "--expect-version", created["version"], "--stdin", stdin="x")
    assert stale.code == 5 and stale.error["code"] == "conflict" and "note show" in stale.error["hint"]
    assert edited["version"] in stale.error["details"]["currentVersions"]
    blank = cli.run("note", "edit", created["id"], "--expect-version", edited["version"], "--stdin", stdin="")
    assert blank.code == 2 and blank.error["code"] == "usage" and "--allow-empty" in blank.error["hint"]
    assert cli.ok("note", "show", created["id"])["version"] == edited["version"]
    appended = cli.ok("note", "append", created["id"], "--stdin", stdin="追記です\n")
    assert appended["version"] != edited["version"]
    content = cli.ok("note", "show", created["id"])["content"]
    assert content.startswith("# 見出し\n書き換え\n") and content.rstrip().endswith("追記です")

    assert cli.ok("rename", paper, "新しい題名") == {"id": paper, "title": "新しい題名"}
    assert cli.run("mv", paper, "--to", "ML/Done").code == 4  # A folder to move to has to exist (add --folder makes one).
    assert cli.ok("folder", "create", "ML/Done")["path"] == "ML/Done"
    assert cli.ok("mv", paper, "--to", "ML/Done") == {"moved": [paper]}
    assert cli.ok("mv", paper, "--to", "ML/Done") == {"moved": []}  # Already there.
    assert [row["id"] for row in cli.ok("ls", "ML/Done")] == [paper]
    assert cli.ok("ls", "ML/Inbox") == []

    # Tags and bibliography, one item at a time and as a file of changes, which `revert` undoes.
    assert cli.ok("tag", "add", paper, "--tag", "制御", "--tag", "TOREAD")["changes"][0]["after"] == {"tags": ["制御", "TOREAD"]}
    assert cli.ok("biblio", "set", paper, "--year", "2024", "--arxiv", "arXiv:2101.00001v2")["changes"][0]["after"] == {
        "bibliography": {"year": "2024", "arxiv_id": "2101.00001"}}
    (tmp_path / "changes.json").write_text(json.dumps(
        [{"id": paper, "removeTags": ["TOREAD"], "bibliography": {"author": "Ada Lovelace"}, "folder": "ML/Inbox"}]), "utf-8-sig")
    planned = cli.ok("apply", "--file", str(tmp_path / "changes.json"), "--dry-run")
    assert cli.ok("ls", "ML/Inbox") == []
    applied = cli.ok("apply", "--file", str(tmp_path / "changes.json"))
    assert applied == planned
    (tagged,) = cli.ok("ls", "--tag", "制御")
    assert (tagged["tags"], tagged["bibliography"]["author"], tagged["folder"]["path"]) == (["制御"], "Ada Lovelace", "ML/Inbox")
    assert [hit["where"] for hit in cli.ok("search", "lovelace")] == ["bibliography"]
    cli.ok("apply", "--stdin", stdin=json.dumps(applied["revert"], ensure_ascii=False))
    assert cli.ok("tag", "list") == [{"tag": "TOREAD", "items": 1}, {"tag": "制御", "items": 1}]
    assert cli.ok("ls", "--untagged", "--kind", "pdf") == []
    wrong = cli.run("apply", "--stdin", stdin=json.dumps([{"id": paper, "tag": "x"}]))
    assert wrong.code == 2 and wrong.error["details"]["errors"][0]["entry"] == 1

    dry = cli.ok("delete", paper, "--dry-run")
    assert dry["deletionId"] is None and {item["id"] for item in dry["items"]} >= {paper, note, created["id"]}
    assert cli.ok("show", paper)["title"] == "新しい題名"  # Nothing was deleted.
    deleted = cli.ok("delete", paper)
    assert deleted["deletionId"] and {item["id"] for item in deleted["items"]} == {item["id"] for item in dry["items"]}
    gone = cli.run("show", paper)
    assert gone.code == 4 and gone.error["code"] == "not-found"
    restored = cli.ok("restore", deleted["deletionId"])
    assert set(restored["restored"]) == {item["id"] for item in dry["items"]}
    assert cli.ok("show", paper)["title"] == "新しい題名"
    assert cli.ok("show", paper)["translatedPages"] == 2
    assert cli.ok("note", "show", created["id"])["version"] == appended["version"]


def test_a_translation_started_with_no_wait_is_registered_by_running_the_command_again(cli, tmp_path):
    shutil.copy(SAMPLE_PDF, tmp_path / "sample.pdf")
    paper = cli.ok("add", str(tmp_path / "sample.pdf"))[0]["id"]
    started = cli.ok("translate", paper, "--pages", "1", "--no-wait")
    assert started["registered"] is False and started["translatedPages"] == 0
    job_id = started["jobId"]
    assert cli.ok("show", paper)["translatedPageNumbers"] == []  # Not registered by itself.
    waited = cli.ok("job", "wait", job_id)
    assert waited["job_id"] == job_id and waited["status"] == "succeeded" and waited["result"]["translated_pages"] == [1]
    assert cli.ok("job", "show", job_id)["status"] == "succeeded"
    assert cli.ok("job", "list") == []
    assert cli.ok("translate", paper, "--pages", "1") == {"id": paper, "translatedPages": 1, "registered": True}
    assert cli.ok("show", paper)["translatedPageNumbers"] == [1]
    # The same for a summary.
    summary = cli.ok("summarize", paper, "--no-wait")
    assert summary["status"] == "started" and summary["noteId"] is None
    assert cli.run("job", "wait", summary["jobId"]).code == 0
    assert cli.ok("summarize", paper)["status"] == "created"


def test_failures_have_the_code_and_exit_code_of_the_contract(cli, tmp_path, monkeypatch):
    sample = tmp_path / "sample.pdf"
    shutil.copy(SAMPLE_PDF, sample)
    paper = cli.ok("add", str(sample))[0]["id"]
    long = cli.ok("add", str(pdf_of(tmp_path / "long.pdf", *[f"page {number}" for number in range(31)])), "--title", "長い")[0]["id"]

    missing = cli.run("show", "ffffffff")
    assert missing.code == 4 and missing.error["code"] == "not-found"
    assert cli.run("--library", "ない", "ls").code == 4
    # Usage errors, also as JSON.
    unknown = cli.run("nosuchcommand")
    assert unknown.code == 2 and unknown.error["code"] == "usage"
    assert cli.run("note", "create", "--title", "x").code == 2  # Needs --file or --stdin.
    assert cli.run("job", "show").error["message"] == "必須の引数がありません: ID"
    scope = cli.run("summarize", long)
    assert scope.code == 2 and scope.error["code"] == "usage" and "--pages" in scope.error["hint"]
    # A usage error without --json: on stderr, nothing on stdout.
    plain = cli.run("nosuchcommand", json_mode=False)
    assert plain.code == 2 and plain.stdout == "" and "papeer-cli: エラー" in plain.stderr
    # PAPEER_CLI_JSON=1 asks for JSON like --json does.
    monkeypatch.setenv("PAPEER_CLI_JSON", "1")
    assert cli.run("show", "ffffffff", json_mode=False).error["code"] == "not-found"
    assert cli.run("nosuchcommand", json_mode=False).error["code"] == "usage"
    monkeypatch.delenv("PAPEER_CLI_JSON")
    # The text form of a failure: code, hint and details on stderr; nothing on stdout.
    stale = cli.run("note", "edit", cli.ok("note", "create", "--title", "n", "--stdin", stdin="a")["id"],
                    "--expect-version", ZERO, "--stdin", stdin="b", json_mode=False)
    assert stale.code == 5 and stale.stdout == ""
    assert stale.stderr.splitlines()[0].endswith("（code: conflict）")
    assert any(line.startswith("ヒント: ") for line in stale.stderr.splitlines())
    assert any(line.startswith("詳細: ") and "currentVersions" in line for line in stale.stderr.splitlines())

    # The AI is not set up: exit 7 before anything is started, and nothing is left running.
    cli.call("PUT", "/api/settings", {"provider": "api", "model": "", "provider_options": {"api": {"base_url": "", "model": ""}}})
    for command in ("translate", "summarize"):
        refused = cli.run(command, paper)
        assert refused.code == 7 and refused.error["code"] == "ai-not-configured" and refused.error["hint"]
    assert cli.ok("job", "list") == []
    assert cli.ok("show", paper)["translatedPages"] == 0


def test_folders_and_deleting_are_safe_to_ask_about_first(cli, tmp_path):
    paper = cli.ok("add", str(SAMPLE_PDF))[0]["id"]
    folder = cli.ok("folder", "create", "A/B")
    assert folder["path"] == "A/B"
    assert cli.ok("folder", "create", "A/B")["id"] == folder["id"]  # Already there.
    assert cli.ok("mv", paper, "--to", "A/B") == {"moved": [paper]}
    preview = cli.ok("folder", "move", folder["id"], "--to", "/", "--dry-run")
    assert preview["path"] == "B" and cli.ok("folders")[-1]["path"] == "A/B"  # Nothing moved.
    plan = cli.ok("folder", "delete", folder["id"], "--dry-run")
    assert plan["path"] == "A/B" and plan["parent"]["path"] == "A" and [item["id"] for item in plan["items"]] == [paper]
    assert cli.ok("show", paper)["folder"]["path"] == "A/B"
    done = cli.ok("folder", "delete", folder["id"])
    assert done["path"] == "A/B" and cli.ok("show", paper)["folder"]["path"] == "A"  # Its papers move up.
    assert [row["path"] for row in cli.ok("folders")] == ["A"]
    # More than 20 papers at once need --force; a dry run says what would happen either way.
    many = [str(pdf_of(tmp_path / f"p{number}.pdf", f"paper {number}")) for number in range(21)]
    ids = [row["id"] for row in cli.ok("add", *many)]
    refused = cli.run("delete", *ids)
    assert refused.code == 2 and refused.error["code"] == "usage" and "--force" in refused.error["hint"]
    assert len(refused.error["details"]["items"]) == 21
    assert len(cli.ok("delete", *ids, "--dry-run")["items"]) == 21
    assert len(cli.ok("ls")) == 21  # Nothing was deleted by the refused or the dry run (the first paper is in A).
    forced = cli.ok("delete", *ids, "--force")
    assert len(forced["items"]) == 21 and cli.ok("ls") == []
    assert len(cli.ok("restore", forced["deletionId"])["restored"]) == 21 and len(cli.ok("ls")) == 21


def test_status_the_stopping_of_a_headless_sidecar_and_no_spawn(cli):
    status = cli.ok("status")
    assert status["sidecar"]["launcher"] == "cli" and status["sidecar"]["idleExit"] == 120.0
    assert status["sidecar"]["pid"] > 0 and status["sidecar"]["port"] > 0
    (library,) = status["libraries"]
    assert library["id"] == cli.library and library["items"] == 0 and library["conflicts"] == 0
    assert status["jobs"] == []
    assert cli.ok("library", "list") == [{"id": cli.library, "title": "テスト用", "storage": "local", "default": True}]

    plain = cli.run("status", json_mode=False)
    assert plain.code == 0 and "ヘッドレス" in plain.stdout and "テスト用" in plain.stdout
    stopped = cli.ok("server", "stop")
    assert stopped["stopped"] is True and stopped["pid"] == status["sidecar"]["pid"]
    assert cli.ok("server", "stop") == {"running": False, "stopped": False}
    for command in (("ls",), ("status",), ("job", "list")):
        refused = cli.run("--no-spawn", *command)
        assert refused.code == 3 and refused.error["code"] == "no-sidecar"
    # Without --no-spawn the next command starts another one.
    assert cli.ok("library", "list")[0]["id"] == cli.library


def test_home_puts_papeer_in_another_folder_for_the_run(cli, tmp_path, monkeypatch):
    before = os.environ["PAPEER_HOME"]
    assert cli.run("--home", before, "status").data["sidecar"]["home"] == before
    assert os.environ["PAPEER_HOME"] == before
    other = tmp_path / "elsewhere"
    nobody = cli.run("--home", str(other), "--no-spawn", "status")
    assert nobody.code == 3 and os.environ["PAPEER_HOME"] == before and not other.exists()


# --- Commands against a fake transport ---

def ok(data: Any) -> Reply:
    return Reply(200, json.dumps(data).encode())


def answer(data: Any, warnings: list[str] | None = None, sync: dict | None = None) -> Reply:
    """What a /api/commands route answers."""
    return ok({"data": data, "sync": sync or {"state": "none", "pending": 0}, "warnings": warnings or []})


def fail(status: int, detail: str, code: str | None = None, **extra: Any) -> Reply:
    return Reply(status, json.dumps({"detail": detail, **({"code": code} if code else {}), **extra}).encode())


def job_state(status: str = "running", message: str = "", done: int | None = None, total: int | None = None,
              result: Any = None, error: str | None = None, job_id: str = "j1", kind: str = "translate") -> dict:
    return {"job_id": job_id, "paper_id": None, "kind": kind, "message": message, "done": done, "total": total,
            "status": status, "running": status == "running", "cancelled": status == "cancelled",
            "result": result, "error": error}


class Seq(list):
    """Answers taken in turn by a FakeTransport route (the last one stays); a plain list is one answer."""


class FakeTransport:
    """Answers by (method, path): a value, a Reply, an exception, a Seq of those or a callable(body, query)
    returning one. Records every request."""

    def __init__(self, routes: dict[tuple[str, str], Any] | None = None) -> None:
        self.routes = routes or {}
        self.calls: list[dict[str, Any]] = []

    def request(self, method, path, *, body=None, query=None, timeout=30.0):
        self.calls.append({"method": method, "path": path, "body": body, "query": dict(query) if query else None})
        route = self.routes.get((method, path), fail(404, f"no route {method} {path}"))
        if isinstance(route, Seq):
            route = route.pop(0) if len(route) > 1 else route[0]
        if callable(route):
            route = route(body, query)
        if isinstance(route, BaseException):
            raise route
        return route if isinstance(route, Reply) else ok(route)

    def paths(self, method: str | None = None) -> list[str]:
        return [call["path"] for call in self.calls if method is None or call["method"] == method]

    def bodies(self, method: str, path: str) -> list[Any]:
        return [call["body"] for call in self.calls if (call["method"], call["path"]) == (method, path)]


def run(argv, transport=None, *, tty: bool = False, stdin: str | bytes = "", connector=None) -> tuple[int, str, str]:
    stdout, stderr = io.StringIO(), io.StringIO()
    source = io.TextIOWrapper(io.BytesIO(stdin.encode("utf-8") if isinstance(stdin, str) else stdin), encoding="utf-8")
    out = Output(stdout, stderr, source, progress_tty=tty)
    code = main(argv, transport=transport, out=out, connector=connector)
    return code, stdout.getvalue(), stderr.getvalue()


def envelope(stdout: str) -> dict:
    return json.loads(stdout)


@pytest.fixture
def quick(monkeypatch):
    monkeypatch.setattr(jobs, "POLL_INTERVAL", 0.001)
    monkeypatch.setattr(jobs, "GONE_GRACE", 0.01)


def test_the_library_is_sent_with_every_command_that_has_one():
    transport = FakeTransport({("POST", "/api/commands/ls"): answer([]), ("POST", "/api/commands/library/list"): answer([])})
    assert run(["--library", "論文", "ls"], transport)[0] == 0
    assert run(["ls", "--library", "論文"], transport)[0] == 0
    assert run(["ls"], transport)[0] == 0
    assert [body["library"] for body in transport.bodies("POST", "/api/commands/ls")] == ["論文", "論文", None]
    assert run(["--library", "論文", "library", "list"], transport)[0] == 0
    assert "library" not in transport.bodies("POST", "/api/commands/library/list")[0]


def test_json_is_the_envelope_with_the_sidecars_sync_state_and_warnings():
    transport = FakeTransport({("POST", "/api/commands/ls"): answer([], warnings=["注意"], sync={"state": "pending", "pending": 2})})
    code, stdout, stderr = run(["--json", "ls"], transport)
    assert code == 0 and stderr == ""
    assert envelope(stdout) == {"ok": True, "data": [], "sync": {"state": "pending", "pending": 2}, "warnings": ["注意"]}
    # Without --json the warning and the unsent state are notes on stderr.
    code, stdout, stderr = run(["ls"], transport)
    assert code == 0 and stdout == "資料がありません。\n"
    assert "警告: 注意" in stderr and "送信待ちが 2 件" in stderr
    assert run(["--quiet", "ls"], transport)[2] == ""


def test_add_expands_folders_and_patterns_into_absolute_paths(tmp_path, monkeypatch):
    (tmp_path / "sub").mkdir()
    for name in ("a.pdf", "b.PDF", "sub/c.pdf", "notes.txt"):
        (tmp_path / name).write_bytes(b"x")
    monkeypatch.chdir(tmp_path)
    transport = FakeTransport({("POST", "/api/commands/add"): answer([])})
    assert run(["add", "-r", ".", "--folder", "ML", "--title", "題"], transport)[0] == 0
    body = transport.bodies("POST", "/api/commands/add")[0]
    assert body["paths"] == [str(tmp_path / name) for name in ("a.pdf", "b.PDF", "sub/c.pdf")]
    assert body["folder"] == "ML" and body["title"] == "題"
    assert run(["add", "a*.pdf"], transport)[0] == 0
    assert transport.bodies("POST", "/api/commands/add")[1]["paths"] == [str(tmp_path / "a.pdf")]
    folder = run(["add", "--json", "sub"], transport)
    assert folder[0] == 2 and "-r" in envelope(folder[1])["error"]["hint"]
    nothing = run(["add", "--json", "*.zip"], transport)
    assert nothing[0] == 4 and envelope(nothing[1])["error"]["code"] == "not-found"
    # A name that is not there is the sidecar's to report (it has the path rules); one request.
    assert run(["add", "missing.pdf"], transport)[0] == 0
    assert transport.bodies("POST", "/api/commands/add")[-1]["paths"] == [str(tmp_path / "missing.pdf")]


def test_note_text_comes_from_a_file_or_from_standard_input(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    transport = FakeTransport({("POST", "/api/commands/note/create"): answer({"id": "n", "version": "v"}),
                               ("POST", "/api/commands/note/edit"): answer({"id": "n", "version": "v2"})})
    assert run(["note", "create", "--title", "t", "--file", "memo.md", "--folder", "F"], transport)[0] == 0
    body = transport.bodies("POST", "/api/commands/note/create")[0]
    assert body["file"] == str(tmp_path / "memo.md") and "content" not in body and body["folder"] == "F"
    # Standard input is UTF-8 (a byte order mark is dropped), and its relative images are from where we are.
    assert run(["note", "edit", "n", "--expect-version", "v", "--stdin"], transport, stdin=b"\xef\xbb\xbf# \xe8\xa6\x8b\xe5\x87\xba\xe3\x81\x97")[0] == 0
    body = transport.bodies("POST", "/api/commands/note/edit")[0]
    assert body["content"] == "# 見出し" and body["baseDir"] == str(tmp_path) and body["expectVersion"] == "v"
    code, stdout, _ = run(["--json", "note", "edit", "n", "--expect-version", "v", "--stdin"], transport, stdin=b"\xff\xfe\x00bad")
    assert code == 2 and envelope(stdout)["error"]["code"] == "usage"


def test_tag_biblio_and_apply_send_what_was_asked_and_show_before_and_after(tmp_path):
    row = {"id": "p1", "title": "論文", "before": {"tags": [], "bibliography": {"year": None}, "folder": {"id": None, "path": ""}},
           "after": {"tags": ["RL"], "bibliography": {"year": "2024"}, "folder": {"id": "f1", "path": "A/B"}}}
    changed = answer({"changes": [row], "revert": []})
    transport = FakeTransport({("POST", "/api/commands/" + route): changed for route in ("tag/edit", "tag/rename", "biblio/set", "apply")})
    code, stdout, _ = run(["tag", "remove", "p1", "p2", "--tag", "A", "--tag", "B"], transport)
    assert code == 0 and stdout == ("変更しました: 1 件\np1  論文\n  タグ: なし → RL\n  year: なし → 2024\n  フォルダー: / → A/B\n")
    assert transport.calls[-1]["body"] == {"mode": "remove", "ids": ["p1", "p2"], "tags": ["A", "B"], "dryRun": False, "library": None}
    assert "何も変えていません" in run(["tag", "rename", "旧", "新", "--dry-run"], transport)[1]
    assert transport.calls[-1]["body"] == {"old": "旧", "new": "新", "dryRun": True, "library": None}
    run(["biblio", "set", "p1", "--arxiv", "2101.00001", "--author", ""], transport)
    assert transport.calls[-1]["body"]["values"] == {"author": "", "arxiv_id": "2101.00001"}
    assert run(["apply", "--stdin"], transport, stdin='[{"id": "p1", "tags": []}]')[0] == 0
    assert transport.calls[-1]["body"]["entries"] == [{"id": "p1", "tags": []}]

    sent = len(transport.calls)
    (tmp_path / "bad.json").write_bytes("[]".encode("utf-16"))
    for argv, stdin, exit_code in ((["biblio", "set", "p1"], "", 2), (["apply", "--stdin"], "{}", 2), (["apply", "--stdin"], "[", 2),
                                   (["apply", "--file", str(tmp_path / "none.json")], "", 4),
                                   (["apply", "--file", str(tmp_path / "bad.json")], "", 2), (["apply"], "", 2),
                                   (["tag", "add", "p1"], "", 2), (["ls", "--tag", "A", "--untagged"], "", 2)):
        assert run(["--json", *argv], transport, stdin=stdin)[0] == exit_code, argv
    assert len(transport.calls) == sent


def test_an_unsure_write_is_not_sent_again_but_a_read_is(quick):
    # note append reached a sidecar that died: it may have been done, so the answer says to look.
    connector = FakeConnector()
    old = FakeTransport({("POST", "/api/commands/note/append"): gone(connector, ConnectionLost("reset"))})
    connector.transports = [old, FakeTransport({("POST", "/api/commands/note/append"): answer({"id": "n", "version": "v"})})]
    code, stdout, _ = run(["--json", "note", "append", "n", "--stdin"], connector=connector, stdin="x")
    error = envelope(stdout)["error"]
    assert code == 3 and error["code"] == "no-sidecar" and "実行された可能性" in error["hint"] and connector.connects == 1
    # A connection that was refused never arrived: sent again on the sidecar that serves now.
    connector = FakeConnector()
    old = FakeTransport({("POST", "/api/commands/note/append"): gone(connector, ConnectionLost("refused", sent=False))})
    connector.transports = [old, FakeTransport({("POST", "/api/commands/note/append"): answer({"id": "n", "version": "v"})})]
    assert run(["note", "append", "n", "--stdin"], connector=connector, stdin="x")[0] == 0 and connector.connects == 2
    # A sidecar that is leaving says so (503): nothing was done, for any request.
    connector = FakeConnector()
    closing = FakeTransport({("POST", "/api/commands/restore"): fail(503, "終了処理に入っています", "sidecar_closing")})
    connector.transports = [closing, FakeTransport({("POST", "/api/commands/restore"): answer({"restored": ["a"]})})]
    assert run(["restore", "d1"], connector=connector)[0] == 0 and connector.connects == 2
    # A read goes to the new sidecar after the old one is gone.
    connector = FakeConnector()
    old = FakeTransport({("POST", "/api/commands/ls"): gone(connector, ConnectionLost("reset"))})
    connector.transports = [old, FakeTransport({("POST", "/api/commands/ls"): answer([])})]
    assert run(["ls"], connector=connector)[0] == 0 and connector.connects == 2
    # A dry run is a read; a real delete is not.
    for flag, expected in (("--dry-run", 0), ("--force", 3)):
        connector = FakeConnector()
        old = FakeTransport({("POST", "/api/commands/delete"): gone(connector, ConnectionLost("reset"))})
        connector.transports = [old, FakeTransport({("POST", "/api/commands/delete"): answer({"deletionId": None, "items": []})})]
        assert run(["delete", "a", flag], connector=connector)[0] == expected, flag


def prepared(action: str, **changes: Any) -> dict:
    return {"id": "P", "sha256": SHA, "action": action, "pages": "1", "translatedPages": 0, "noteId": None, **changes}


def test_translate_file_exports_without_library_or_overwriting(quick, tmp_path):
    source = SAMPLE_PDF.read_bytes()
    route = "/api/ai/sources/" + hashlib.sha256(source).hexdigest()
    output = tmp_path / "訳文.pdf"
    result = {"translated_pages": [1], "skipped_pages": [2], "readability_warnings": [{"page": 1}, {"page": 1}]}
    status = {"translated_pages": [1], "pdf_sha256": hashlib.sha256(source).hexdigest()}
    transport = FakeTransport({
        ("PUT", route): {"page_count": 2},
        ("POST", route + "/translate"): {"job_id": "j1"},
        ("GET", "/api/jobs/j1"): job_state("succeeded", result=result),
        ("GET", route): {"translation": status},
        ("GET", route + "/translated.pdf"): Reply(200, source),
    })
    args = ["--json", "translate-file", str(SAMPLE_PDF), "-o", str(output), "--model", "m"]
    code, stdout, _ = run(args, transport)
    assert code == 0 and output.read_bytes() == source
    assert envelope(stdout)["data"] == {"output": str(output.resolve()), "translatedPages": 1, "smallTextPages": [1]}
    assert "p.2" in envelope(stdout)["warnings"][0]
    assert "p.1" in envelope(stdout)["warnings"][1]
    assert transport.bodies("PUT", route) == [source]
    assert transport.bodies("POST", route + "/translate") == [{"pages": None, "model": "m", "effort": None}]
    assert not any("/commands/" in p for p in transport.paths())
    count = len(transport.calls)
    assert run(args, transport)[0] == 5 and len(transport.calls) == count
    assert output.read_bytes() == source
    output.unlink()
    status["pdf_sha256"] = SHA
    assert run(args, transport)[0] == 7 and not output.exists()


def test_translate_prepares_runs_the_job_and_registers(quick):
    result = {"translated_pages": [1], "skipped_pages": [2], "page_errors": {"2": "読めません"}, "skipped_block_pages": [1]}
    transport = FakeTransport({
        ("POST", "/api/commands/ai/prepare-source"): answer(prepared("generate")),
        ("POST", f"/api/ai/sources/{SHA}/translate"): {"job_id": "j1"},
        ("GET", "/api/jobs/j1"): job_state("succeeded", result=result),
        ("POST", "/api/commands/ai/register-translation"): answer({"id": "P", "translatedPages": 1, "registered": True}),
    })
    code, stdout, _ = run(["--json", "translate", "P", "--pages", "2", "--model", "m", "--effort", "high", "--replace"], transport)
    assert code == 0
    body = envelope(stdout)
    assert body["data"] == {"id": "P", "translatedPages": 1, "registered": True}
    assert len(body["warnings"]) == 2 and "p.2" in body["warnings"][0] and "読めません" in body["warnings"][0]
    assert transport.bodies("POST", "/api/commands/ai/prepare-source") == [
        {"id": "P", "kind": "translate", "model": "m", "effort": "high", "pages": "2", "replace": True, "library": None}]
    assert transport.bodies("POST", f"/api/ai/sources/{SHA}/translate") == [{"pages": "1", "model": "m", "effort": "high"}]
    assert transport.bodies("POST", "/api/commands/ai/register-translation") == [{"id": "P", "replace": True, "library": None}]


def test_translate_does_only_what_prepare_source_says(quick):
    register = answer({"id": "P", "translatedPages": 1, "registered": True})
    transport = FakeTransport({("POST", "/api/commands/ai/prepare-source"): answer(prepared("register")),
                               ("POST", "/api/commands/ai/register-translation"): register})
    assert run(["translate", "P"], transport)[0] == 0 and not any("/api/ai/" in path for path in transport.paths())
    transport = FakeTransport({("POST", "/api/commands/ai/prepare-source"): answer(prepared("none", translatedPages=3))})
    code, stdout, _ = run(["--json", "translate", "P"], transport)
    assert code == 0 and envelope(stdout)["data"] == {"id": "P", "translatedPages": 3, "registered": False}
    assert transport.paths() == ["/api/commands/ai/prepare-source"]


def test_translate_that_leaves_no_page_translated_is_an_ai_failure(quick):
    transport = FakeTransport({
        ("POST", "/api/commands/ai/prepare-source"): answer(prepared("generate")),
        ("POST", f"/api/ai/sources/{SHA}/translate"): {"job_id": "j1"},
        ("GET", "/api/jobs/j1"): job_state("succeeded", result={"translated_pages": [], "skipped_pages": [1], "page_errors": {"1": "だめ"}}),
    })
    code, stdout, _ = run(["--json", "translate", "P"], transport)
    assert code == 7 and envelope(stdout)["error"]["code"] == "ai-failed"
    assert "/api/commands/ai/register-translation" not in transport.paths()
    # A job that failed, and one that was cancelled in the window.
    for status, expected, error_code in (("failed", 7, "ai-failed"), ("cancelled", 1, "internal")):
        transport.routes[("GET", "/api/jobs/j1")] = job_state(status, error="止まりました")
        code, stdout, _ = run(["--json", "--no-resume", "translate", "P"], transport)
        error = envelope(stdout)["error"]
        assert (code, error["code"], error["details"]) == (expected, error_code, {"jobId": "j1"}), status


def test_a_job_already_running_for_the_pdf_is_a_conflict_that_names_it():
    transport = FakeTransport({
        ("POST", "/api/commands/ai/prepare-source"): answer(prepared("generate")),
        ("POST", f"/api/ai/sources/{SHA}/translate"): fail(409, "実行中です"),
        ("GET", "/api/jobs"): [{"job_id": "other", "paper_id": "x" * 32}, {"job_id": "mine", "paper_id": SHA[:32]}],
    })
    code, stdout, _ = run(["--json", "translate", "P", "--no-wait"], transport)
    error = envelope(stdout)["error"]
    assert code == 5 and error["code"] == "conflict" and error["details"] == {"jobId": "mine"} and "job wait" in error["hint"]


def test_no_wait_starts_the_job_and_registers_nothing():
    transport = FakeTransport({
        ("POST", "/api/commands/ai/prepare-source"): answer(prepared("generate")),
        ("POST", f"/api/ai/sources/{SHA}/translate"): {"job_id": "j1"},
        ("POST", f"/api/ai/sources/{SHA}/summary"): {"job_id": "j2"},
    })
    code, stdout, _ = run(["--json", "translate", "P", "--no-wait"], transport)
    assert code == 0 and envelope(stdout)["data"] == {"id": "P", "jobId": "j1", "translatedPages": 0, "registered": False}
    code, stdout, _ = run(["--json", "summarize", "P", "--full", "--no-wait"], transport)
    assert code == 0 and envelope(stdout)["data"] == {"id": "P", "noteId": None, "jobId": "j2", "status": "started"}
    assert transport.bodies("POST", f"/api/ai/sources/{SHA}/summary") == [
        {"pages": "1", "full_document": True, "model": None, "effort": None}]
    assert not any("register" in path or "save-summary" in path for path in transport.paths())


def test_summarize_saves_the_note_after_the_job(quick):
    transport = FakeTransport({
        ("POST", "/api/commands/ai/prepare-source"): answer(prepared("generate", pages=None)),
        ("POST", f"/api/ai/sources/{SHA}/summary"): {"job_id": "j1"},
        ("GET", "/api/jobs/j1"): job_state("succeeded", kind="summary"),
        ("POST", "/api/commands/ai/save-summary"): answer({"id": "P", "noteId": "N", "status": "created"}),
    })
    code, stdout, _ = run(["--json", "summarize", "P"], transport)
    assert code == 0 and envelope(stdout)["data"] == {"id": "P", "noteId": "N", "status": "created"}
    assert transport.bodies("POST", "/api/commands/ai/save-summary") == [{"id": "P", "replace": False, "library": None}]


def test_summarize_replace_says_how_to_get_the_earlier_summary_back(quick):
    def ran(deletion_id):
        transport = FakeTransport({
            ("POST", "/api/commands/ai/prepare-source"): answer(prepared("generate", pages=None)),
            ("POST", f"/api/ai/sources/{SHA}/summary"): {"job_id": "j1"},
            ("GET", "/api/jobs/j1"): job_state("succeeded", kind="summary"),
            ("POST", "/api/commands/ai/save-summary"): answer(
                {"id": "P", "noteId": "N", "status": "created", "deletionId": deletion_id}),
        })
        return run(["summarize", "P", "--replace"], transport)

    code, stdout, _ = ran("D")
    assert code == 0 and "restore D" in stdout
    code, stdout, stderr = ran(None)
    assert code == 0 and "restore" not in stdout and "前の要約を削除できませんでした" in stdout + stderr


# --- sync, --sync, --pull-only ---

DRIVE = {"id": "L1", "title": "開発-Drive", "storage": "google-drive", "default": False}
DRIVE_2 = {"id": "L2", "title": "開発-二つ目", "storage": "google-drive", "default": False}
LOCAL = {"id": "L0", "title": "ローカル", "storage": "local", "default": True}


def synced(complete: bool = True, **changes: Any) -> dict:
    """What a finished sync job (job_types.SyncResult) holds."""
    return {"library": "L1", "passes": 2, "read": 3, "applied": 3, "uploaded": 5, "pending": 0, "more": False,
            "complete": complete, "timedOut": False, "stopped": False, **changes}


def sync_routes(libraries: list[dict], *jobs: dict, started: Any = None) -> FakeTransport:
    """The library list, the sync route (job j1, j2, ... for the libraries asked for in turn) and those jobs."""
    ids = iter(f"j{n}" for n in range(1, 10))
    routes: dict = {("POST", "/api/commands/library/list"): answer(libraries)}
    routes[("POST", "/api/commands/sync")] = started or (lambda body, query: answer(
        {"id": body["library"], "title": next(row["title"] for row in libraries if row["id"] == body["library"]),
         "jobId": next(ids), "joined": False}))
    for number, job in enumerate(jobs, 1):
        routes[("GET", f"/api/jobs/j{number}")] = job
    return FakeTransport(routes)


def test_sync_runs_the_job_of_every_google_drive_library_and_reports_what_it_did(quick):
    transport = sync_routes([LOCAL, DRIVE, DRIVE_2],
                            job_state("succeeded", kind="sync", result=synced()),
                            job_state("succeeded", kind="sync", result=synced(library="L2", read=0, uploaded=0, pending=2)))
    code, stdout, _ = run(["--json", "sync"], transport)
    body = envelope(stdout)
    assert code == 0 and body["ok"] is True
    assert body["data"] == {"libraries": [
        {"id": "L1", "title": "開発-Drive", "pulled": 3, "uploaded": 5, "pending": 0, "complete": True},
        {"id": "L2", "title": "開発-二つ目", "pulled": 0, "uploaded": 0, "pending": 2, "complete": True}]}
    assert body["sync"] == {"state": "pending", "pending": 2}
    asked = transport.bodies("POST", "/api/commands/sync")
    assert [(row["library"], row["pullOnly"]) for row in asked] == [("L1", False), ("L2", False)]
    assert 590 < asked[0]["timeout"] <= 600  # --timeout 600 is the default
    text = run(["sync"], sync_routes([DRIVE], job_state("succeeded", kind="sync", result=synced())))
    assert text[0] == 0 and "開発-Drive" in text[1] and "完了" in text[1]


def test_sync_with_a_library_and_pull_only_asks_for_just_that(quick):
    transport = sync_routes([LOCAL, DRIVE], job_state("succeeded", kind="sync", result=synced(uploaded=0, pending=4)))
    code, stdout, _ = run(["--json", "sync", "--library", "L1", "--pull-only", "--timeout", "30"], transport)
    assert code == 0 and envelope(stdout)["data"]["libraries"][0]["uploaded"] == 0
    asked = transport.bodies("POST", "/api/commands/sync")
    assert [(row["library"], row["pullOnly"]) for row in asked] == [("L1", True)] and 25 < asked[0]["timeout"] <= 30
    assert "/api/commands/library/list" not in transport.paths("POST")  # a library was named: no list
    assert envelope(stdout)["sync"] == {"state": "pending", "pending": 4}  # nothing was sent: still waiting
    assert run(["--json", "sync", "--timeout", "0"], transport)[0] == 2
    assert run(["--json", "sync", "--timeout", "nan"], transport)[0] == 2


def test_sync_with_no_drive_library_or_a_local_one_has_nothing_to_do():
    transport = sync_routes([LOCAL])
    code, stdout, _ = run(["--json", "sync"], transport)
    body = envelope(stdout)
    assert code == 0 and body["data"] == {"libraries": []} and "ライブラリがありません" in body["warnings"][0]
    named = FakeTransport({("POST", "/api/commands/sync"): answer(
        {"id": "L0", "title": "ローカル", "jobId": None, "joined": False}, warnings=["x"])})
    code, stdout, _ = run(["--json", "sync", "--library", "L0"], named)
    body = envelope(stdout)
    assert code == 0 and body["data"] == {"libraries": []} and "この PC のライブラリ" in body["warnings"][0]


def test_a_sync_that_joined_a_shorter_job_goes_on_for_the_time_that_is_left(quick):
    # The background send of a headless sidecar (10 minutes at most) was joined and ended at its limit.
    transport = sync_routes([DRIVE],
                            job_state("succeeded", kind="sync", result=synced(False, timedOut=True, more=True, read=2, uploaded=1, pending=3)),
                            job_state("succeeded", kind="sync", result=synced(read=1, uploaded=4, pending=0)))
    code, stdout, _ = run(["--json", "sync", "--library", "L1"], transport)
    assert code == 0 and envelope(stdout)["data"]["libraries"] == [
        {"id": "L1", "title": "開発-Drive", "pulled": 3, "uploaded": 5, "pending": 0, "complete": True}]
    assert len(transport.bodies("POST", "/api/commands/sync")) == 2


def test_a_sync_that_does_not_get_to_the_end_is_exit_code_6_with_the_result_ok(quick, monkeypatch):
    from papeer.cli import commands
    ticks = iter(range(0, 100000, 400))  # every look at the clock is 400 s later: the 600 s are over at the second
    monkeypatch.setattr(commands.time, "monotonic", lambda: float(next(ticks)))
    transport = sync_routes([DRIVE], job_state("succeeded", kind="sync", result=synced(False, timedOut=True, more=True, pending=7, uploaded=2)))
    code, stdout, stderr = run(["--json", "sync", "--library", "L1"], transport)
    body = envelope(stdout)
    assert code == 6 and body["ok"] is True
    assert body["data"]["libraries"][0]["complete"] is False and body["data"]["libraries"][0]["pending"] == 7
    assert body["sync"] == {"state": "pending", "pending": 7} and "送信が終わっていません" in body["warnings"][0]
    assert "7 件" in body["warnings"][0] and "sync" in body["warnings"][0]
    # A receive that did not finish says so (nothing was to be sent).
    pulled = run(["--json", "sync", "--library", "L1", "--pull-only"], sync_routes([DRIVE], job_state(
        "succeeded", kind="sync", result=synced(False, timedOut=True, more=True, pending=0))))
    assert pulled[0] == 6 and "受信が終わっていません" in envelope(pulled[1])["warnings"][0]
    # A job that failed on the way (the network went) or was stopped is the same: saved, not sent.
    failed = run(["--json", "sync", "--library", "L1"], sync_routes([DRIVE], job_state("failed", kind="sync", error="通信できませんでした")))
    failed_body = envelope(failed[1])
    assert failed[0] == 6 and failed_body["ok"] is True and failed_body["sync"] == {"state": "pending", "pending": 0}
    assert "通信できませんでした" in failed_body["warnings"][0] and "残り 0 件" not in failed_body["warnings"][0]
    stopped = run(["--json", "sync", "--library", "L1"], sync_routes([DRIVE], job_state(
        "succeeded", kind="sync", result=synced(False, stopped=True, pending=1))))
    assert stopped[0] == 6 and "止められました" in envelope(stopped[1])["warnings"][0]
    stopped_early = run(["--json", "sync", "--library", "L1"], sync_routes([DRIVE], job_state(
        "succeeded", kind="sync", result={"passes": 0, "read": 0, "applied": 0, "uploaded": 0, "pending": 0,
        "more": False, "complete": False, "timedOut": False, "stopped": True})))
    assert stopped_early[0] == 6 and envelope(stopped_early[1])["sync"]["state"] == "pending"


def test_a_sync_the_sidecar_refuses_is_exit_code_8_and_one_library_does_not_stop_the_others(quick):
    refusal = fail(409, "ログインが必要です。", "drive-login-required", hint="アプリで接続してください。")
    code, stdout, _ = run(["--json", "sync", "--library", "L1"], sync_routes([DRIVE], started=refusal))
    assert code == 8 and envelope(stdout)["error"]["code"] == "drive-login-required"
    # Without --library: the library the window has not opened is skipped, the other is synced.
    jobs = {"L1": fail(409, "ほかのライブラリを開いています。", "drive-unavailable"), "L2": None}
    transport = sync_routes([DRIVE, DRIVE_2], job_state("succeeded", kind="sync", result=synced(library="L2")),
                            started=lambda body, query: jobs[body["library"]] or answer(
                                {"id": "L2", "title": "開発-二つ目", "jobId": "j1", "joined": False}))
    code, stdout, _ = run(["--json", "sync"], transport)
    body = envelope(stdout)
    assert code == 0 and [row["id"] for row in body["data"]["libraries"]] == ["L2"] and "L1" in body["warnings"][0]
    both = {"L1": refusal, "L2": refusal}
    code, stdout, _ = run(["--json", "sync"], sync_routes([DRIVE, DRIVE_2], started=lambda body, query: both[body["library"]]))
    assert code == 8 and envelope(stdout)["ok"] is False


def test_sync_flag_waits_for_the_library_a_write_went_to_and_a_failure_to_send_is_exit_code_6(quick):
    pending = {"state": "pending", "pending": 2, "library": "L1"}
    routes = {("POST", "/api/commands/add"): answer([{"path": "a.pdf", "id": "P", "title": "t", "status": "added"}], sync=pending),
              ("POST", "/api/commands/sync"): answer({"id": "L1", "title": "開発-Drive", "jobId": "j1", "joined": True}),
              ("GET", "/api/jobs/j1"): job_state("succeeded", kind="sync", result=synced(uploaded=3, pending=0))}
    transport = FakeTransport(dict(routes))
    code, stdout, _ = run(["--json", "add", "--sync", "a.pdf"], transport)
    body = envelope(stdout)
    assert code == 0 and body["sync"] == {"state": "uploaded", "pending": 0} and body["data"][0]["id"] == "P"
    assert transport.bodies("POST", "/api/commands/sync")[0]["library"] == "L1"  # the library the write went to
    # Without the flag the sidecar sends in the background: no wait, and the write's own state is printed as it is.
    transport = FakeTransport(dict(routes))
    code, stdout, _ = run(["--json", "add", "a.pdf"], transport)
    assert code == 0 and envelope(stdout)["sync"] == {"state": "pending", "pending": 2} and "/api/commands/sync" not in transport.paths("POST")
    # What is not sent in the time is exit code 6; the write is saved and its result is ok.
    transport = FakeTransport({**routes, ("GET", "/api/jobs/j1"): job_state("succeeded", kind="sync", result=synced(False, stopped=True, pending=2))})
    code, stdout, stderr = run(["--json", "add", "--sync", "a.pdf"], transport)
    body = envelope(stdout)
    assert code == 6 and body["ok"] is True and body["data"][0]["id"] == "P" and body["sync"] == {"state": "pending", "pending": 2}
    # The sidecar cannot reach Drive for the sending (the network went between the write and the wait).
    transport = FakeTransport({**routes, ("POST", "/api/commands/sync"): fail(409, "ネットワークがありません。", "drive-unavailable")})
    code, stdout, _ = run(["--json", "add", "--sync", "a.pdf"], transport)
    body = envelope(stdout)
    assert code == 6 and body["ok"] is True and body["sync"] == {"state": "pending", "pending": 2} and "ネットワークがありません" in body["warnings"][0]
    # A sync job that fails preserves the write's pending count and keeps state="pending".
    failed_sync = FakeTransport({**routes, ("GET", "/api/jobs/j1"): job_state("failed", kind="sync", error="通信できませんでした")})
    code, stdout, _ = run(["--json", "add", "--sync", "a.pdf"], failed_sync)
    body = envelope(stdout)
    assert code == 6 and body["ok"] is True and body["sync"] == {"state": "pending", "pending": 2} and "残り 2 件" in body["warnings"][0]
    # A library of this PC has nothing to send: the flag does nothing.
    local = FakeTransport({("POST", "/api/commands/add"): answer([])})
    assert run(["add", "--sync", "a.pdf"], local)[0] == 0 and local.paths("POST") == ["/api/commands/add"]
    # The other commands that write take it too.
    for argv in (["rename", "P", "t"], ["mv", "P", "--to", "F"], ["folder", "create", "A"], ["delete", "P"], ["restore", "D"],
                 ["note", "append", "N", "--stdin"]):
        assert run([*argv, "--sync"], FakeTransport({}), stdin="x")[0] != 2, argv


def test_maint_verify_and_gc_cli_commands():
    ok_report = {"ok": True, "empty": False, "integrity": "ok", "userVersion": 2, "resourcesChecked": 3,
                 "stagedChecked": 0, "filesTotal": 3, "filesBytes": 1200, "missing": [], "corrupt": [],
                 "unreferencedCount": 0, "unreferencedBytes": 0, "stray": [], "scratchCount": 0}
    code, stdout, _ = run(["--json", "maint", "verify"], FakeTransport({("POST", "/api/commands/maint/verify"): answer(ok_report)}))
    assert code == 0 and envelope(stdout)["data"] == ok_report

    bad_report = {**ok_report, "ok": False, "missing": [{"id": "r1", "sha256": "a" * 64}]}
    code, stdout, _ = run(["--json", "maint", "verify"], FakeTransport({("POST", "/api/commands/maint/verify"): answer(bad_report)}))
    assert code == 1 and envelope(stdout)["ok"] is False and envelope(stdout)["error"]["details"] == bad_report

    gc_report = {"dryRun": True, "minAgeSeconds": 0.0, "deletedFiles": 2, "freedBytes": 500,
                 "deletedScratch": 1, "keptUnreferenced": 0, "strayCount": 0}
    transport = FakeTransport({("POST", "/api/commands/maint/gc"): answer(gc_report)})
    code, stdout, _ = run(["--json", "maint", "gc", "--dry-run", "--min-age-seconds", "0"], transport)
    assert code == 0 and envelope(stdout)["data"] == gc_report
    assert transport.bodies("POST", "/api/commands/maint/gc") == [{"dryRun": True, "minAgeSeconds": 0.0}]
    assert run(["maint", "gc", "--min-age-seconds", "-1"], transport)[0] == 2


def test_maint_copy_library_and_forget_library_cli_commands(quick):
    copy_result = {
        "source": {"id": "a", "title": "旧ライブラリ"},
        "target": {"id": "b", "title": "新ライブラリ"},
        "folders": 2, "items": 5, "links": 1,
        "copied": {"folders": 2, "items": 5, "links": 1},
        "skipped": {"folders": 0, "items": 0, "links": 0},
        "verified": True,
        "pending": 4,
    }
    transport = FakeTransport({
        ("POST", "/api/commands/maint/copy-library"): answer({
            "jobId": "copy1",
            "source": {"id": "a", "title": "旧ライブラリ"},
            "target": {"id": "b", "title": "新ライブラリ"},
            "storage": "google-drive",
        }),
        ("GET", "/api/jobs/copy1"): Seq([
            job_state("running", "資料を複製しています (1/8)", 1, 8, kind="copy"),
            job_state("succeeded", result=copy_result, kind="copy"),
        ]),
        ("POST", "/api/commands/sync"): answer({"id": "b", "title": "新ライブラリ", "jobId": "sync1", "joined": False}),
        ("GET", "/api/jobs/sync1"): job_state("succeeded", result={
            "library": "b", "passes": 1, "read": 0, "applied": 0, "uploaded": 4, "pending": 0,
            "more": False, "complete": True, "timedOut": False, "stopped": False,
        }),
    })
    code, stdout, _ = run(["--json", "maint", "copy-library", "--from", "旧ライブラリ", "--to", "新ライブラリ", "--sync"], transport)
    assert code == 0
    payload = envelope(stdout)
    assert payload["data"] == copy_result
    assert payload["sync"] == {"state": "uploaded", "pending": 0}
    assert transport.bodies("POST", "/api/commands/maint/copy-library") == [{"source": "旧ライブラリ", "target": "新ライブラリ"}]
    # What is left of the 600 seconds, by a clock that has already moved.
    assert transport.bodies("POST", "/api/commands/sync") == [
        {"library": "b", "timeout": pytest.approx(600.0, abs=30), "pullOnly": False}]
    assert run(["maint", "copy-library", "--from", "a", "--to", "b", "--timeout", "0"], transport)[0] == 2

    taken = FakeTransport({
        ("POST", "/api/commands/maint/copy-library"): answer({"jobId": "copy2", "storage": "local"}),
        ("GET", "/api/jobs/copy2"): job_state(
            "succeeded", result={**copy_result, "pcVersionDocuments": [{"id": "doc1", "title": "分かれた資料"}]},
            kind="copy"),
    })
    code, stdout, _ = run(["maint", "copy-library", "--from", "a", "--to", "b", "--take-pc-version"], taken)
    assert code == 0 and "分かれた資料（doc1）" in stdout
    assert taken.bodies("POST", "/api/commands/maint/copy-library") == [
        {"source": "a", "target": "b", "takePcVersion": True}]

    forget_data = {"id": "a", "title": "旧ライブラリ", "storage": "google-drive", "deletedScopes": 1, "deletedRows": 12}
    forget_transport = FakeTransport({("POST", "/api/commands/maint/forget-library"): answer(forget_data)})
    code, stdout, _ = run(["maint", "forget-library", "a", "--confirm-title", "旧ライブラリ"], forget_transport)
    assert code == 0 and "旧ライブラリ" in stdout and "maint gc" in stdout
    assert forget_transport.bodies("POST", "/api/commands/maint/forget-library") == [
        {"library": "a", "confirmTitle": "旧ライブラリ"}
    ]
    bad_forget = FakeTransport({("POST", "/api/commands/maint/forget-library"): fail(409, "題名が一致しません", "conflict")})
    assert run(["maint", "forget-library", "a", "--confirm-title", "違う"], bad_forget)[0] == 5


def test_the_sidecars_errors_become_the_codes_and_exit_codes_of_the_contract():
    cases = [
        (fail(409, "x", "translation-would-lose", hint="--replace を付けてください", details={"lostPages": 1}), 5, "translation-would-lose"),
        (fail(409, "x", "conflict-unresolved"), 5, "conflict-unresolved"),
        (fail(409, "x"), 5, "conflict"),
        (fail(400, "x", "ai-not-configured"), 7, "ai-not-configured"),
        (fail(503, "x", "drive-unavailable"), 8, "drive-unavailable"),
        (fail(400, "x", "drive-login-required"), 8, "drive-login-required"),
        (fail(400, "x", "ambiguous-id", details={"candidates": ["a", "b"]}), 2, "ambiguous-id"),
        (fail(400, "x", "library-required"), 2, "library-required"),
        (fail(400, "x", "summary_scope_required"), 2, "usage"),
        (fail(404, "x"), 4, "not-found"),
        (fail(401, "x"), 3, "no-sidecar"),
        (fail(403, "x"), 1, "internal"),
        (fail(500, "x"), 1, "internal"),
        (Reply(422, json.dumps({"detail": [{"loc": ["body", "moves"], "msg": "短すぎます", "type": "x"}]}).encode()), 2, "usage"),
        (Reply(502, b"<html>bad gateway</html>"), 1, "internal"),
    ]
    for reply, exit_code, code in cases:
        code_seen, stdout, stderr = run(["--json", "job", "list"], FakeTransport({("GET", "/api/jobs"): reply}))
        error = envelope(stdout)["error"]
        assert (code_seen, error["code"]) == (exit_code, code), reply.body
        assert set(error) == {"code", "message", "hint", "details"} and stderr == ""
    seen = envelope(run(["--json", "job", "list"], FakeTransport({("GET", "/api/jobs"): cases[0][0]}))[1])["error"]
    assert seen["hint"] == "--replace を付けてください" and seen["details"] == {"lostPages": 1}
    assert "moves: 短すぎます" in envelope(run(["--json", "job", "list"], FakeTransport({("GET", "/api/jobs"): cases[13][0]}))[1])["error"]["message"]


def test_a_failure_without_json_is_a_few_lines_on_stderr():
    transport = FakeTransport({("GET", "/api/jobs"): fail(409, "待ってください。", "conflict", hint="あとで。", details={"a": 1})})
    code, stdout, stderr = run(["job", "list"], transport)
    assert (code, stdout) == (5, "")
    assert stderr == "エラー: 待ってください。（code: conflict）\nヒント: あとで。\n詳細: {\"a\": 1}\n"


def test_usage_errors_exit_2(capsys):
    assert main(["job", "show"]) == 2
    assert "必須の引数がありません: ID" in capsys.readouterr().err
    assert main(["nosuchcommand"]) == 2
    assert main([]) == 2
    assert main(["--help"]) == 0
    assert main(["note", "create", "--title", "t", "--file", "a", "--stdin"]) == 2


@pytest.mark.parametrize("value", ["nan", "inf", "-inf", "0", "-1"])
def test_idle_must_be_a_finite_positive_number(capsys, value):
    assert main(["--idle", value, "status"]) == 2
    assert "--idle" in capsys.readouterr().err


def test_global_options_work_before_and_after_the_command():
    transport = FakeTransport({("GET", "/api/jobs"): []})
    assert envelope(run(["--json", "job", "list"], transport)[1])["data"] == []
    assert envelope(run(["job", "list", "--json"], transport)[1])["data"] == []


def test_the_guide_is_the_documentation_and_the_guide_command_prints_it():
    assert GUIDE == (ROOT / "docs" / "cli.md").read_text(encoding="utf-8")
    code, stdout, _ = run(["guide"], FakeTransport())
    assert code == 0 and stdout.strip() == GUIDE.strip()
    assert envelope(run(["--json", "guide"], FakeTransport())[1])["data"] == {"guide": GUIDE}


def test_home_is_set_for_the_run_and_given_back(tmp_path, monkeypatch):
    before = os.environ["PAPEER_HOME"]
    seen: list[str | None] = []

    def route(body, query):
        seen.append(os.environ.get("PAPEER_HOME"))
        return []

    home = tmp_path / "h"
    assert run(["--home", str(home), "job", "list"], FakeTransport({("GET", "/api/jobs"): route}))[0] == 0
    assert seen == [str(home)]
    assert os.environ["PAPEER_HOME"] == before


# --- job and status ---

def test_job_list_show_and_cancel():
    running = job_state("running", "翻訳中 3/10", 3, 10, kind="translate")
    transport = FakeTransport({
        ("GET", "/api/jobs"): [running],
        ("GET", "/api/jobs/j1"): running,
        ("POST", "/api/jobs/j1/cancel"): {"status": "cancelling"},
    })
    code, stdout, _ = run(["job", "list"], transport)
    assert code == 0 and "translate" in stdout and "3/10" in stdout and "j1" in stdout
    code, stdout, _ = run(["job", "show", "j1", "--json"], transport)
    assert code == 0 and envelope(stdout)["data"]["job_id"] == "j1"
    code, stdout, _ = run(["job", "cancel", "j1", "--json"], transport)
    assert code == 0 and envelope(stdout)["data"] == {"job_id": "j1", "status": "cancelling"}
    assert transport.bodies("POST", "/api/jobs/j1/cancel") == [{}]
    # The start of a running job's ID is enough.
    transport.routes[("GET", "/api/jobs/j")] = fail(404, "ない")
    assert run(["job", "show", "j", "--json"], transport)[0] == 0
    transport.routes[("GET", "/api/jobs")] = [job_state(job_id="j1"), job_state(job_id="j2")]
    assert run(["job", "show", "j", "--json"], transport)[0] == 4  # Two start with it.


def test_job_wait_follows_the_job_and_exits_7_when_it_failed(quick):
    transport = FakeTransport({
        ("GET", "/api/jobs/j1"): Seq([job_state("running", "x", 1, 2), job_state("running", "x", 1, 2),
                                      job_state("failed", error="だめでした")]),
    })
    code, stdout, stderr = run(["job", "wait", "j1"], transport)
    assert code == 7 and "状態: 失敗" in stdout and "だめでした" in stderr
    transport = FakeTransport({("GET", "/api/jobs/j1"): Seq([job_state("running"), job_state("failed", error="だめでした")])})
    code, stdout, _ = run(["--json", "job", "wait", "j1"], transport)
    error = envelope(stdout)["error"]  # One document: the failure, with the job in its details.
    assert code == 7 and error["code"] == "ai-failed" and error["details"]["job"]["status"] == "failed"


def test_job_wait_exit_code_follows_the_outcome_even_when_it_had_ended_already():
    for status, error, expected in (("failed", "だめでした", 7), ("cancelled", "中止しました。", 1), ("succeeded", None, 0)):
        transport = FakeTransport({("GET", "/api/jobs/j1"): job_state(status, error=error)})
        assert run(["job", "wait", "j1"], transport)[0] == expected, status
        # `job show` only says the question was answered.
        assert run(["job", "show", "j1"], transport)[0] == 0


def test_json_output_is_only_the_document_and_quiet_silences_progress(quick):
    def routes():
        # find_job asks first, then the wait polls.
        return {("GET", "/api/jobs/j1"): Seq([job_state("running"), job_state("running", "翻訳中 1/1", 1, 1),
                                              job_state("succeeded", result="終わりました")])}

    code, stdout, stderr = run(["job", "wait", "j1", "--json"], FakeTransport(routes()))
    assert code == 0
    assert envelope(stdout)["data"]["result"] == "終わりました"  # The whole of stdout is one JSON document.
    assert "翻訳中 1/1" in stderr
    code, stdout, stderr = run(["job", "wait", "j1", "--json", "--quiet"], FakeTransport(routes()))
    assert code == 0 and envelope(stdout)["data"]["status"] == "succeeded" and stderr == ""


def test_ctrl_c_while_waiting_for_somebody_elses_job_does_not_cancel_it(quick):
    # The first request (find_job) finds it running; the next one (the first poll) is interrupted.
    transport = FakeTransport({
        ("GET", "/api/jobs/j1"): Seq([job_state("running", "処理中", 1, 5), KeyboardInterrupt()]),
        ("POST", "/api/jobs/j1/cancel"): {"status": "cancelling"},
    })
    code, stdout, _ = run(["--json", "job", "wait", "j1"], transport)
    assert code == 130 and envelope(stdout)["error"]["code"] == "interrupted"
    assert "ジョブはそのまま続きます" in envelope(stdout)["error"]["message"]
    assert transport.bodies("POST", "/api/jobs/j1/cancel") == []


@pytest.mark.parametrize("command", [["job", "list"], ["job", "show", "j1"], ["job", "wait", "j1"], ["job", "cancel", "j1"]])
def test_job_commands_do_not_start_a_sidecar(tmp_path, monkeypatch, command):
    monkeypatch.setenv("PAPEER_HOME", str(tmp_path / "empty"))

    def boom(*args, **kwargs):
        raise AssertionError("a sidecar was started")

    code, _, stderr = run(command, connector=Connector(Options(), popen=boom))
    assert code == 3 and "Papeer が起動していません。" in stderr
    # A job is gone with its sidecar: what to do instead.
    assert ("同じ translate／summarize コマンドをもう一度実行" in stderr) is (command[1] in ("show", "wait"))


def test_status_merges_the_sidecars_own_account_of_itself():
    transport = FakeTransport({
        ("POST", "/api/commands/status"): answer({
            "sidecar": {"launcher": "cli", "version": "0.2.0", "home": "D:/lib"},
            "libraries": [{"id": "L", "title": "論文", "storage": "local", "items": 3, "pendingUploads": 0, "conflicts": 2}],
            "jobs": []}),
        ("GET", "/api/instance"): {"pid": 42, "launcher": "cli", "data_dir": "D:/lib", "port": 5000, "version": "0.2.0", "idle_exit": 10.0},
    })
    code, stdout, stderr = run(["status"], transport)
    assert code == 0 and "ヘッドレス" in stdout and "5000" in stdout and "pid 42" in stdout and "なし" in stdout
    assert "競合が 2 件" in stderr
    data = envelope(run(["--json", "status"], transport)[1])["data"]
    assert data["sidecar"] == {"launcher": "cli", "version": "0.2.0", "home": "D:/lib", "pid": 42, "port": 5000, "idleExit": 10.0}
    assert envelope(run(["--json", "status"], transport)[1])["warnings"] == [stderr.strip().removeprefix("警告: ")]


def test_status_starts_a_sidecar_like_any_read_unless_told_not_to(tmp_path, monkeypatch):
    monkeypatch.setenv("PAPEER_HOME", str(tmp_path / "empty"))
    started = []

    def popen(*args, **kwargs):
        started.append(args)
        raise OSError("not here")

    code, stdout, _ = run(["status", "--json"], connector=Connector(Options(), popen=popen))
    assert code == 3 and started and envelope(stdout)["error"]["code"] == "no-sidecar"
    started.clear()
    code, stdout, _ = run(["status", "--json", "--no-spawn"], connector=Connector(Options(no_spawn=True), popen=popen))
    assert code == 3 and not started and envelope(stdout)["error"]["code"] == "no-sidecar"


# --- run_job ---

def make_session(transport) -> Session:
    return Session(transport, Target(base_url="x", pid=1))


def submit_j1(session: Session) -> str:
    return session.post("/api/x")["job_id"]


def test_progress_is_one_redrawn_line_on_a_terminal():
    states = Seq([job_state("running", "処理中", 5, 10), job_state("running", "処理中", 10, 10), job_state("succeeded")])
    transport = FakeTransport({("POST", "/api/x"): {"job_id": "j1"}, ("GET", "/api/jobs/j1"): states})
    stdout, stderr = io.StringIO(), io.StringIO()
    out = Output(stdout, stderr, progress_tty=True)
    done = run_job(make_session(transport), submit_j1, out=out, sleep=lambda _s: None)
    assert done.succeeded
    assert "[#####-----] 5/10 処理中" in stderr.getvalue() and "[##########] 10/10 処理中" in stderr.getvalue()
    assert stderr.getvalue().count("\n") == 0 and stderr.getvalue().endswith("\r")  # Redrawn in place, cleared at the end.
    assert stdout.getvalue() == ""


def test_progress_without_a_terminal_is_a_line_per_change_on_stderr():
    states = Seq([job_state("running", "a"), job_state("running", "a"), job_state("running", "b"), job_state("succeeded")])
    transport = FakeTransport({("POST", "/api/x"): {"job_id": "j1"}, ("GET", "/api/jobs/j1"): states})
    stderr = io.StringIO()
    run_job(make_session(transport), submit_j1, out=Output(io.StringIO(), stderr), sleep=lambda _s: None)
    assert stderr.getvalue() == "a\nb\n"
    # With --json even a terminal gets lines, not a redrawn bar.
    stderr = io.StringIO()
    transport = FakeTransport({("POST", "/api/x"): {"job_id": "j1"},
                               ("GET", "/api/jobs/j1"): Seq([job_state("running", "a", 1, 2), job_state("succeeded")])})
    run_job(make_session(transport), submit_j1, out=Output(io.StringIO(), stderr, json_mode=True, progress_tty=True),
            sleep=lambda _s: None)
    assert stderr.getvalue() == "a\n"


def test_ctrl_c_cancels_the_job_and_exits_130():
    transport = FakeTransport({
        ("POST", "/api/x"): {"job_id": "j1"},
        ("GET", "/api/jobs/j1"): Seq([job_state("running", "処理中", 1, 5), job_state("running", "止めています"),
                                      job_state("cancelled", error="中止しました。")]),
        ("POST", "/api/jobs/j1/cancel"): {"status": "cancelling"},
    })
    interrupts = iter([True])

    def sleep(_seconds):
        if next(interrupts, False):
            raise KeyboardInterrupt

    stderr = io.StringIO()
    with pytest.raises(Interrupted) as raised:
        run_job(make_session(transport), submit_j1, out=Output(io.StringIO(), stderr), sleep=sleep)
    assert raised.value.exit_code == 130 and raised.value.code == "interrupted"
    assert transport.bodies("POST", "/api/jobs/j1/cancel") == [{}]
    assert "中止しています…（もう一度 Ctrl+C で強制終了）" in stderr.getvalue()


def test_run_job_without_cancel_on_interrupt_only_stops_waiting():
    transport = FakeTransport({("GET", "/api/jobs/j1"): job_state("running", "処理中"),
                               ("POST", "/api/jobs/j1/cancel"): {"status": "cancelling"}})

    def interrupt(_seconds):
        raise KeyboardInterrupt

    with pytest.raises(Interrupted) as raised:
        run_job(make_session(transport), lambda session: "j1", out=Output(io.StringIO(), io.StringIO()),
                sleep=interrupt, cancel_on_interrupt=False)
    assert raised.value.exit_code == 130 and transport.bodies("POST", "/api/jobs/j1/cancel") == []


def test_a_second_ctrl_c_exits_at_once():
    def interrupted(body, query):
        return KeyboardInterrupt()

    transport = FakeTransport({
        ("POST", "/api/x"): {"job_id": "j1"},
        ("GET", "/api/jobs/j1"): interrupted,
        ("POST", "/api/jobs/j1/cancel"): {"status": "cancelling"},
    })
    with pytest.raises(Interrupted) as raised:
        run_job(make_session(transport), submit_j1, out=Output(io.StringIO(), io.StringIO()), sleep=lambda _s: None)
    assert raised.value.exit_code == 130 and "強制終了" in raised.value.message
    assert len(transport.bodies("POST", "/api/jobs/j1/cancel")) == 1


def test_ctrl_c_gives_up_waiting_for_a_job_that_will_not_stop():
    transport = FakeTransport({
        ("POST", "/api/x"): {"job_id": "j1"},
        ("GET", "/api/jobs/j1"): job_state("running", "止まりません"),
        ("POST", "/api/jobs/j1/cancel"): {"status": "cancelling"},
    })
    clock = [0.0]
    raised_once = [False]

    def sleep(seconds):
        clock[0] += seconds
        if not raised_once[0]:
            raised_once[0] = True
            raise KeyboardInterrupt

    with pytest.raises(Interrupted) as raised:
        run_job(make_session(transport), submit_j1, out=Output(io.StringIO(), io.StringIO()), sleep=sleep,
                clock=lambda: clock[0], poll_interval=1.0, cancel_wait=30.0)
    assert "まだ止まっていません" in raised.value.message and raised.value.exit_code == 130
    assert 30 <= clock[0] <= 40


class FakeConnector:
    """connect() hands out the given transports in turn; a session is alive while its pid is `alive_pid`."""

    def __init__(self, *transports) -> None:
        self.transports = list(transports)
        self.connects = 0
        self.alive_pid = 1
        self.patience: list[float] = []

    def connect(self, patience: float = 0.0, spawn: bool = True) -> Session:
        self.patience.append(patience)
        transport = self.transports.pop(0)
        self.connects += 1
        return Session(transport, Target(base_url="x", pid=self.connects, launcher="cli"), self)

    def alive(self, target: Target) -> bool:
        return target.pid == self.alive_pid


def gone(connector: FakeConnector, error: Any):
    """A route that, when asked, makes the first sidecar a dead one (the second is the one serving) and fails."""
    def route(body, query):
        connector.alive_pid = 2
        return error
    return route


def job_ok(job_id: str) -> dict:
    return {("POST", "/api/x"): {"job_id": job_id},
            ("GET", f"/api/jobs/{job_id}"): job_state("succeeded", job_id=job_id)}


def follow(connector: FakeConnector, **options) -> tuple[Any, str]:
    """run_job on the connector's first sidecar; the finished job and what went to stderr."""
    stderr = io.StringIO()
    job = run_job(connector.connect(), submit_j1, out=Output(io.StringIO(), stderr), **options)
    return job, stderr.getvalue()


def test_a_dropped_connection_to_a_gone_sidecar_starts_the_work_again_on_the_next(quick):
    connector = FakeConnector()
    first = FakeTransport({
        ("POST", "/api/x"): {"job_id": "old"},
        ("GET", "/api/jobs/old"): gone(connector, ConnectionLost("reset")),
    })
    second = FakeTransport(job_ok("new"))
    connector.transports = [first, second]
    job, stderr = follow(connector)
    assert job.succeeded and job.restarts == 1
    assert connector.connects == 2
    assert first.bodies("POST", "/api/x") and second.bodies("POST", "/api/x")
    assert "接続し直して同じ処理をやり直します" in stderr


def test_a_job_cancelled_by_a_handover_is_started_again_but_a_cancel_in_the_window_is_not(quick):
    connector = FakeConnector()
    first = FakeTransport({
        ("POST", "/api/x"): {"job_id": "old"},
        ("GET", "/api/jobs/old"): gone(connector, job_state("cancelled", job_id="old", error="翻訳を中止しました。")),
    })
    connector.transports = [first, FakeTransport(job_ok("new"))]
    assert follow(connector)[0].succeeded
    # The sidecar is still there: somebody cancelled in the window. No second request.
    connector = FakeConnector()
    only = FakeTransport({
        ("POST", "/api/x"): {"job_id": "old"},
        ("GET", "/api/jobs/old"): job_state("cancelled", job_id="old", error="翻訳を中止しました。"),
    })
    connector.transports = [only]
    job, _ = follow(connector)
    assert job.status == "cancelled" and job.error == "翻訳を中止しました。" and connector.connects == 1


def test_no_resume_reports_the_loss_and_reconnects_are_bounded(quick):
    connector = FakeConnector()
    first = FakeTransport({
        ("POST", "/api/x"): {"job_id": "old"},
        ("GET", "/api/jobs/old"): gone(connector, ConnectionLost("reset")),
    })
    connector.transports = [first]
    with pytest.raises(CliError) as raised:
        follow(connector, reconnects=0)
    assert "sidecar が終了しました" in raised.value.message and connector.connects == 1
    # Every sidecar dies under the job: after two more starts the CLI gives up.
    connector = FakeConnector()

    def dying(pid):
        def route(body, query):
            connector.alive_pid = pid + 1
            return ConnectionLost("reset")
        return FakeTransport({("POST", "/api/x"): {"job_id": f"j{pid}"}, ("GET", f"/api/jobs/j{pid}"): route})

    connector.transports = [dying(1), dying(2), dying(3), dying(4)]
    with pytest.raises(CliError) as raised:
        follow(connector)
    assert connector.connects == 3 and "2回まで" in raised.value.message


def test_a_connection_that_fails_while_the_sidecar_is_alive_is_an_error_after_a_while(quick):
    connector = FakeConnector()
    transport = FakeTransport({
        ("POST", "/api/x"): {"job_id": "j1"},
        ("GET", "/api/jobs/j1"): ConnectionLost("timed out"),
    })
    connector.transports = [transport]
    with pytest.raises(CliError) as raised:
        follow(connector)
    assert "timed out" in raised.value.message and connector.connects == 1
    assert len(transport.paths("GET")) == jobs.MAX_SILENT_POLLS  # Polls only, each one a try.


def test_a_request_is_sent_again_on_the_new_sidecar_once_the_old_is_gone_or_closing():
    connector = FakeConnector()
    old = FakeTransport({("GET", "/api/jobs"): gone(connector, ConnectionLost("refused"))})
    new = FakeTransport({("GET", "/api/jobs"): []})
    connector.transports = [old, new]
    session = connector.connect()
    assert session.get("/api/jobs") == [] and connector.connects == 2
    # 503 sidecar_closing is reconnected whether or not discovery has caught up.
    connector = FakeConnector()
    closing = FakeTransport({("GET", "/api/jobs"): fail(503, "終了処理に入っています", "sidecar_closing")})
    connector.transports = [closing, FakeTransport({("GET", "/api/jobs"): []})]
    assert connector.connect().get("/api/jobs") == [] and connector.connects == 2
    # A sidecar that is alive but did not answer is not replaced.
    connector = FakeConnector()
    connector.transports = [FakeTransport({("GET", "/api/jobs"): ConnectionLost("timed out")})]
    with pytest.raises(ConnectionLost):
        connector.connect().get("/api/jobs")
    assert connector.connects == 1


# --- Connector ---

@pytest.fixture
def root(tmp_path, monkeypatch) -> Path:
    """The library's folder for the Connector tests (`<PAPEER_HOME>/library`)."""
    home = (tmp_path / "home").resolve()
    monkeypatch.setenv("PAPEER_HOME", str(home))
    return home / "library"


def write_file(folder: Path, *, token: str = "tok", port: int = 4242, launcher: str = "app", pid: int | None = None) -> None:
    discovery.write_instance(folder, discovery.InstanceInfo(
        pid=os.getpid() if pid is None else pid, port=port, token=token, launcher=launcher, data_dir=str(folder),
        version="0.2.0", started_at=0.0))


def factory_for(answers: dict[int, Any]):
    """transport_factory whose sidecars answer GET /api/instance by port: a dict, a Reply, or nothing (refused)."""
    def make(base_url: str, token: str | None):
        port = int(base_url.rsplit(":", 1)[1])

        class Transport:
            def request(self, method, path, *, body=None, query=None, timeout=30.0):
                answer_ = answers.get(port)
                if answer_ is None:
                    raise ConnectionLost("refused")
                return answer_ if isinstance(answer_, Reply) else ok(answer_)

        return Transport()
    return make


def instance_answer(folder: Path, **changes) -> dict:
    return {"pid": os.getpid(), "launcher": "app", "data_dir": str(folder), "port": 4242, "version": "0.2.0",
            "idle_exit": None, **changes}


def test_discovery_accepts_only_a_file_the_sidecar_bears_out(root, tmp_path):
    options = Options(no_spawn=True)
    assert Connector(options).find() is None  # No file.
    write_file(root)
    cases = [
        (None, False),  # Nobody listens (a killed sidecar's file).
        (instance_answer(root, pid=os.getpid() + 1), False),  # Another program on that port.
        (instance_answer(root, data_dir=str(tmp_path / "other")), False),  # Another library.
        (fail(401, "認証が必要です"), False),  # Another token.
        (fail(503, "終了処理に入っています", "sidecar_closing"), False),
        (instance_answer(root), True),
    ]
    for answer_, usable in cases:
        found = Connector(options, transport_factory=factory_for({4242: answer_})).find()
        assert (found is not None) is usable, answer_
    found = Connector(options, transport_factory=factory_for({4242: instance_answer(root)})).find()
    assert found is not None
    assert (found.pid, found.port, found.launcher, found.token, found.version) == (os.getpid(), 4242, "app", "tok", "0.2.0")
    # A file naming a pid that is certainly gone is not even asked.
    write_file(root, pid=2**31 - 2)
    asked = []

    def spy(base_url, token):
        asked.append(base_url)
        return factory_for({4242: instance_answer(root)})(base_url, token)

    assert Connector(options, transport_factory=spy).find() is None and asked == []


def test_explicit_url_and_token_are_used_as_given(monkeypatch):
    seen = []

    def make(base_url, token):
        seen.append((base_url, token))
        return FakeTransport({("GET", "/api/instance"): {"pid": 9, "launcher": "dev", "data_dir": "d", "port": 8000,
                                                         "version": "v", "idle_exit": None}})

    monkeypatch.setenv("PAPEER_TOKEN", "from-env")
    session = Connector(Options(url="http://127.0.0.1:8000/"), transport_factory=make).connect()
    assert seen == [("http://127.0.0.1:8000", "from-env")] and session.target.launcher == "dev"
    session = Connector(Options(url="http://h:1", token="given"), transport_factory=make).connect()
    assert seen[-1] == ("http://h:1", "given")
    monkeypatch.setenv("PAPEER_CLI_URL", "http://env:2")
    Connector(Options(), transport_factory=make).connect()
    assert seen[-1] == ("http://env:2", "from-env")

    def refused(base_url, token):
        return FakeTransport({("GET", "/api/instance"): ConnectionLost("refused")})

    with pytest.raises(CliError) as raised:
        Connector(Options(url="http://127.0.0.1:1"), transport_factory=refused).connect()
    assert raised.value.exit_code == 3 and raised.value.code == "no-sidecar"


class FakeProcess:
    def __init__(self, codes: list[int | None]) -> None:
        self.codes = list(codes)
        self.killed = False

    def poll(self):
        return self.codes.pop(0) if len(self.codes) > 1 else self.codes[0]

    def kill(self) -> None:
        self.killed = True


class Spawner:
    """A popen that records what it was given and plays the sidecar: writes the discovery file with the token it got."""

    def __init__(self, folder: Path, *, behave: str = "listen", codes: list[int | None] | None = None) -> None:
        self.folder = folder
        self.behave = behave
        self.calls: list[dict[str, Any]] = []
        self.process = FakeProcess(codes if codes is not None else [None])

    def __call__(self, command, **kwargs):
        self.calls.append({"command": command, **kwargs})
        if self.behave == "listen":
            write_file(self.folder, token=kwargs["env"]["PAPEER_TOKEN"], launcher="cli")
        return self.process


def test_a_headless_sidecar_is_started_with_its_token_and_found_by_it(root, monkeypatch):
    monkeypatch.setenv("PAPEER_WATCH_STDIN", "1")
    monkeypatch.setenv("PAPEER_PORT", "9999")
    spawner = Spawner(root)
    notes: list[str] = []
    connector = Connector(Options(idle=7), transport_factory=factory_for({4242: instance_answer(root, launcher="cli")}),
                          popen=spawner, sleep=lambda _s: None, notify=notes.append)
    session = connector.connect()
    assert session.target.spawned and session.target.launcher == "cli" and session.target.port == 4242
    (call,) = spawner.calls
    env = call["env"]
    assert call["command"][-2:] == ["-m", "sidecar"] and call["cwd"] == str(ROOT)
    assert (env["PAPEER_PORT"], env["PAPEER_LAUNCHER"], env["PAPEER_IDLE_EXIT"]) == ("0", "cli", "7")
    assert "PAPEER_DATA_DIR" not in env
    assert env["PAPEER_HOME"] == os.environ["PAPEER_HOME"]  # The child finds this run's device folder and locks.
    assert len(env["PAPEER_TOKEN"]) == 64 and "PAPEER_WATCH_STDIN" not in env
    assert (call["stdin"], call["stdout"], call["stderr"]) == (subprocess.DEVNULL,) * 3
    assert ("creationflags" in call) is (os.name == "nt") and ("start_new_session" in call) is (os.name != "nt")
    assert notes == ["ヘッドレスの Papeer を起動しています…"]


def test_a_file_with_another_token_is_not_taken_for_the_started_sidecar(root):
    # A stale file of a dead sidecar, and a spawn that never listens: the wait ends in the timeout.
    clock = [0.0]

    def sleep(seconds):
        clock[0] += seconds

    spawner = Spawner(root, behave="silent")
    write_file(root, token="someone-else")
    connector = Connector(Options(), transport_factory=factory_for({4242: None}), popen=spawner,
                          clock=lambda: clock[0], sleep=sleep)
    with pytest.raises(CliError) as raised:
        connector.connect()
    assert raised.value.exit_code == 3 and "60 秒" in raised.value.message and "sidecar.log" in raised.value.message
    assert spawner.process.killed


def test_a_child_that_lost_the_library_goes_back_to_discovery(root):
    spawner = Spawner(root, behave="silent", codes=[4])

    def sleep(_seconds):
        write_file(root, token="the-window", launcher="app")  # The window's sidecar finishes starting.

    connector = Connector(Options(), transport_factory=factory_for({4242: instance_answer(root)}), popen=spawner, sleep=sleep)
    session = connector.connect()
    assert len(spawner.calls) == 1 and not session.target.spawned and session.target.launcher == "app"


def test_a_child_that_fails_for_another_reason_is_an_error_naming_the_log(root):
    spawner = Spawner(root, behave="silent", codes=[1])
    connector = Connector(Options(), transport_factory=factory_for({}), popen=spawner, sleep=lambda _s: None)
    with pytest.raises(CliError) as raised:
        connector.connect()
    assert raised.value.exit_code == 3 and "終了コード 1" in raised.value.message and "sidecar.log" in raised.value.message


def test_the_child_always_gets_the_absolute_library_folder(tmp_path, monkeypatch):
    # PAPEER_HOME relative: this process resolves it against its working directory, but the child runs in
    # the repository (or the exe's folder), where the same text would be another home.
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("PAPEER_HOME", "rel/home")
    home = (tmp_path / "rel" / "home").resolve()
    folder = home / "library"
    spawner = Spawner(folder)
    connector = Connector(Options(), transport_factory=factory_for({4242: instance_answer(folder, launcher="cli")}),
                          popen=spawner, sleep=lambda _s: None)
    assert connector.connect().target.spawned
    (call,) = spawner.calls
    assert call["env"]["PAPEER_HOME"] == str(home) and Path(call["env"]["PAPEER_HOME"]).is_absolute()
    assert call["cwd"] != str(tmp_path)


def test_no_spawn_never_starts_a_process(root):
    spawner = Spawner(root)
    connector = Connector(Options(no_spawn=True), transport_factory=factory_for({}), popen=spawner)
    with pytest.raises(CliError) as raised:
        connector.connect()
    assert raised.value.exit_code == 3 and raised.value.message == "Papeer が起動していません。" and spawner.calls == []
    assert "--no-spawn" in (raised.value.hint or "")
    # A command that never starts one has nothing to suggest.
    with pytest.raises(CliError) as raised:
        connector.connect(spawn=False)
    assert raised.value.hint is None


# --- server stop ---

def test_server_stop_refuses_a_window_and_stops_a_cli_sidecar():
    window = FakeTransport({("GET", "/api/instance"): {"pid": 1, "launcher": "app", "data_dir": "d", "port": 1, "version": "v"}})

    class WindowConnector(FakeConnector):
        def connect(self, patience=0.0, spawn=True):
            assert spawn is False
            return Session(window, Target(base_url="x", pid=1, launcher="app"), self)

    code, stdout, _ = run(["--json", "server", "stop"], connector=WindowConnector())
    assert code == 1 and "ウィンドウを閉じてください" in envelope(stdout)["error"]["message"]
    assert not any(c["path"] == "/shutdown" for c in window.calls)
    cli = FakeTransport({
        ("GET", "/api/instance"): {"pid": 1, "launcher": "cli", "data_dir": "d", "port": 1, "version": "v"},
        ("POST", "/shutdown"): {"status": "shutting down"},
    })

    class StopConnector(FakeConnector):
        def connect(self, patience=0.0, spawn=True):
            assert spawn is False
            return Session(cli, Target(base_url="x", pid=1, launcher="cli"), self)

        def wait_gone(self, target, seconds):
            return True

    code, stdout, _ = run(["server", "stop", "--json"], connector=StopConnector())
    assert code == 0 and envelope(stdout)["data"] == {"running": True, "stopped": True, "pid": 1} and "/shutdown" in cli.paths("POST")


# --- Output ---

def test_table_aligns_wide_characters_and_page_ranges_compact():
    text = table([["日本語", "x"], ["ab", "y"]], ["名前", "値"])
    lines = text.splitlines()
    # The second column starts at the same column on every line: 6 (the widest cell) + the 2-column gap.
    assert [display_width(line[:-1]) for line in lines] == [8, 8, 8]
    assert page_ranges([5, 1, 2, 3, 3, 9]) == "1-3,5,9" and page_ranges([]) == ""
    assert table([["a\nb", "c"]]) == "a b  c"  # A line break in a cell would break the row.


def test_a_pipe_is_written_in_utf8_even_when_the_console_code_page_is_not(monkeypatch):
    out_bytes, err_bytes = io.BytesIO(), io.BytesIO()
    monkeypatch.setattr(sys, "stdout", io.TextIOWrapper(out_bytes, encoding="cp932", newline="\n"))
    monkeypatch.setattr(sys, "stderr", io.TextIOWrapper(err_bytes, encoding="cp932", newline="\n"))
    out = Output.for_process()
    out.emit(None, "論文①")
    out.error("失敗")
    sys.stdout.flush()
    sys.stderr.flush()
    assert out_bytes.getvalue() == "論文①\n".encode("utf-8")
    assert err_bytes.getvalue() == "エラー: 失敗\n".encode("utf-8")


@pytest.mark.skipif(sys.platform != "win32", reason="the console's code page is Windows'")
@pytest.mark.parametrize(("code_page", "escaped"), [(932, True), (437, True), (65001, False), (0, False)])
def test_json_is_ascii_when_the_console_code_page_would_garble_it(monkeypatch, code_page, escaped):
    import ctypes
    monkeypatch.setattr(ctypes.windll.kernel32, "GetConsoleOutputCP", lambda: code_page, raising=False)
    for emit in (lambda out: out.emit({"title": "論文"}), lambda out: out.error("失敗")):
        stdout = io.StringIO()
        emit(Output(stdout, io.StringIO(), json_mode=True))
        assert stdout.getvalue().isascii() is escaped
        assert ("論文" in str(envelope(stdout.getvalue()))) or ("失敗" in str(envelope(stdout.getvalue())))


def test_standard_input_is_read_as_utf8_whatever_the_console_code_page_is():
    stdin = io.TextIOWrapper(io.BytesIO("\ufeff論文①\n".encode("utf-8")), encoding="cp932")
    assert Output(io.StringIO(), io.StringIO(), stdin).read_input() == "論文①\n"
    with pytest.raises(UnicodeDecodeError):
        Output(io.StringIO(), io.StringIO(), io.TextIOWrapper(io.BytesIO(b"\xff\xfe"), encoding="utf-8")).read_input()


# --- What the CLI imports ---

def test_importing_the_cli_does_not_load_the_apps_heavy_packages():
    code = ("import sys, papeer.cli.main, papeer.cli.commands, papeer.cli.connect, papeer.cli.jobs, papeer.cli.guide\n"
            "heavy = ('fastapi', 'uvicorn', 'starlette', 'pydantic', 'fitz', 'pymupdf', 'PIL', 'fontTools', "
            "'pypdfium2', 'sidecar', 'httpx', 'anyio', 'winrt')\n"
            "print(sorted(m for m in sys.modules if m.split('.')[0] in heavy))\n"
            "print(sorted(m for m in sys.modules if m.startswith('papeer.') and not m.startswith('papeer.cli')))")
    result = subprocess.run([sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr
    heavy, papeer_modules = result.stdout.strip().splitlines()
    assert heavy == "[]"
    allowed = {"papeer.infra", "papeer.infra.instance", "papeer.infra.paths", "papeer.infra.fileio", "papeer.infra.file_lock",
               "papeer.infra.device_authority", "papeer.infra.errors"}
    assert set(eval(papeer_modules)) <= allowed, papeer_modules
