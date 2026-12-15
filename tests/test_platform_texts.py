"""Texts that name what this OS has: a CLI's path."""
from __future__ import annotations

from papeer.ai.backends import common


def test_a_cli_path_hint_names_what_this_os_finds(monkeypatch):
    monkeypatch.setattr(common, "_windows", lambda: True)
    assert common.cli_path_hint("claude.cmd", "~/.local/bin/claude") == "空欄なら自動検出（claude.cmd など）"
    monkeypatch.setattr(common, "_windows", lambda: False)
    assert common.cli_path_hint("claude.cmd", "~/.local/bin/claude") == "空欄なら自動検出（~/.local/bin/claude など）"
