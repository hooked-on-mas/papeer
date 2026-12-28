"""Recover mathematical type printed as individual PDF image masks."""
from __future__ import annotations

from collections import Counter
import re

import pymupdf as fitz


_LABEL = re.compile(r"(?:for(?: all)?|subject to|such that|s\.t\.)(?:\s*\(\d+[a-z]?\))?", re.I)


def bitmap_glyphs(page: fitz.Page) -> list[fitz.Rect]:
    # A monochrome stencil per glyph, not a scanned page or embedded plot.
    boxes = [fitz.Rect(image["bbox"]) for image in page.get_image_info()
             if image["bpc"] == 1 and image["colorspace"] == 0]
    boxes = [b for b in boxes if 0 < b.width <= 24 and 0 < b.height <= 24]
    return boxes if len(boxes) >= 12 else []


def bitmap_label(block: dict, glyphs: list[fitz.Rect]) -> bool:
    """Old layouts can contain only 'for' and a distant (24), with a formula in between."""
    if not glyphs or not _LABEL.fullmatch(block["text"].strip()):
        return False
    x0, y0, x1, y1 = (block.get("regions") or [block["bbox"]])[0]
    return any(y0 <= (b.y0 + b.y1) / 2 <= y1 and
               max(x0 - b.x1, b.x0 - x1) < 1.3 * block["font_size"] for b in glyphs)


def trailing_bitmap_mark(block: dict, glyphs: list[fitz.Rect]) -> fitz.Rect | None:
    """A right-aligned end-of-proof square is separate from the last word."""
    if not glyphs or not block.get("regions"):
        return None
    box = fitz.Rect(block["bbox"])
    em = block["font_size"]
    if box.width < em * 5:
        return None
    # The renderer may have joined several paragraphs in a single box.
    # Check the original rows, including short endings inside the box.
    for b in glyphs:
        if not (em * .5 <= b.width <= em and abs(b.height - b.width) < .5
                and abs(b.x1 - box.x1) < em * .3 and box.y0 <= b.y0 < b.y1 <= box.y1):
            continue
        ends = [x1 for _, y0, x1, y1 in block["regions"] if y0 <= (b.y0 + b.y1) / 2 <= y1]
        if ends and max(ends) + em < b.x0:
            return b
    return None


def insert_bitmap_math(items: list[dict], glyphs: list[fitz.Rect]) -> None:
    """Put missing objects back in reading order before assigning formula tokens.

    Each gap can be a whole expression. Keep its actual ink for the source
    crop and use a single object character, never guess the missing letters.
    """
    if not glyphs:
        return
    # Type 3 pages can already have some images attached by glyph position.
    attached = {tuple(c["ink_bbox"]) for item in items for line in item.get("lines", [])
                for span in line["spans"] for c in span["chars"] if c.get("ink_bbox")}
    for item in items:
        if item.get("type") != 0 or item.get("algorithm") or item.get("display_math"):
            continue
        rows = {}
        for line in item["lines"]:
            if tuple(line.get("dir", (1, 0))) != (1, 0):
                continue
            # Rebuilt Type 3 rows store origins on characters, not spans.
            baselines = Counter(round(c["origin"][1], 1) for span in line["spans"] if not span.get("math_font")
                                for c in span["chars"] if c["c"].strip())
            if not baselines:
                continue
            base = baselines.most_common(1)[0][0]
            rows.setdefault(base, []).append(line)
        combined = {}
        for base, lines in rows.items():
            spans = [span for line in lines for span in line["spans"]]
            size = max(span["size"] for span in spans)
            text = " ".join("".join(c["c"] for s in line["spans"] for c in s["chars"]) for line in lines)
            label = bool(_LABEL.fullmatch(text.strip()))
            # Display labels often have a full em of padding before the constraint.
            gap = size * (1.3 if label else .85)
            box = fitz.Rect(lines[0]["bbox"])
            for line in lines[1:]:
                box |= fitz.Rect(line["bbox"])
            # Grow outwards only across word-sized gaps. A second column,
            # a separate display or a nearby plot does not belong to the row.
            nearby = [b for b in glyphs if base - size * .85 < (b.y0 + b.y1) / 2 < base + size * .25
                      and (b.x0, b.y0, b.x1, b.y1) not in attached]
            if not nearby:
                continue
            for b in sorted(nearby, key=lambda b: max(box.x0 - b.x1, b.x0 - box.x1)):
                if max(box.x0 - b.x1, b.x0 - box.x1) < gap:
                    box |= b
            ink = sorted((b for b in nearby if b in box), key=lambda b: b.x0)
            if not ink:
                continue
            attached.update((b.x0, b.y0, b.x1, b.y1) for b in ink)
            # Do not join across a real text glyph (e.g. punctuation).
            letters = [c for s in spans for c in s["chars"] if not c["c"].isspace()]
            runs = []
            for b in ink:
                if (runs and b.x0 - runs[-1].x1 < size * .55 and not any(
                        runs[-1].x1 <= (c["bbox"][0] + c["bbox"][2]) / 2 <= b.x0 for c in letters)):
                    runs[-1] |= b
                else:
                    runs.append(fitz.Rect(b))
            for run in runs:
                char = dict(c="\ufffc", bbox=list(run), ink_bbox=list(run), origin=(run.x0, base))
                spans.append(dict(font="BitmapMath", size=size, flags=0, math_font=True,
                                  chars=[char], bbox=list(run), origin=char["origin"]))
            row = dict(lines[0], spans=spans, bbox=[box.x0, box.y0, box.x1, box.y1], merged=True, bitmap_display=label)
            for line in lines:
                combined[id(line)] = row if line is lines[0] else None
        if combined:
            item["lines"] = [updated for line in item["lines"] if (updated := combined.get(id(line), line))]
            for line in item["lines"]:
                area = fitz.Rect(item["bbox"]) | fitz.Rect(line["bbox"])
                item["bbox"] = [area.x0, area.y0, area.x1, area.y1]
