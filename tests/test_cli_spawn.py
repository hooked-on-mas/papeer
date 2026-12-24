"""papeer-cli as a real process: it starts a headless sidecar, reuses a running one, and the sidecar leaves by
itself. The in-process parts are in tests/test_cli.py.

`python -m sidecar` runs through the virtual environment's python.exe, a launcher on Windows that starts the
interpreter as a child: Popen.pid is not the sidecar's pid, the discovery file's is (as in
tests/lifecycle/test_sidecar_instance.py), and that is the pid cleaned up here.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

import pytest

from papeer.cli.connect import Connector, Options
from papeer.infra import instance as discovery
from papeer.infra.instance import LibraryLock

from _cli_harness import Harness
from _isolation import point_pc_folders

ROOT = Path(__file__).resolve().parents[1]


def cli_environment(tmp_path: Path, monkeypatch) -> dict[str, str]:
    """The environment of the CLI (and of the sidecar it starts) on this test's own PC folders and library;
    the test process itself, which reads the discovery file, is pointed at the same ones."""
    env = {name: value for name, value in os.environ.items()
           if not name.upper().startswith(("PAPEER_", "PAPERDESK_", "VIRTUAL_ENV"))}
    point_pc_folders(env.__setitem__, tmp_path / "pc")
    point_pc_folders(monkeypatch.setenv, tmp_path / "pc")
    env.update(PYTHONUTF8="1")
    return env


def run_cli(env: dict[str, str], *args: str, timeout: float = 120.0, stdin: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-m", "papeer.cli", *args], cwd=ROOT, env=env, capture_output=True,
                          text=True, encoding="utf-8", timeout=timeout, input=stdin,
                          stdin=None if stdin is not None else subprocess.DEVNULL)


def end_sidecar(root: Path) -> None:
    """Whatever sidecar the discovery file names is ended (the test failed before it left)."""
    info = discovery.read_instance(root)
    if info is not None and discovery.holder_alive_hint(info):
        try:
            os.kill(info.pid, signal.SIGTERM)  # Windows: TerminateProcess.
        except OSError:
            pass


def wait_for(condition, timeout: float, what: str):
    deadline = time.monotonic() + timeout
    while True:
        value = condition()
        if value:
            return value
        assert time.monotonic() < deadline, f"timed out waiting for {what}"
        time.sleep(0.1)


def has_ended(info: discovery.InstanceInfo) -> bool:
    if os.name != "nt":
        # Started by this very process, it stays listed after its end until it is waited for.
        try:
            os.waitpid(info.pid, os.WNOHANG)
        except ChildProcessError:
            pass
    return not discovery.holder_alive_hint(info)


def assert_lock_is_free(root: Path, timeout: float = 5.0) -> None:
    """The library's lock can be taken (a sidecar that has just left may hold it a moment longer: on Windows
    the handle goes when the process has really ended), within `timeout` seconds."""
    deadline = time.monotonic() + timeout
    attempts = 0
    while True:
        attempts += 1
        lock = LibraryLock()
        if lock.try_acquire(root):
            lock.release()
            return
        if time.monotonic() >= deadline:
            info = discovery.read_instance(root)
            holder = (f"discovery file: pid {info.pid} ({info.launcher}), "
                      f"{'alive' if discovery.holder_alive_hint(info) else 'gone'}" if info else "no discovery file")
            pytest.fail(f"the library's lock was still held after {attempts} tries in {timeout:g} s; {holder}")
        time.sleep(0.1)


def start_headless(idle: float) -> list[str]:
    """Start a headless sidecar as the CLI does (the Connector, which a command that needs a library starts
    one with); what it told the user."""
    told: list[str] = []
    assert Connector(Options(idle=idle), notify=told.append).connect().target.spawned
    return told


def test_the_cli_starts_a_headless_sidecar_and_it_leaves_by_itself(tmp_path, monkeypatch):
    env = cli_environment(tmp_path, monkeypatch)
    root = Path(env["PAPEER_HOME"]).resolve() / "library"
    try:
        assert any("起動しています" in line for line in start_headless(2))
        info = discovery.read_instance(root)
        assert info is not None and info.launcher == "cli" and info.token and len(info.token) == 64
        # Nothing is asked of it any more: it removes its file and frees the library on its own.
        wait_for(lambda: discovery.read_instance(root) is None, 40, "the sidecar to leave")
        wait_for(lambda: has_ended(info), 20, "its process to end")
        assert_lock_is_free(root)
    finally:
        end_sidecar(root)


def test_a_command_uses_the_running_sidecar_and_server_stop_ends_it(tmp_path, monkeypatch):
    env = cli_environment(tmp_path, monkeypatch)
    root = Path(env["PAPEER_HOME"]).resolve() / "library"
    try:
        start_headless(30)
        started = discovery.read_instance(root)
        assert started is not None
        listed = run_cli(env, "--json", "job", "list")
        assert listed.returncode == 0, listed.stderr
        assert json.loads(listed.stdout) == {"ok": True, "data": [], "sync": {"state": "none", "pending": 0},
                                             "warnings": []}  # stdout is the document and nothing else.
        assert "起動しています" not in listed.stderr  # Not started again.
        status = run_cli(env, "--json", "--no-spawn", "status")
        assert status.returncode == 0, status.stderr
        sidecar = json.loads(status.stdout)["data"]["sidecar"]
        assert sidecar["pid"] == started.pid and sidecar["launcher"] == "cli"
        assert sidecar["idleExit"] == 30.0  # The --idle of the one that started it.
        assert discovery.read_instance(root) == started
        stopped = run_cli(env, "--json", "server", "stop")
        assert stopped.returncode == 0, stopped.stderr
        assert json.loads(stopped.stdout)["data"]["stopped"] is True
        wait_for(lambda: discovery.read_instance(root) is None, 20, "the discovery file to go")
        assert_lock_is_free(root)
        # With nothing running, stop is a no-op that starts nothing.
        again = run_cli(env, "--json", "server", "stop")
        assert again.returncode == 0 and json.loads(again.stdout)["data"]["running"] is False
    finally:
        end_sidecar(root)


def test_the_cli_talks_to_a_window_sidecar_that_took_over_from_its_own(tmp_path, monkeypatch):
    env = cli_environment(tmp_path, monkeypatch)
    root = Path(env["PAPEER_HOME"]).resolve() / "library"
    window = None
    try:
        start_headless(60)
        headless = discovery.read_instance(root)
        assert headless is not None and headless.launcher == "cli"
        # The window starts: its sidecar asks the headless one to shut down and takes the library over.
        window = subprocess.Popen([sys.executable, "-m", "sidecar"], cwd=ROOT, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  env={**env, "PAPEER_LAUNCHER": "app", "PAPEER_PORT": "0", "PAPEER_TOKEN": "window-token"})
        info = wait_for(lambda: (i := discovery.read_instance(root)) is not None and i.pid != headless.pid and i, 90,
                        "the window's discovery file")
        assert info.launcher == "app" and info.token == "window-token"
        # The CLI follows the file to it (verified with its token) and starts nothing.
        result = run_cli(env, "--json", "--no-spawn", "job", "list", timeout=60)
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout)["data"] == []
        status = json.loads(run_cli(env, "--json", "--no-spawn", "status").stdout)["data"]["sidecar"]
        assert status["launcher"] == "app" and status["pid"] == info.pid
        # It does not stop a window's sidecar.
        stop = run_cli(env, "--json", "server", "stop")
        assert stop.returncode == 1 and "ウィンドウ" in json.loads(stop.stdout)["error"]["message"]
        assert discovery.read_instance(root) == info
    finally:
        end_sidecar(root)
        if window is not None:
            try:
                window.wait(30)
            except subprocess.TimeoutExpired:
                window.kill()
                window.wait(30)


def test_no_spawn_without_a_sidecar_exits_3_and_starts_nothing(tmp_path, monkeypatch):
    env = cli_environment(tmp_path, monkeypatch)
    root = Path(env["PAPEER_HOME"]).resolve() / "library"
    try:
        result = run_cli(env, "--no-spawn", "--json", "job", "list")
        assert result.returncode == 3
        error = json.loads(result.stdout)["error"]  # With --json a failure is a document on stdout, too.
        assert error["code"] == "no-sidecar" and error["message"] == "Papeer が起動していません。" and result.stderr == ""
        assert discovery.read_instance(root) is None
        assert_lock_is_free(root)
    finally:
        end_sidecar(root)


@pytest.mark.skipif(os.name != "nt", reason="the Windows console code page")
def test_output_to_a_pipe_is_utf8(tmp_path, monkeypatch):
    # PYTHONUTF8 off: a pipe's encoding is then the ANSI code page (cp932 on a Japanese Windows).
    env = cli_environment(tmp_path, monkeypatch)
    env.pop("PYTHONUTF8")
    result = subprocess.run([sys.executable, "-m", "papeer.cli", "--no-spawn", "job", "list"], cwd=ROOT, env=env,
                            capture_output=True)
    assert result.returncode == 3
    assert "Papeer が起動していません。" in result.stderr.decode("utf-8")


def test_a_library_session_through_the_program_with_pipes(tmp_path, monkeypatch):
    """papeer-cli as a script would use it: each command a process, the note text through a pipe, the answer
    one JSON document on stdout, the exit code as the contract says. The library and the stand-in AI are the
    harness's; the commands are real processes."""
    harness = Harness(tmp_path, monkeypatch)
    try:
        harness.start()
        env = {**os.environ, "PYTHONUTF8": "1"}
        paper = json.loads(run_cli(env, "--json", "add", str(ROOT / "tests" / "fixtures" / "sample.pdf")).stdout)["data"][0]["id"]
        translated = run_cli(env, "--json", "translate", paper, "--pages", "1")
        assert translated.returncode == 0 and translated.stderr.strip() and json.loads(translated.stdout)["data"]["registered"] is True
        made = run_cli(env, "--json", "note", "create", "--title", "メモ", "--owner", paper, "--stdin", stdin="# 日本語の見出し\n本文\n")
        assert made.returncode == 0, made.stderr
        note = json.loads(made.stdout)["data"]
        shown = run_cli(env, "--json", "note", "show", note["id"])
        assert json.loads(shown.stdout)["data"]["content"] == "# 日本語の見出し\n本文\n"
        stale = run_cli(env, "--json", "note", "edit", note["id"], "--expect-version", "0" * 8 + "-0000-0000-0000-" + "0" * 12,
                        "--stdin", stdin="x")
        assert stale.returncode == 5 and json.loads(stale.stdout)["error"]["code"] == "conflict"
        deleted = json.loads(run_cli(env, "--json", "delete", paper).stdout)["data"]
        assert run_cli(env, "--json", "show", paper).returncode == 4
        assert run_cli(env, "--json", "restore", deleted["deletionId"]).returncode == 0
        plain = run_cli(env, "ls")
        assert plain.returncode == 0 and "Adaptive Control" in plain.stdout and paper in plain.stdout
        assert run_cli(env, "--json", "server", "stop").returncode == 0
    finally:
        harness.stop()
