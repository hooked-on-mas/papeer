"""The commands: each builds its requests, runs the job if there is one, and prints the result.

Every command is HTTP to the sidecar (papeer/cli/__init__.py). A command returns the exit code (0 for
success); a failure it wants to report is a CliError, which main() prints as one line.
"""
from __future__ import annotations

import argparse
import json
from typing import Any
import urllib.parse

from papeer.cli import setup_path
from papeer.cli.client import ApiError, CliError, Session, Target
from papeer.cli.connect import EXIT_NO_SIDECAR, Connector
from papeer.cli.jobs import run_job
from papeer.cli.output import Output, table

LAUNCHER_LABELS = {"app": "Papeer のウィンドウ", "dev": "開発用の sidecar", "cli": "ヘッドレス（CLI が起動）"}
JOB_STATUS_LABELS = {"running": "実行中", "succeeded": "成功", "failed": "失敗", "cancelled": "中止"}


class Context:
    """What a command works with: the output, the arguments, and (once asked for) the connection."""

    def __init__(self, out: Output, args: argparse.Namespace, connector: Connector | None = None,
                 session: Session | None = None) -> None:
        self.out = out
        self.args = args
        self.connector = connector
        self._session = session

    def session(self, spawn: bool = True) -> Session:
        """The connection (made on first use). `spawn` False: never start a headless sidecar for it."""
        if self._session is None:
            if self.connector is None:
                raise CliError("接続先がありません。", EXIT_NO_SIDECAR)
            self._session = self.connector.connect(spawn=spawn)
        return self._session


# --- status ---

def cmd_status(ctx: Context) -> int:
    out = ctx.out
    try:
        session = ctx.session(spawn=False)
    except CliError as error:
        if error.exit_code != EXIT_NO_SIDECAR:
            raise
        out.emit({"running": False}, "Papeer は起動していません。")
        return EXIT_NO_SIDECAR
    info = session.get("/api/instance")
    jobs = session.get("/api/jobs")
    data = {"running": True, "instance": info, "jobs": jobs}
    lines = []
    launcher = str(info.get("launcher", "")) if isinstance(info, dict) else ""
    label = LAUNCHER_LABELS.get(launcher, launcher or "不明")
    lines.append(f"接続先: {label}  ポート {info.get('port')}  pid {info.get('pid')}  版 {info.get('version')}")
    if info.get("idle_exit"):
        lines.append(f"        何も依頼がなければ {info['idle_exit']:g} 秒で終了します。")
    lines.append(f"ライブラリ: {info.get('data_dir')}")
    if jobs:
        lines.append(f"実行中のジョブ: {len(jobs)} 件")
        lines.append(jobs_table(jobs, indent="  "))
    else:
        lines.append("実行中のジョブ: なし")
    out.emit(data, "\n".join(lines))
    return 0


def jobs_table(jobs: list[dict[str, Any]], indent: str = "") -> str:
    rows = []
    for job in jobs:
        progress = f"{job['done']}/{job['total']}" if job.get("done") is not None and job.get("total") else ""
        rows.append([str(job.get("job_id", ""))[:8], str(job.get("kind", "")), str(job.get("paper_id") or "")[:8],
                     progress, str(job.get("message", ""))])
    text = table(rows, ["ジョブ", "種類", "論文", "進捗", "内容"])
    return "\n".join(indent + line for line in text.splitlines())


# --- job ---

def job_text(job: dict[str, Any]) -> str:
    status = str(job.get("status", ""))
    lines = [f"ジョブ: {job.get('job_id')}", f"種類: {job.get('kind')}",
             f"状態: {JOB_STATUS_LABELS.get(status, status)}"]
    if job.get("paper_id"):
        lines.append(f"論文: {job['paper_id']}")
    if job.get("done") is not None and job.get("total"):
        lines.append(f"進捗: {job['done']}/{job['total']}")
    if job.get("message"):
        lines.append(f"内容: {job['message']}")
    if job.get("error"):
        lines.append(f"エラー: {job['error']}")
    if job.get("result") is not None:
        lines.append("結果: " + json.dumps(job["result"], ensure_ascii=False, indent=2))
    return "\n".join(lines)


def cmd_job_list(ctx: Context) -> int:
    jobs = ctx.session(spawn=False).get("/api/jobs")
    ctx.out.emit(jobs, jobs_table(jobs) if jobs else "実行中のジョブはありません。")
    return 0


def find_job(session: Session, spec: str) -> dict[str, Any]:
    """The job `spec` names: its ID, or the start of a running job's ID."""
    try:
        data = session.get("/api/jobs/" + urllib.parse.quote(spec, safe=""))
    except ApiError as error:
        if error.status != 404:
            raise
        running = [job for job in session.get("/api/jobs") if str(job.get("job_id", "")).startswith(spec)]
        if len(running) != 1:
            raise CliError("ジョブが見つかりません: " + spec) from None
        return running[0]
    return data


def cmd_job_show(ctx: Context) -> int:
    session = ctx.session(spawn=False)
    job = find_job(session, ctx.args.job_id)
    if ctx.args.wait and job.get("running"):
        # Somebody else's job: Ctrl+C stops the waiting, never the job.
        info = run_job(session, lambda _session: str(job["job_id"]), out=ctx.out, reconnects=0,
                       cancel_on_interrupt=False)
        job = info.raw
    ctx.out.emit(job, job_text(job))
    # With --wait the exit code is the job's outcome (also for one that had ended already); without it, that
    # the question was answered.
    return 1 if ctx.args.wait and job.get("status") != "succeeded" else 0


def cmd_job_cancel(ctx: Context) -> int:
    session = ctx.session(spawn=False)
    job = find_job(session, ctx.args.job_id)
    session.post(f"/api/jobs/{urllib.parse.quote(str(job['job_id']), safe='')}/cancel")
    ctx.out.emit({"job_id": job["job_id"], "status": "cancelling"}, f"ジョブ {job['job_id']} の中止を依頼しました。")
    return 0


# --- server ---

STOP_WAIT = 15.0
STOP_TIMEOUT = 40.0  # /shutdown answers once the jobs have stopped (up to 20 s) and the requests finished.


def cmd_server_stop(ctx: Context) -> int:
    out = ctx.out
    try:
        session = ctx.session(spawn=False)
    except CliError as error:
        if error.exit_code != EXIT_NO_SIDECAR:
            raise
        out.emit({"running": False, "stopped": False}, "起動している sidecar はありません。")
        return 0
    target: Target = session.target
    if target.launcher != "cli":
        label = LAUNCHER_LABELS.get(target.launcher or "", target.launcher or "不明")
        raise CliError(f"この sidecar は {label} のものなので止められません。Papeer のウィンドウを閉じてください。")
    session.post("/shutdown", timeout=STOP_TIMEOUT, reconnect=False)
    gone = True
    if ctx.connector is not None:
        gone = ctx.connector.wait_gone(target, STOP_WAIT)
    out.emit({"running": True, "stopped": gone, "pid": target.pid},
             "ヘッドレスの Papeer を停止しました。" if gone else "停止を依頼しました（まだ終了処理中です）。")
    return 0 if gone else 1


# --- setup-path ---

def cmd_setup_path(ctx: Context) -> int:
    """Needs no sidecar: it edits the user's PATH (Windows) or says how to link the exe (macOS, Linux)."""
    return setup_path.run(ctx.out, remove=bool(ctx.args.remove), executable=setup_path.installed_executable())
