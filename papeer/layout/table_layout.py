"""Keep detected tables as original PDF regions, outside prose translation."""
from __future__ import annotations

import pymupdf as fitz
import re


_TABLE_CAPTION = re.compile(r"Table\s*\d", re.I)


def _horizontal_rules(page):
    """Join rule segments, including thin filled rectangles used by publishers."""
    rows = {}
    for drawing in page.get_drawings():
        for item in drawing["items"]:
            if item[0] == "l":
                a, b = item[1:3]
                if abs(a.y - b.y) >= .2:
                    continue
                left, right, y = min(a.x, b.x), max(a.x, b.x), (a.y + b.y) / 2
            elif item[0] == "re" and item[1].height <= 1:
                rect = item[1]
                left, right, y = rect.x0, rect.x1, (rect.y0 + rect.y1) / 2
            else:
                continue
            key = next((k for k in rows if abs(k - y) < 1), y)
            rows.setdefault(key, []).append((left, right))
    # Some IEEE PDFs paint rules as a stretched 1x1 monochrome image rather
    # than a vector path. Ignoring them leaves just the numeric cells protected
    # and allows the mathematical header to be overwritten as prose.
    for image in page.get_image_info():
        box = fitz.Rect(image["bbox"])
        if image.get("width") == image.get("height") == 1 and image.get("bpc") == 1 and box.height <= 1:
            y = (box.y0 + box.y1) / 2
            key = next((k for k in rows if abs(k - y) < 1), y)
            rows.setdefault(key, []).append((box.x0, box.x1))
    rules = []
    for y, segments in rows.items():
        merged = []
        for left, right in sorted(segments):
            if merged and left <= merged[-1][1] + 2:
                merged[-1][1] = max(right, merged[-1][1])
            else:
                merged.append([left, right])
        rules.extend((left, right, y) for left, right in merged if right - left > 60)
    return rules


def trim_table_caption_overlap(page: fitz.Page, blocks: list[dict]) -> list[dict]:
    """Keep a table header's font padding from restoring the preceding caption."""
    if not any(b.get("kind") == "table" for b in blocks):
        return blocks
    endings = [fitz.Rect(b["regions"][-1]) for b in blocks
               if b.get("kind") == "text" and b.get("regions") and _TABLE_CAPTION.match(b["text"].lstrip())]
    rules = None
    result = list(blocks)
    for index, table in enumerate(blocks):
        if table.get("kind") != "table" or len(table.get("regions", [])) > 1:
            continue
        box = fitz.Rect(table["bbox"])
        for line in endings:
            if not line.intersects(box) or (line.y0 + line.y1) / 2 >= box.y0:
                continue
            if rules is None:
                rules = _horizontal_rules(page)
            # Require the full top rule just below the caption, not a short
            # underline or a rule separating rows farther into the table.
            top = min((y for x0, x1, y in rules if abs(x0 - box.x0) <= 2 and abs(x1 - box.x1) <= 2
                       and line.y1 <= y <= box.y0 + 5), default=None)
            if top is not None and top - .5 > box.y0:
                box.y0 = top - .5
                result[index] = dict(table, bbox=list(box), regions=[list(box)])
                break
    return result


def table_regions(page: fitz.Page) -> list[fitz.Rect]:
    rotation = page.rotation
    try:
        page.set_rotation(0)
        return _table_regions(page)
    finally:
        page.set_rotation(rotation)


def _table_regions(page: fitz.Page) -> list[fitz.Rect]:
    regions = []
    words = page.get_text("words")
    # The second pass handles academic tables with horizontal rules only.
    # Do not use unconstrained text detection: it can classify prose as a table.
    options_list = [{"strategy": "lines_strict"}]
    # Isolate aligned horizontal rules before text-based column inference.
    # Otherwise nearby plots can join a small table into a page-wide candidate.
    groups = {}
    for left, right, y in _horizontal_rules(page):
        key = next((k for k in groups if abs(k[0] - left) < 2 and abs(k[1] - right) < 2), (left, right))
        groups.setdefault(key, []).append(y)
    captions = [fitz.Rect(line["bbox"]) for block in page.get_text("dict")["blocks"]
                for line in block.get("lines", [])
                if _TABLE_CAPTION.match("".join(s["text"] for s in line["spans"]).strip())]
    for (left, right), ys in groups.items():
        runs = [[]]
        for y in sorted(set(ys)):
            if runs[-1] and (y - runs[-1][-1] > page.rect.height * .65 or any(
                    runs[-1][-1] < caption.y0 < y and caption.x0 < right and caption.x1 > left
                    for caption in captions)):
                runs.append([])
            if not runs[-1] or y - runs[-1][-1] > 2:
                runs[-1].append(y)
        for run in runs:
            if len(run) >= 3 and run[-1] - run[0] > 15:
                ruled = fitz.Rect(left - 1, run[0] - 1, right + 1, run[-1] + 3)
                # A table with just top/header/bottom rules has no ruled data
                # rows for find_tables to discover. Repeated separated cells
                # and numeric data confirm the entire bounded region instead.
                inside = [w for w in words if fitz.Point((w[0]+w[2])/2, (w[1]+w[3])/2) in ruled]
                rows = []
                for word in sorted(inside, key=lambda w: (w[1], w[0])):
                    row = next((r for r in rows if abs(r[0][1]-word[1]) < min(r[0][3]-r[0][1], word[3]-word[1]) * .4), None)
                    if row is None: rows.append([word])
                    else: row.append(word)
                structured = 0
                header = False
                for row in rows:
                    row.sort(key=lambda w: w[0])
                    height = max(w[3]-w[1] for w in row)
                    gaps = sum(b[0]-a[2] > height * .7 for a,b in zip(row,row[1:]))
                    structured += gaps >= 2 and any(re.search(r'\d', w[4]) for w in row)
                    header |= gaps >= 2 and sum(bool(re.search(r'[A-Za-z]{2}', w[4])) for w in row) >= 3
                if structured >= 3 or structured >= 2 and header:
                    regions.append(ruled)
                options_list.append(dict(vertical_strategy="text", horizontal_strategy="lines_strict",
                    intersection_y_tolerance=20, clip=fitz.Rect(left - 1, run[0] - 1, right + 1, run[-1] + 3),
                    add_lines=[((left, y), (right, y)) for y in run]))
    for options in options_list:
        finder = page.find_tables(**options)
        for table in finder.tables:
            if table.row_count < 2 or table.col_count < 2:
                continue
            rect = fitz.Rect(table.bbox)
            if "clip" in options:
                ruled = fitz.Rect(options["clip"])
                if rect.height >= ruled.height * .7 and rect.width >= ruled.width * .35:
                    # Text alignment can miss a sparse first/last column. Once
                    # cells are confirmed, the rules define the full table.
                    rect = ruled
            # Fraction bars and diagram edges can form a spurious vertical
            # strip through a prose column. A real table boundary does not
            # repeatedly bisect words in the surrounding sentences.
            cut_words = sum(1 for word in words
                if rect.y0 < (word[1] + word[3]) / 2 < rect.y1
                and any(word[0] + 2 < edge < word[2] - 2 for edge in (rect.x0, rect.x1)))
            if cut_words >= 3:
                continue
            if "clip" in options:
                regions = [existing for existing in regions if existing not in rect]
            if any(rect.intersects(existing) for existing in regions):
                continue
            # External header inference can include a caption. Only protect
            # actual cells; text within the table is collected below.
            regions.append(rect)
    return sorted(regions, key=lambda rect: (rect.y0, rect.x0))


def separate_tables(items: list[dict], regions: list[fitz.Rect], number: int, kind: str = "table"):
    """Split at glyph boundaries so shared PDF blocks retain nearby prose."""
    if not regions:
        return items, []
    prose, cells = [], [[] for _ in regions]
    for item in items:
        if item.get("type") != 0:
            continue
        # Flush at a table line so prose above and below never forms a union
        # rectangle covering the table.
        lines = []
        for line in item["lines"]:
            spans = []
            touched = False
            for span in line["spans"]:
                chars = []
                for char in span["chars"]:
                    box = fitz.Rect(char["bbox"])
                    center = (box.tl + box.br) / 2
                    target = next((i for i, rect in enumerate(regions) if center in rect), None)
                    if target is None:
                        chars.append(char)
                    else:
                        cells[target].append((char, span["size"]))
                        touched = True
                if chars:
                    box = fitz.Rect(chars[0]["bbox"])
                    for char in chars[1:]:
                        box |= fitz.Rect(char["bbox"])
                    spans.append(dict(span, chars=chars, bbox=list(box)))
            if not touched:
                # Keep the ink bounds computed before splitting tables. Word
                # spaces may use a larger font than the actual line. Rebuilding
                # its box can pull the next line into an inline formula.
                lines.append(line)
                continue
            if lines:
                prose.append(dict(item, lines=lines))
                lines = []
            if spans:
                box = fitz.Rect(spans[0]["bbox"])
                for span in spans[1:]:
                    box |= fitz.Rect(span["bbox"])
                prose.append(dict(item, lines=[dict(line, spans=spans, bbox=list(box))]))
        if lines:
            prose.append(dict(item, lines=lines))
    tables = []
    for index, (rect, chars) in enumerate(zip(regions, cells)):
        # Include glyph ascenders/descenders protruding beyond a detected rule.
        box = fitz.Rect(rect)
        for char, _ in chars:
            box |= fitz.Rect(char["bbox"])
        text = " ".join("".join(char["c"] for char, _ in chars).split())
        prefix = {"table": "t", "figure": "f", "algorithm": "a"}[kind]
        tables.append({"id": f"p{number}{prefix}{index + 1}", "page": number,
                       "kind": kind, "bbox": list(box), "regions": [list(box)],
                       "text": text, "translation_text": text, "formulas": [],
                       "font_size": sum(size for _, size in chars) / max(1, len(chars))})
    return prose, tables
