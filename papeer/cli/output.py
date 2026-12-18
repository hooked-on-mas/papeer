"""What the CLI prints: results on stdout, everything else (progress, notes, errors) on stderr.

With --json (or PAPEER_CLI_JSON=1) stdout holds one JSON document and nothing else, also for a failure
(docs/restructure-cli.md §4.4), so a script can read it whatever else happens. Without it, stdout holds
tables and plain text. Progress is a single line redrawn in place on a terminal, and a line per change of
message otherwise (a log file, a pipe, --json).
"""
from __future__ import annotations

import json
import shutil
import sys
from typing import IO, Any, Callable, Mapping, Sequence
import unicodedata

BAR_WIDTH = 10


def display_width(text: str) -> int:
    """Columns `text` takes on a terminal: East Asian wide and fullwidth characters take two."""
    return sum(0 if unicodedata.combining(ch) else 2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in text)


def truncate(text: str, width: int) -> str:
    """`text` cut to at most `width` columns, with an ellipsis when it was cut."""
    if display_width(text) <= width:
        return text
    out, used = [], 0
    for ch in text:
        step = display_width(ch)
        if used + step > width - 1:
            break
        out.append(ch)
        used += step
    return "".join(out) + "…"


def pad(text: str, width: int) -> str:
    return text + " " * max(0, width - display_width(text))


def table(rows: Sequence[Sequence[str]], headers: Sequence[str] | None = None, gap: str = "  ") -> str:
    """Rows as aligned columns (the last one is left unpadded); `headers` as a first row. A line break
    inside a cell is written as a space."""
    lines = [list(map(str, headers))] if headers else []
    lines += [[" ".join(str(cell).split("\n")) for cell in row] for row in rows]
    if not lines:
        return ""
    count = max(len(line) for line in lines)
    widths = [max((display_width(line[i]) for line in lines if i < len(line)), default=0) for i in range(count)]
    return "\n".join(
        gap.join(pad(cell, widths[i]) if i < len(line) - 1 else cell for i, cell in enumerate(line)).rstrip()
        for line in lines)


def page_ranges(pages: Sequence[int]) -> str:
    """[1, 2, 3, 5] as "1-3,5"."""
    parts: list[str] = []
    ordered = sorted(set(pages))
    index = 0
    while index < len(ordered):
        end = index
        while end + 1 < len(ordered) and ordered[end + 1] == ordered[end] + 1:
            end += 1
        parts.append(str(ordered[index]) if end == index else f"{ordered[index]}-{ordered[end]}")
        index = end + 1
    return ",".join(parts)


def _brief(details: Mapping[str, Any], limit: int = 300) -> str:
    """The details of an error as one line of JSON, cut at `limit` characters."""
    text = json.dumps(details, ensure_ascii=False)
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _ascii_json() -> bool:
    """Whether a JSON document is written with \\u escapes only. Windows programs (PowerShell) decode what we
    write with the console's output code page: unless that is UTF-8 (65001), or there is no console (0),
    anything else than ASCII would arrive garbled, and then the document may not even parse."""
    if sys.platform != "win32":
        return False
    import ctypes
    return ctypes.windll.kernel32.GetConsoleOutputCP() not in (0, 65001)


class Output:
    def __init__(self, stdout: IO[str] | None = None, stderr: IO[str] | None = None, stdin: IO[str] | None = None, *,
                 json_mode: bool = False, quiet: bool = False, progress_tty: bool | None = None) -> None:
        self.stdout = stdout if stdout is not None else sys.stdout
        self.stderr = stderr if stderr is not None else sys.stderr
        self.stdin = stdin if stdin is not None else sys.stdin
        self.json_mode = json_mode
        self.quiet = quiet
        self._progress_tty = progress_tty
        self._line_width = 0  # Columns of the progress line now drawn (0: none).
        self._last_message: str | None = None

    @classmethod
    def for_process(cls) -> "Output":
        """The real streams; not a terminal -> UTF-8 (Windows pipes would be the ANSI code page: cp932)."""
        for stream in (sys.stdout, sys.stderr):
            reconfigure = getattr(stream, "reconfigure", None)
            if stream is not None and not _isatty(stream) and callable(reconfigure):
                try:
                    reconfigure(encoding="utf-8", errors="replace")
                except (OSError, ValueError):
                    pass
        return cls()

    @property
    def progress_is_tty(self) -> bool:
        if self.json_mode:
            return False  # A line each, without redrawing: whoever reads JSON reads stderr as lines.
        return self._progress_tty if self._progress_tty is not None else _isatty(self.stderr)

    # --- Input ---

    def read_input(self) -> str:
        """All of standard input as UTF-8 text (a pipe on Windows would otherwise be read as the ANSI code
        page); UnicodeDecodeError when it is not."""
        buffer = getattr(self.stdin, "buffer", None)
        if buffer is None:
            return self.stdin.read()
        return buffer.read().decode("utf-8-sig")

    # --- Results ---

    def emit(self, data: Any, text: str | Callable[[], str] = "", *, sync: Mapping[str, Any] | None = None,
             warnings: Sequence[str] = ()) -> None:
        """The command's result: with --json the envelope {ok, data, sync, warnings}, otherwise `text` (with
        the warnings, and what a Drive library still has to upload, on stderr)."""
        self.finish_progress()
        if self.json_mode:
            self._document({"ok": True, "data": data, "sync": dict(sync or {"state": "none", "pending": 0}),
                            "warnings": list(warnings)})
            return
        for warning in warnings:
            self.warn(warning)
        if sync and sync.get("state") == "pending":
            self.info(f"Google ドライブへの送信待ちが {sync.get('pending')} 件あります。")
        self.text(text() if callable(text) else text)

    def text(self, body: str) -> None:
        """Human text on stdout (never with --json)."""
        if self.json_mode or not body:
            return
        self.finish_progress()
        self.stdout.write(body + "\n")
        self.stdout.flush()

    def _document(self, value: Any) -> None:
        self.stdout.write(json.dumps(value, ensure_ascii=_ascii_json(), indent=2) + "\n")
        self.stdout.flush()

    # --- Notes, warnings, errors (stderr) ---

    def info(self, message: str) -> None:
        if self.quiet:
            return
        self.finish_progress()
        self.stderr.write(message + "\n")
        self.stderr.flush()

    def warn(self, message: str) -> None:
        """A warning: shown unless --quiet."""
        self.info("警告: " + message)

    def error(self, message: str, code: str | None = None, *, hint: str | None = None,
              details: Mapping[str, Any] | None = None) -> None:
        """The failure of the command: with --json the envelope {ok, error} on stdout, otherwise on stderr."""
        self.finish_progress()
        if self.json_mode:
            self._document({"ok": False, "error": {"code": code or "internal", "message": message, "hint": hint,
                                                   "details": details}})
            return
        first, separator, rest = message.partition("\n")
        suffix = f"（code: {code}）" if code else ""
        lines = [f"エラー: {first}{suffix}{separator}{rest}"]
        if hint:
            lines.append(f"ヒント: {hint}")
        if details:
            lines.append(f"詳細: {_brief(details)}")
        self.stderr.write("\n".join(lines) + "\n")
        self.stderr.flush()

    # --- Progress ---

    def progress(self, message: str, done: int | None = None, total: int | None = None) -> None:
        if self.quiet:
            return
        if not self.progress_is_tty:
            if message != self._last_message:
                self._last_message = message
                self.stderr.write(message + "\n")
                self.stderr.flush()
            return
        if done is not None and total:
            filled = min(BAR_WIDTH, max(0, round(BAR_WIDTH * done / total)))
            line = f"[{'#' * filled}{'-' * (BAR_WIDTH - filled)}] {done}/{total} {message}"
        else:
            line = f"[{'.' * BAR_WIDTH}] {message}"
        columns = shutil.get_terminal_size((80, 24)).columns
        line = truncate(line, max(20, columns - 1))
        width = display_width(line)
        self.stderr.write("\r" + pad(line, self._line_width))
        self.stderr.flush()
        self._line_width = width

    def finish_progress(self) -> None:
        """Clear the redrawn line (before anything else is written)."""
        if self._line_width:
            self.stderr.write("\r" + " " * self._line_width + "\r")
            self.stderr.flush()
            self._line_width = 0


def _isatty(stream: object) -> bool:
    try:
        return bool(stream.isatty())  # type: ignore[attr-defined]
    except (AttributeError, ValueError, OSError):
        return False
