"""Translate one-line labels of clearly aligned three-rule data tables.

The table itself stays protected. Its numeric columns, rules, units and math
are never reflowed as paragraphs. Cell IDs travel through the ordinary
translation cache, independently of surrounding text.
"""
from __future__ import annotations

from collections import Counter
import re
from typing import cast
import unicodedata

import pymupdf as fitz

from papeer.layout.table_layout import _horizontal_rules


def _label(line, limit):
    """Leave a trailing mathematical identifier (including subscripts) in place."""
    spans = line["spans"]
    first = next(i for i, span in enumerate(spans) if span["text"].strip())
    spans = spans[first:]
    size = spans[0]["size"]
    baseline = spans[0]["origin"][1]
    for i, span in enumerate(spans):
        if not span["text"].strip():
            continue
        if i and all(0x1D400 <= ord(c) <= 0x1D7FF or c.isspace()
                     for s in spans[i:] for c in s["text"]):
            limit = min(limit, span["origin"][0] - 1)
            spans = spans[:i]
            break
        if abs(span["origin"][1] - baseline) > .3 or abs(span["size"] - size) > .4:
            return None
    text = unicodedata.normalize("NFKC", "".join(s["text"] for s in spans).strip())
    # An isolated variable or a value with units is not a description.
    if (not re.match(r"[A-Za-z]{3}", text) or not re.search(r"[a-z]{2}", text)
            or re.search(r"\d(?![α-ωΑ-Ω])|[^a-zA-Zα-ωΑ-Ω0-9 →/(),.%'-]", text)):
        return None
    end = max(s["bbox"][2] for s in spans if s["text"].strip())
    if end > limit:
        return None
    return text, size, baseline, limit


def _cells(table, lines, rules):
    box = fitz.Rect(table["bbox"])
    ys = sorted(y for x0, x1, y in rules if abs(x0 - box.x0) < 3 and abs(x1 - box.x1) < 3
                and box.y0 <= y <= box.y1)
    if len(ys) != 3 or ys[0] - box.y0 > 8 or box.y1 - ys[2] > 8:
        return []
    top, separator, bottom = ys
    records = []
    for line in lines:
        spans = [s for s in line["spans"] if s["text"].strip()]
        if not spans:
            continue
        x, y = spans[0]["origin"]
        if box.x0 <= x <= box.x1 and top < y < bottom:
            if tuple(line["dir"]) != (1, 0):
                return []
            records.append((x, y, line))
    header = sorted((x, y) for x, y, _ in records if y < separator)
    if len(header) < 3 or max(abs(y - header[0][1]) for _, y in header) > .5:
        return []
    # Require repeated numeric rows aligned to the same column starts as the header.
    starts = [x for x, _ in header]
    rows = {round(y) for x, y, line in records if y > separator
            and any(abs(start - x) < 1 for start in starts)
            and any(re.search(r"\d", s["text"]) for s in line["spans"])}
    if len(rows) < 3:
        return []
    cells = []
    descriptive = Counter()
    for x, y, line in sorted(records, key=lambda record: (record[1], record[0])):
        col = next((i for i, start in enumerate(starts) if abs(start - x) < 1), None)
        if col is None:
            continue
        right = starts[col + 1] - 2 if col + 1 < len(starts) else box.x1 - 1.5
        label = _label(line, right)
        if label is None:
            continue
        text, size, baseline, limit = label
        is_header = y < separator
        area = fitz.Rect(x - .5, baseline - .97 * size, limit, baseline + .32 * size)
        if (area.is_empty or area.y0 < (top if is_header else separator) + .5
                or area.y1 > (separator if is_header else bottom) - .5):
            continue
        # No competing line, even a misaligned value or a superscript, may
        # enter the area we would repaint.
        if any(other is not line and abs(oy - y) < size * 1.2 and ox < area.x1
               and any(s["text"].strip() and s["bbox"][2] > area.x0 for s in other["spans"])
               for ox, oy, other in records):
            continue
        if not is_header and len(text.split()) > 1:
            descriptive[col] += 1
        cells.append((col, dict(page=table["page"], kind="table_cell", text=text,
                                bbox=[area.x0, area.y0, area.x1, area.y1],
                                font_size=size, baseline=baseline, header=is_header)))
    # Do not translate method names or data in a column of identifiers.
    if not any(count >= 3 for count in descriptive.values()):
        return []
    labels = [cell for col, cell in cells if cell["header"] or descriptive[col] >= 3]
    return [dict(cell, id=f"{table['id']}c{i}") for i, cell in enumerate(labels, 1)]


def collect_table_cells(page: fitz.Page, tables: list[dict]) -> None:
    if not tables or page.rotation:
        return
    rules = _horizontal_rules(page)
    blocks = cast(dict, page.get_text("dict", flags=0))["blocks"]
    lines = [line for block in blocks for line in block.get("lines", [])]
    # Shading, merged columns and plots need more than a blank paper background.
    obstacles = [fitz.Rect(d["rect"]) + (-.5, 0, .5, 0) for d in page.get_drawings() if d["rect"].height > 1]
    obstacles += [fitz.Rect(image["bbox"]) for image in page.get_image_info()
                  if image["bbox"][3] - image["bbox"][1] > 1]
    for table in tables:
        if any(box.intersects(fitz.Rect(table["bbox"])) for box in obstacles):
            continue
        cells = _cells(table, lines, rules)
        if cells:
            table["text_cells"] = cells


def draw_table_cells(page: fitz.Page, blocks: list[dict], translations: dict[str, str], subsets) -> None:
    """Use one baseline per cell. An unsafe or oversized translation leaves the original in place."""
    cells = [cell for table in blocks if table.get("kind") == "table" and not table.get("needs_ocr")
             for cell in table.get("text_cells", ()) if cell["id"] in translations]
    if not cells or not subsets:
        return
    fonts = [fitz.Font(fontbuffer=face) for face, _ in subsets]
    writer = fitz.TextWriter(page.rect)
    for cell in cells:
        text = " ".join(translations[cell["id"]].split())
        if not text or text == cell["text"]:
            continue
        # Do not erase a variable, abbreviation or quantity lost in translation.
        symbols = re.findall(r"\b[A-Z]+(?=s?\b)|\d+[α-ωΑ-Ω]|[α-ωΑ-Ω]", cell["text"])
        font = fonts[int(cell["header"])]
        if any(symbol not in text for symbol in symbols) or not all(font.has_glyph(ord(c)) for c in text):
            continue
        area = fitz.Rect(cell["bbox"])
        width = font.text_length(text, fontsize=1)
        if width <= 0 or not page.rect.contains(area):
            continue
        size = min(cell["font_size"], (area.width - 1) / width)
        if size < cell["font_size"] * .82:
            continue
        # A white overlay leaves the English label selectable underneath the
        # Japanese one. Remove text along this baseline only, away from the
        # next row, the rules and any trailing mathematical identifier.
        strip = fitz.Rect(area.x0 + .5, cell["baseline"] - .5 * cell["font_size"],
                          area.x1, cell["baseline"])
        page.add_redact_annot(strip, fill=None, cross_out=False)
        writer.append((area.x0 + .5, cell["baseline"]), text, font=font, fontsize=size)  # pyright: ignore[reportArgumentType]
    if not writer.text_rect.is_empty:
        page.apply_redactions(images=0, graphics=0, text=0)
        writer.write_text(page, color=(.06, .09, .13))
