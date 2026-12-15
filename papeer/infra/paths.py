"""Where the library keeps its files: the home directory and each paper's ai-work folder.

Code that needs a paper's AI work files asks PaperFiles for it instead of spelling the name,
so the on-disk layout is written down once.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import sys
from typing import Any
import uuid


def app_env(name: str, default: str | None = None) -> str | None:
    """Prefer the new variable, including an explicitly empty value."""
    return os.environ.get(f"PAPEER_{name}", os.environ.get(f"PAPERDESK_{name}", default))


# Where Papeer keeps its files. Everything lives under one home folder (`PAPEER_HOME`):
#
#   library/  library.sqlite3 and resources/<2 hex>/<sha256>
#   device/   this PC's files (settings.json, google-drive-credentials.dpapi, prompts/, instances/)
#   ai-work/  per-paper AI working folders (<sha256>/)
#   cache/    rebuilt caches (converted fonts, text extraction cache)
#   logs/     sidecar.log
#
# Defaults when PAPEER_HOME is unset:
#   - Built (frozen) app: %LOCALAPPDATA%\PapeerData (Windows), ~/Library/Application Support/PapeerData (macOS),
#     $XDG_DATA_HOME/papeer (Linux).
#   - Running from source: PapeerDev in the platform's data base folder (%LOCALAPPDATA%\PapeerDev), so
#     development never touches the installed app's data, Google sign-in, locks or logs.


def _platform() -> str:
    """"windows", "macos" or "linux" (any other POSIX system is treated as Linux: the XDG folders)."""
    if sys.platform == "win32":
        return "windows"
    return "macos" if sys.platform == "darwin" else "linux"


def _local_appdata() -> Path:
    return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")


def _xdg(variable: str, default: str) -> Path:
    """An XDG base folder; a relative value is ignored, as the XDG Base Directory specification says."""
    value = os.environ.get(variable, "")
    return Path(value) if value and os.path.isabs(value) else Path.home() / default


def _application_support() -> Path:
    return Path.home() / "Library" / "Application Support"


def _platform_data_base() -> Path:
    """The platform's folder for apps' data: %LOCALAPPDATA%, Application Support or the XDG data folder."""
    platform = _platform()
    if platform == "windows":
        return _local_appdata()
    return _application_support() if platform == "macos" else _xdg("XDG_DATA_HOME", ".local/share")


def _production_home() -> Path:
    """Default home folder of the installed (frozen) app on this platform."""
    platform = _platform()
    if platform == "linux":
        return _xdg("XDG_DATA_HOME", ".local/share") / "papeer"
    return _platform_data_base() / "PapeerData"


def home_directory() -> Path:
    """The root folder that holds library/, device/, ai-work/, cache/, and logs/."""
    value = os.environ.get("PAPEER_HOME")
    if value:
        return Path(value).expanduser().absolute()
    if getattr(sys, "frozen", False):
        return _production_home()
    return _platform_data_base() / "PapeerDev"


def development_mode() -> bool:
    """A run from source, or a PAPEER_HOME other than the installed app's own."""
    return not getattr(sys, "frozen", False) or home_directory() != _production_home()


def library_directory() -> Path:
    """The library folder (`library.sqlite3`, `resources/`, `tmp/`)."""
    return home_directory() / "library"


def database_path() -> Path:
    """The SQLite database file of this PAPEER_HOME."""
    return library_directory() / "library.sqlite3"


def device_directory() -> Path:
    """Files that belong to this PC rather than to the library: never backed up or synced."""
    return home_directory() / "device"


def ai_work_directory() -> Path:
    """Per-paper AI work folders (`<sha256>/`), rebuilt or resumed per source PDF."""
    return home_directory() / "ai-work"


def cache_directory() -> Path:
    """Rebuilt local caches (converted fonts, extracted text)."""
    return home_directory() / "cache"


def log_directory() -> Path:
    """Sidecar log directory (`sidecar.log`)."""
    return home_directory() / "logs"


def _legacy_data_root() -> Path:
    if _platform() == "linux":
        return _xdg("XDG_DATA_HOME", ".local/share") / "papeer"
    return _platform_data_base() / "Papeer"


def _legacy_device_root() -> Path:
    platform = _platform()
    if platform == "windows":
        return _local_appdata() / "PapeerSync"
    if platform == "macos":
        return _application_support() / "PapeerSync"
    return _xdg("XDG_STATE_HOME", ".local/state") / "papeer"


def unmigrated_legacy_exists() -> bool:
    """True if legacy `.Papeer-shared-app/content.sqlite3` exists in the default or storage-location path."""
    candidates: list[Path] = [_legacy_data_root()]
    location = _legacy_device_root() / "storage-location.json"
    try:
        if location.is_file():
            with location.open("rb") as stream:
                raw = stream.read(65_537)
            if len(raw) <= 65_536:
                parsed = json.loads(raw.decode("utf-8"))
                if isinstance(parsed, dict) and isinstance(parsed.get("path"), str) and Path(parsed["path"]).is_absolute():
                    candidates.append(Path(parsed["path"]))
    except (OSError, ValueError, TypeError):
        pass
    for root in candidates:
        try:
            source = root.resolve()
            if not source.name:
                continue
            legacy_db = source.with_name("." + source.name + "-shared-app") / "content.sqlite3"
            if legacy_db.is_file():
                return True
        except OSError:
            continue
    return False



# translation.md is a sequence of "## p.<page> / <block id>" sections holding the Japanese text.
TRANSLATION_SECTION = re.compile(r"^## p\.(\d+) / (\S+)[ \t]*$", re.M)


def parse_translation_sections(markdown: str) -> list[tuple[int, str, str]]:
    """(page, block id, text) for every section of a translation.md, text stripped."""
    parts = TRANSLATION_SECTION.split(markdown)
    return [(int(page), block, body.strip()) for page, block, body in zip(parts[1::3], parts[2::3], parts[3::3])]


CAPTURE_PREFIX = "ink-capture-"


class PaperFiles:
    """The files in one paper's folder (papers/<id>/)."""

    def __init__(self, folder: Path):
        self.folder = Path(folder)

    # Source and extraction
    @property
    def original_pdf(self) -> Path: return self.folder / "original.pdf"
    @property
    def document_json(self) -> Path: return self.folder / "document.json"
    # What OCR read on the pages that needed it (kept so that extracting again reads nothing).
    @property
    def ocr_text(self) -> Path: return self.folder / "ocr-text.json"
    # A handwritten notebook (papers.kind 'notebook'): its pages are kept here, and original.pdf is made from them.
    @property
    def notebook_json(self) -> Path: return self.folder / "notebook.json"
    # What the paper (or notebook) holds besides its own files: memos and documents (the attachments table).
    @property
    def attachments(self) -> Path: return self.folder / "attachments"

    def attachment(self, attachment_id: str, format: str) -> Path:
        """The file of one attachment: attachments/<id>.md or attachments/<id>.html."""
        return self.attachments / f"{attachment_id}.{format}"

    # Translation
    @property
    def translated_pdf(self) -> Path: return self.folder / "translated.pdf"
    @property
    def interleaved_pdf(self) -> Path: return self.folder / "interleaved.pdf"
    @property
    def bilingual_pdf(self) -> Path: return self.folder / "bilingual.pdf"
    @property
    def translation_md(self) -> Path: return self.folder / "translation.md"
    @property
    def translation_cache(self) -> Path: return self.folder / "translation-cache.json"
    @property
    def translation_report(self) -> Path: return self.folder / "translation-report.json"
    @property
    def translation_preview(self) -> Path: return self.folder / "translation-preview.json"
    @property
    def translation_revisions(self) -> Path: return self.folder / "translation-revisions.json"
    @property
    def automatic_glossary(self) -> Path: return self.folder / "automatic-glossary.json"
    @property
    def translation_pages(self) -> Path: return self.folder / "translation-pages"

    # Summary
    @property
    def article_md(self) -> Path: return self.folder / "article.md"
    @property
    def article_usage(self) -> Path: return self.folder / "article-usage.json"
    @property
    def article_review(self) -> Path: return self.folder / "article-review.json"
    @property
    def media(self) -> Path: return self.folder / "media"

    # media/ holds two kinds of image, told apart by name. Region captures that the reader pastes into
    # notes ("media/ink-capture-<hex>.png") belong to the user; every other PNG is a figure cut out for
    # article.md and is replaced whenever the summary is regenerated.
    def new_capture(self) -> Path:
        """An unused file name in media/ for a region capture."""
        return self.media / f"{CAPTURE_PREFIX}{uuid.uuid4().hex}.png"

    def summary_images(self) -> list[Path]:
        """The figure images of the summary, never the captures that notes refer to."""
        if not self.media.is_dir():
            return []
        return [path for path in self.media.glob("*.png") if not path.name.startswith(CAPTURE_PREFIX)]

    def translation_sections(self) -> list[tuple[int, str, str]]:
        """Sections of the last completed translation; empty when there is none."""
        if not self.translation_md.is_file():
            return []
        return parse_translation_sections(self.translation_md.read_text("utf-8"))

    @staticmethod
    def read_json(path: Path, default: Any = None) -> Any:
        """A JSON file's value, or default when it is missing."""
        return json.loads(path.read_text("utf-8")) if path.exists() else default
