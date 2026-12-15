"""A name for an imported PDF, by the window's rules (frontend/src/features/library/pdfTitle.ts).

The document-information Title when it reads like one, else the large type on page 1, else None (the
caller keeps the file name). The window reads the text with pdf.js and this reads it with PyMuPDF, so the
two may differ on unusual layouts.
"""
from __future__ import annotations

from collections import Counter
import re

import pymupdf

from papeer.store.contracts import EDIT_LIMITS

MIN_LENGTH, MIN_METADATA_LENGTH, MAX_LENGTH = 10, 8, EDIT_LIMITS["title"]
_CONTROL = re.compile("[\u0000-\u001f\u007f-\u009f\ufeff\u200b-\u200d]+")
_CJK = re.compile("[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")
_FILE_EXTENSION = re.compile(r"\.(pdf|docx?|dotx?|pptx?|xlsx?|rtf|tex|dvi|ps|indd|qxd|odt|txt|html?)$", re.IGNORECASE)
_NOT_METADATA = re.compile(r"untitled|^microsoft (word|powerpoint|excel)\b|^(word|powerpoint) document|^adobe "
                           r"|^pdf ?document|^https?://", re.IGNORECASE)
_NOT_A_TITLE = re.compile(r"contents lists? available|journal homepage|available online|sciencedirect|www\.|https?://"
                          r"|^abstract\b|\ball rights reserved|^(research|original|review) (article|paper)$|^article$"
                          r"|^preprint$|^arxiv|^\(?doi\b|^ieee\b|not peer reviewed|^proceedings|^springer|^elsevier",
                          re.IGNORECASE)
_FOOTNOTE_MARKS = re.compile("\\s*[*\u22c6\u2020\u2021\u204e\u00a7\u00b6\u2217]+$")


def normalize(raw: str) -> str:
    return re.sub(r"\s+", " ", _CONTROL.sub(" ", raw)).strip()


def from_metadata(raw: object, file_name: str) -> str | None:
    if not isinstance(raw, str):
        return None
    title = normalize(raw)
    if not MIN_METADATA_LENGTH <= len(title) <= MAX_LENGTH or not any(char.isalpha() for char in title):
        return None
    if _NOT_METADATA.search(title) or _FILE_EXTENSION.search(title):
        return None
    # A single token is a file name or an identifier (Japanese titles have no spaces).
    if not re.search(r"\s", title) and not _CJK.search(title):
        return None
    if title.lower() in (file_name.strip().lower(), _FILE_EXTENSION.sub("", file_name).strip().lower()):
        return None
    return title


def _lines(page) -> list[tuple[str, float, float]]:
    """(text, size, baseline) in reading order; pieces on one baseline are one line."""
    lines: list[list] = []  # [text, size, baseline, characters of the longest piece]
    for block in page.get_text("dict", flags=pymupdf.TEXTFLAGS_TEXT)["blocks"]:
        for line in block.get("lines", []):
            for span in line["spans"]:
                weight = len(span["text"].strip())
                size, baseline = span["size"], span["origin"][1]
                if lines and abs(baseline - lines[-1][2]) <= 0.4 * max(size, lines[-1][1]):
                    lines[-1][0] += span["text"]
                    if weight > lines[-1][3]:  # A superscript or an initial cap does not decide the size.
                        lines[-1][1], lines[-1][3] = size, weight
                elif weight:
                    lines.append([span["text"], size, baseline, weight])
    return [(normalize(text), size, baseline) for text, size, baseline, _ in lines if normalize(text)]


def from_lines(lines: list[tuple[str, float, float]]) -> str | None:
    """The run of lines in the largest type that reads like a title."""
    lines = [line for line in lines if line[1] > 0]
    if not lines:
        return None
    half = lambda size: round(size * 2) / 2  # noqa: E731
    weights: Counter = Counter()
    for text, size, _ in lines:
        weights[half(size)] += len(text)
    body = weights.most_common(1)[0][0]
    sizes = sorted({half(size) for _, size, _ in lines if half(size) >= body * 1.15}, reverse=True)
    best: tuple[str, float] | None = None  # (title, size)
    for level in sizes[:4]:
        if best and level < best[1] * 0.9:
            break
        runs: list[list] = [[]]
        for line in lines:
            if abs(line[1] - level) > level * 0.08:
                runs.append([])
                continue
            if runs[-1] and abs(runs[-1][-1][2] - line[2]) > 2.5 * level:  # A header above is not part of it.
                runs.append([])
            runs[-1].append(line)
        for run in filter(None, runs):
            joined = ""
            for text, _, _ in run:
                joined = text if not joined else joined + text if re.search("[-\u2010\u2011]$", joined) else f"{joined} {text}"
            title = _FOOTNOTE_MARKS.sub("", normalize(joined))
            if not MIN_LENGTH <= len(title) <= MAX_LENGTH or _NOT_A_TITLE.search(title) or not re.search(r"[^\W\d_]{3}", title):
                continue
            if best is None:
                best = (title, run[0][1])
            elif len(title) > len(best[0]):
                best = (title, best[1])
    return best[0] if best else None


def guess(document: pymupdf.Document, file_name: str) -> str | None:
    """The title of an open PDF (hold PDF_LOCK); any failure gives None."""
    try:
        return (from_metadata((document.metadata or {}).get("title"), file_name)
                or from_lines(_lines(document[0])))
    except Exception:  # noqa: BLE001 - a guess only: an odd PDF keeps its file name
        return None
