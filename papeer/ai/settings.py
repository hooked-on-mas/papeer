from __future__ import annotations

from dataclasses import asdict, dataclass, field, replace
import json
import os
from pathlib import Path
import re
import sys
import threading
from urllib.parse import urlparse

from papeer.infra.device_authority import device_writer
from papeer.infra.fileio import atomic_write_json
from papeer.infra.paths import app_env, device_directory

REASONING_EFFORTS = ("", "low", "medium", "high", "xhigh", "max")
MAX_TRANSLATION_CONCURRENCY = 8
DEFAULT_BASE_URL = "https://api.openai.com/v1"

# settings.json before provider_options: flat per-connection fields, and "gemini" for agy.
_LEGACY_OPTION_FIELDS = {"codex_path": ("codex", "cli_path"), "claude_path": ("claude", "cli_path"),
                         "gemini_path": ("antigravity", "cli_path"), "base_url": ("api", "base_url"),
                         "api_base": ("api", "base_url")}
_RENAMED_PROVIDERS = {"gemini": "antigravity"}

# Connection options that name a program or server on this PC. A library synced from another PC or
# restored from a backup must not decide what this PC runs (cli_path is executed as it is), so they
# live in the device folder, never in the library's settings.json.
DEVICE_OPTION_KEYS = frozenset({"cli_path", "base_url"})

# Model names go to the CLIs as one command-line argument; a leading "-" would read as an option.
# ASCII only. [ ] @ + appear in real names (Claude Code "opus[1m]", Vertex "claude-opus-4-1@20250805",
# LM Studio "model@q4_k_m") and are safe: arguments are passed as a list without a shell, and a .cmd
# shim is never run (providers.common.find_cli starts the program behind it), so cmd.exe never sees them.
MODEL_NAME = re.compile(r"[\w.:/@\[\]][\w.:/@\[\]+-]*", re.ASCII)
MODEL_NAME_ERROR = "モデル名には英数字と . : / @ [ ] + - _ だけを使ってください（先頭に - は使えません）。"

_device_lock = threading.Lock()


def api_key_from_env() -> str:
    """The API key given at launch; it is never written to settings.json."""
    return (app_env("API_KEY", "") or os.environ.get("OPENAI_API_KEY", "")
            or os.environ.get("GEMINI_API_KEY", ""))


@dataclass
class Settings:
    provider: str = "codex"
    model: str = "gpt-5.6-sol"
    reasoning_effort: str = ""
    timeout_seconds: int = 900
    # Translation requests in flight at once; 0 lets translation_requests() decide.
    translation_concurrency: int = 0
    # Explicit opt-in for AI requests made to fill missing paper metadata.
    paper_metadata_ai_enabled: bool = False
    paper_discovery_enabled: bool = True
    # Empty follows the regular connection; otherwise resolved by the same provider registry.
    paper_metadata_provider: str = ""
    # Empty uses the regular model; an override applies only to metadata completion.
    paper_metadata_model: str = ""
    # Session-only; never saved.
    api_key: str = ""
    # Settings that belong to one connection, by provider id: CLI paths, the API URL,
    # and the model/effort last chosen for that connection (kept by the settings dialog).
    provider_options: dict[str, dict[str, str]] = field(default_factory=dict)

    def __post_init__(self):
        if type(self.paper_discovery_enabled) is not bool:
            raise ValueError("論文マップの自動取得はONまたはOFFで指定してください。")
        if type(self.paper_metadata_ai_enabled) is not bool:
            raise ValueError("論文情報のAI取得はONまたはOFFで指定してください。")
        if self.reasoning_effort not in REASONING_EFFORTS:
            raise ValueError("effortは既定値・low・medium・high・xhigh・maxから選んでください。")
        if (type(self.translation_concurrency) is not int
                or not 0 <= self.translation_concurrency <= MAX_TRANSLATION_CONCURRENCY):
            raise ValueError(f"翻訳の同時リクエスト数は0（自動）～{MAX_TRANSLATION_CONCURRENCY}で指定してください。")
        if not isinstance(self.provider_options, dict) or not all(
                isinstance(v, dict) for v in self.provider_options.values()):
            raise ValueError("接続先ごとの設定の形式が不正です。")
        self.model = self.model.strip() if isinstance(self.model, str) else self.model
        self.paper_metadata_model = (self.paper_metadata_model.strip() if isinstance(self.paper_metadata_model, str)
                                     else self.paper_metadata_model)
        if not all(valid_model(m) for m in (self.model, self.paper_metadata_model,
                   *(v.get(key, "") for v in self.provider_options.values() for key in ("model", "paper_metadata_model")))):
            raise ValueError(MODEL_NAME_ERROR)
        self.provider = _RENAMED_PROVIDERS.get(self.provider, self.provider)
        self.paper_metadata_provider = self.paper_metadata_provider.strip()
        self.paper_metadata_provider = _RENAMED_PROVIDERS.get(self.paper_metadata_provider, self.paper_metadata_provider)

    def options(self, provider: str | None = None) -> dict[str, str]:
        """Settings of one connection (the chosen one by default)."""
        return dict(self.provider_options.get(provider or self.provider, {}))

    def set_option(self, provider: str, key: str, value: str) -> None:
        self.provider_options = {**self.provider_options, provider: {**self.options(provider), key: value}}

    @property
    def base_url(self) -> str:
        """The OpenAI-compatible API URL; part of the translation cache identity for every connection."""
        return self.provider_options.get("api", {}).get("base_url") or DEFAULT_BASE_URL

    def translation_requests(self) -> int:
        """How many translation requests to send at once.

        Automatic picks 1 for a model on this machine, whose single GPU would only
        queue parallel requests, and 3 for remote services.
        """
        if self.translation_concurrency:
            return self.translation_concurrency
        local = self.provider == "api" and urlparse(self.base_url.strip()).hostname in {"127.0.0.1", "localhost", "::1"}
        return 1 if local else 3

    def for_paper_metadata(self) -> "Settings":
        """Settings of the information lookup, without changing the translation configuration.

        The selected backend receives the same contract as translation. A different connection
        or model uses its default reasoning effort, since the regular effort may not be supported.
        """
        provider = self.paper_metadata_provider or self.provider
        if provider == self.provider and not self.paper_metadata_model:
            return replace(self)
        model = self.paper_metadata_model or self.options(provider).get("model", "")
        return replace(self, provider=provider, model=model, reasoning_effort="")

    @classmethod
    def from_values(cls, values: dict) -> "Settings":
        """Build from saved or submitted values, accepting the older flat format."""
        values = _normalized(values)
        values = {k: v for k, v in values.items() if k in cls.__dataclass_fields__}
        return cls(**values)

    def updated(self, values: dict) -> "Settings":
        """These settings with `values` (any of the fields, as the settings dialog sends them) applied.

        A field left out keeps its value; provider_options are merged key by key within each connection,
        so the dialog may send only what it shows.
        """
        values = dict(values)
        options = dict(self.provider_options)
        for provider, sent in values.pop("provider_options", {}).items():
            options[provider] = {**options.get(provider, {}), **sent}
        return Settings.from_values({**asdict(self), **values, "provider_options": options})

    @classmethod
    def load(cls, root: Path | None = None) -> "Settings":
        """This PC's settings (device/settings.json, or root/settings.json when given)."""
        return cls.load_with_unknown_keys(root)[0]

    @classmethod
    def load_with_unknown_keys(cls, root: Path | None = None) -> tuple["Settings", list[str]]:
        """Settings.load, and the keys of settings.json this version does not know (unknown_keys)."""
        path = (Path(root) / "settings.json") if root is not None else device_settings_path()
        with _device_lock:
            stored = _read_settings_file(path)
        values = _normalized(stored)
        values["api_key"] = api_key_from_env()
        # A malformed or older settings file must never implicitly enable background AI work.
        if type(values.get("paper_metadata_ai_enabled")) is not bool:
            values["paper_metadata_ai_enabled"] = False
        if "paper_discovery_enabled" in values and type(values["paper_discovery_enabled"]) is not bool:
            values["paper_discovery_enabled"] = False
        # A hand-edited settings.json with a bad model name must not lock the settings dialog out.
        # Fall back to the connection's own default, not Settings.model's (a Codex model).
        if not valid_model(values.get("model", "")):
            values["model"] = ""
        if not valid_model(values.get("paper_metadata_model", "")):
            values["paper_metadata_model"] = ""
        for options in values["provider_options"].values():
            for key in ("model", "paper_metadata_model"):
                if not valid_model(options.get(key, "")):
                    options.pop(key)
        return cls.from_values(values), unknown_keys(stored)

    @device_writer
    def save(self, root: Path | None = None) -> None:
        """Write this PC's settings.json, preserving device-only CLI keys."""
        path = (Path(root) / "settings.json") if root is not None else device_settings_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        values = asdict(self)
        values.pop("api_key")  # Session-only; never write credentials into settings.json.
        with _device_lock:
            existing = _read_existing_dict(path)
            for key in _PRESERVED_KEYS:
                if key in existing:
                    values[key] = existing[key]
            atomic_write_json(path, values)


# Keys in device/settings.json owned by sibling subsystems (e.g. CLI default library) that Settings
# neither manages nor counts as unknown, and preserves across saves.
_PRESERVED_KEYS = frozenset({"cli"})

# Top-level keys of settings.json that this version reads: the fields, and the flat per-connection ones
# from before provider_options (_normalized moves them into it). api_key is a field, though never saved.
_KNOWN_FILE_KEYS = frozenset(Settings.__dataclass_fields__) | frozenset(_LEGACY_OPTION_FIELDS) | _PRESERVED_KEYS


def unknown_keys(stored: dict) -> list[str]:
    """The top-level keys of a settings.json that this version does not know, sorted.

    Only the top level: a connection or option inside provider_options this version does not know
    is kept when saving, so nothing of it is lost.
    """
    return sorted(key for key in stored if key not in _KNOWN_FILE_KEYS)


def valid_model(value) -> bool:
    """A model name is empty (the connection's default) or safe to pass on a command line."""
    return isinstance(value, str) and (not value.strip() or MODEL_NAME.fullmatch(value.strip()) is not None)


def _normalized(values: dict) -> dict:
    """Saved or submitted values in the current shape: legacy flat fields moved into provider_options."""
    values = dict(values)
    options = {k: dict(v) for k, v in (values.get("provider_options") or {}).items() if isinstance(v, dict)}
    for legacy, (provider, key) in _LEGACY_OPTION_FIELDS.items():
        value = values.pop(legacy, None)
        if isinstance(value, str) and value:
            options.setdefault(provider, {})[key] = value
    for old, new in _RENAMED_PROVIDERS.items():
        if old in options:
            options[new] = {**options.pop(old), **options.get(new, {})}
    values["provider_options"] = options
    return values


def device_settings_path() -> Path:
    return device_directory() / "settings.json"


# Warnings already printed: Settings.load runs on almost every request, and a broken settings file would
# otherwise print the same warning each time. Cleared once it is readable again.
_warned: set[str] = set()


def _warn(message: str) -> None:
    """Print a warning about the settings file, once for as long as the same problem lasts."""
    if message in _warned:
        return
    _warned.add(message)
    print(f"警告: {message}", file=sys.stderr)


def _read_existing_dict(path: Path) -> dict:
    try:
        value = json.loads(path.read_text("utf-8")) if path.exists() else {}
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _read_settings_file(path: Path) -> dict:
    """Pure read; never creates files."""
    try:
        value = json.loads(path.read_text("utf-8")) if path.exists() else {}
    except (OSError, ValueError) as error:
        _warn(f"PCごとの設定（{path}）を読み込めないため、既定値を使います: {error!r}")
        return {}
    if not isinstance(value, dict):
        _warn(f"PCごとの設定（{path}）の形式が不正なため、既定値を使います。")
        return {}
    _warned.clear()
    return value
