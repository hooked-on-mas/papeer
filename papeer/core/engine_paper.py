"""What the AI engine needs of the paper it works on (papeer.core.ai_cache.CachedPaper)."""
from __future__ import annotations

from pathlib import Path
from typing import Protocol


class EnginePaper(Protocol):
    root: Path  # Where a dictionary (library.sqlite3) would be; the AI cache has none.

    def folder(self, paper_id: str, /) -> Path: ...

    def paper(self, paper_id: str, /) -> dict: ...

    def document(self, paper_id: str, /) -> dict: ...

    def update(self, paper_id: str, /, *, status: str) -> object: ...
