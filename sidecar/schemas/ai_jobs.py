"""Models of the AI work on one PDF (sidecar/routes/ai.py)."""
from __future__ import annotations

from typing import TypedDict

from pydantic import BaseModel


class TranslateRequest(BaseModel):
    pages: str | None = None
    model: str | None = None
    effort: str | None = None


class AiTranslationStatus(TypedDict):
    translated_pages: list[int]
    pdf_sha256: str


class AiSummaryStatus(TypedDict):
    article_sha256: str


class AiSourceStatus(TypedDict):
    cached: bool
    page_count: int | None
    translation: AiTranslationStatus | None
    summary: AiSummaryStatus | None


class AiSummary(TypedDict):
    content: str
    article_sha256: str


class ArticleRequest(BaseModel):
    pages: str | None = None
    full_document: bool = False
    model: str | None = None  # For this job only; the saved settings otherwise (as TranslateRequest).
    effort: str | None = None
