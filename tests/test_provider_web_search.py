"""A connection's web search is chosen per request; local tools stay disabled."""
import json

import pytest

from papeer.ai.settings import Settings
from papeer.ai.backends.codex import CodexProvider
from papeer.ai.backends.claude_code import ClaudeCodeProvider
from papeer.ai.backends.openai_compat import OpenAICompatProvider


SCHEMA = {"type": "object", "properties": {"doi": {"type": "string"}}, "required": ["doi"]}
ANSWER = {"doi": "10.1234/abc"}


def test_codex_web_is_per_request_and_local_tools_stay_disabled(monkeypatch):
    commands = []
    prompts = []
    monkeypatch.setattr(CodexProvider, "command", lambda self: ["codex"])
    monkeypatch.setattr("papeer.ai.backends.codex.no_mcp_overrides", lambda: ["-c", "mcp_servers.test.enabled=false"])

    def execute(**kwargs):
        commands.append(kwargs["command"])
        prompts.append(kwargs["prompt_bytes"].decode("utf-8"))
        return "answer", b""

    monkeypatch.setattr("papeer.ai.backends.codex.run_cli_process", execute)
    provider = CodexProvider(Settings(provider="codex"))
    provider.generate("summarize", "document")
    provider.search_web("research", "document")
    provider.generate("summarize", "document")
    assert ['web_search="live"' in command for command in commands] == [False, True, False]
    assert ["Do not invoke tools" in prompt for prompt in prompts] == [True, False, True]
    assert "Use web search and read public web pages" in prompts[1]
    for command in commands:
        for option in ("--ephemeral", "read-only", "features.shell_tool=false", "features.unified_exec=false", "mcp_servers.test.enabled=false"):
            assert option in command


def test_claude_search_only_exposes_web_tools_and_reads_structured_result(monkeypatch):
    commands = []
    prompts = []
    monkeypatch.setattr(ClaudeCodeProvider, "command", lambda self: ["claude"])
    def execute(**kwargs):
        commands.append(kwargs["command"])
        prompts.append(kwargs["prompt_bytes"].decode("utf-8"))
        result = {"type": "result", "is_error": False, "result": "unstructured explanation",
                  "usage": {"input_tokens": 10, "output_tokens": 5}}
        if "--json-schema" in kwargs["command"]:
            result["structured_output"] = ANSWER
            del result["result"]
        return json.dumps(result), ""
    monkeypatch.setattr("papeer.ai.backends.claude_code.run_cli_process", execute)
    provider = ClaudeCodeProvider(Settings(provider="claude"))
    provider.generate("summarize", "document")
    assert json.loads(provider.search_web("research", "document", SCHEMA)) == ANSWER
    provider.generate("summarize", "document")
    assert [c[c.index("--tools") + 1] for c in commands] == ["", "WebSearch,WebFetch", ""]
    assert ["Do not invoke tools" in prompt for prompt in prompts] == [True, False, True]
    assert "Use web search and read public web pages" in prompts[1]
    search = commands[1]
    assert search[search.index("--allowedTools") + 1] == "WebSearch,WebFetch"
    assert search[search.index("--permission-mode") + 1] == "dontAsk"
    for command in commands:
        assert "--dangerously-skip-permissions" not in command
        assert "--strict-mcp-config" in command
        assert json.loads(command[command.index("--mcp-config") + 1]) == {"mcpServers": {}}
        assert "--disable-slash-commands" in command and "--no-session-persistence" in command
    assert provider.usage.output_tokens == 15


def test_api_local_model_remains_unsupported():
    provider = OpenAICompatProvider(Settings(provider="api"))
    assert not provider.spec.web_search
    with pytest.raises(ValueError, match="対応していません"):
        provider.search_web("research", "data")
