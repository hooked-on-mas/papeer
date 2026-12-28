"""Recover positioned prose islands in otherwise fixed equations.

Use the PDF's original glyph runs, before line merging interleaves indices,
limits and adjacent columns. Only the text of each island is translatable.
"""
from __future__ import annotations

import re
import unicodedata

import pymupdf as fitz

from papeer.layout.math_layout import (
    RELATION, _DIFFERENTIALS, _DISPLAY_OPERATORS, _MATH_FONT, _SHORT_PROSE, _chars, formula_only_block,
)

# Abbreviations can use a separate symbol font for the dots.
_WORD = re.compile(r"(?:[a-zA-Z][.:]){2,}[,;]?|[a-zA-Zﬀ-ﬆ]{2,}")
_OPERATORS = _DISPLAY_OPERATORS | _DIFFERENTIALS
_INFIX = frozenset("=<>≤≥≠≈≡∈∉⊂⊆⊃⊇+−-*/×÷⋅")


def _compact(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).split())


def _operand(left: str, right: str) -> bool:
    """An upright name in an operand slot is still mathematical."""
    before, after = left.rstrip(), right.lstrip()
    return ((not before or before[-1] in _INFIX or before[-1] in "([")
            and (not after or after[0] in _INFIX or after[0] in ")]")
            and bool(before or after))


def _stacked_label(block: dict, displays: list[fitz.Rect]) -> bool:
    """A word above a centered index and beside an expression shares its baseline."""
    if block.get("formulas") or not _WORD.fullmatch(block["text"].strip()):
        return False
    area = fitz.Rect(block["bbox"])
    em = block.get("font_size", area.height)
    center = (area.x0 + area.x1) / 2
    return (any(0 <= r.x0 - area.x1 < em and r.y0 < area.y1 and r.y1 > area.y0 for r in displays)
            and any(abs((r.x0 + r.x1) / 2 - center) < .35 * em
                    and r.height < .85 * em and -.25 * em < r.y0 - area.y1 < .5 * em for r in displays))


def _islands(chars: list[dict], prose: set[str]):
    """A font or baseline change separates a word from a glued-on index."""
    text = "".join(g["c"] for g in chars)
    # Large brackets can make a normal label look like a subscript.
    # Check its baseline against the *same* prose face on that row.
    body = {(g["font"], round(g["size"], 1), round(g["origin"][1], 1))
            for g in chars if not g["math_font"] and not g["c"].isspace()}
    parts = []
    for m in _WORD.finditer(text):
        a, b = m.span()
        start = a
        for pos in range(a + 1, b):
            left, right = chars[pos - 1], chars[pos]
            size = left["size"]
            if (abs(left["origin"][1] - right["origin"][1]) > .18 * size
                    or abs(size - right["size"]) > .15 * size
                    or right["bbox"][0] - left["bbox"][2] > .15 * size):
                parts.append((start, pos))
                start = pos
        parts.append((start, b))
    run = None
    for a, b in parts:
        word = unicodedata.normalize("NFKC", text[a:b])
        letters = [g for g in chars[a:b] if g["c"].isalpha()]
        if not letters:
            continue
        size = letters[0]["size"]
        # Variables, functions, scripts, identifiers and units stay untouched.
        on_baseline = (letters[0]["font"], round(size, 1), round(letters[0]["origin"][1], 1)) in body
        # Some PDFs use a separate, mostly mathematical subset for an
        # entire equation. A word also used in body text can still be
        # prose at the equation's normal size. Never override a known
        # symbol face, or promote its small indices.
        inferred = any(g["math_font"] for g in letters) and not on_baseline
        if (len(word) < 2 or not word[1:].islower() or word.casefold() in _OPERATORS
                or len(word) == 2 and word.casefold() not in _SHORT_PROSE
                or _MATH_FONT.search(letters[0]["font"])
                or inferred and (word.casefold() not in prose or text[:a][-1:].isalnum() or text[b:b + 1].isalnum())
                or any(g["flags"] & (2 | 8) for g in letters)
                or len({g["font"] for g in letters}) > 1
                or _operand(text[:a], text[b:])
                or a and chars[a - 1]["c"].isalnum() and chars[a - 1]["size"] > size * 1.18
                or (a and text[a - 1] in "_^") or text[b:b + 1] in ("_", "^")
                or re.match(r"[(\[]|\s+[(\[]\s*[A-Za-zα-ωΑ-Ω](?![a-z])", text[b:])):
            continue
        box = fitz.Rect()
        for g in chars[a:b]:
            box |= fitz.Rect(g["bbox"])
        if size < 5 or box.is_empty:
            continue
        if (run and not text[run[1]:a].strip() and abs(chars[run[0]]["origin"][1] - chars[a]["origin"][1]) < .15 * size
                and -.1 * size <= box.x0 - run[2].x1 < .8 * size):
            run = (run[0], b, run[2] | box, run[3] + " " + word)
        else:
            if run:
                yield run
            run = (a, b, box, word)
    if run:
        yield run


def collect_math_labels(items: list[dict], blocks: list[dict]) -> None:
    """Attach stable child IDs to protected blocks, leaving their geometry intact."""
    displays = [fitz.Rect(b["bbox"]) for b in blocks if b.get("kind") == "formula"]
    regions = [(b, [fitz.Rect(r) for r in b.get("regions") or [b["bbox"]]], _compact(b["text"])) for b in blocks
               if not b.get("needs_ocr") and not b.get("preserve_source")
               and not b.get("algorithm_step")
               and (b.get("kind") == "formula" or b.get("kind") == "text"
                    and (formula_only_block(b) or _stacked_label(b, displays))
                    or b.get("kind") == "table" and RELATION.search(b["text"]))]
    if not regions:
        return
    prose = {w.casefold() for b in blocks if b.get("kind") == "text" and len(b["text"].split()) >= 5
             for w in re.findall(r"\b[A-Za-z]{2,}\b", b.get("translation_text", b["text"]))}
    # An equation may span several lines of a table. Identify its column
    # from the actual relations, not from generic headings or unit suffixes.
    relations = []
    if any(b["kind"] == "table" for b, _, _ in regions):
        for item in items:
            for line in item.get("lines", []):
                expression = "".join(c["c"] for c in _chars(line))
                relation = RELATION.search(expression)
                if relation and not re.search(r"[A-Za-z]{2,}\s+[A-Za-z]{2,}", expression[:relation.start()]):
                    relations.append(fitz.Rect(line["bbox"]))
    seen = set()
    for item in items:
        for line in item.get("lines", []):
            if tuple(line.get("dir", (1, 0))) != (1, 0):
                continue
            rect = fitz.Rect(line["bbox"])
            owners = [(b, boxes, source) for b, boxes, source in regions
                      if b["bbox"][1] < rect.y1 and b["bbox"][3] > rect.y0
                      and b["bbox"][0] < rect.x1 and b["bbox"][2] > rect.x0]
            if not owners:
                continue
            chars = _chars(line)
            raw = "".join(g["c"] for g in chars)
            for a, b, box, phrase in _islands(chars, prose):
                center = (box.tl + box.br) / 2
                # Tall indices can overlap another line of body text.
                # The phrase must also belong to the extracted equation.
                key = _compact(phrase)
                owner = next((block for block, boxes, source in owners
                              if key in source and any(r.contains(center) for r in boxes)), None)
                bounds = (box.x0, box.y0, box.x1, box.y1)
                if not owner or bounds in seen:
                    continue
                if chars[a]["math_font"] and chars[a]["size"] < .85 * owner.get("font_size", 0):
                    continue
                # Bold keywords in enumerated pseudocode, or vector names
                # in isolated fragments, have no equation to qualify.
                if chars[a]["flags"] & 16 and not RELATION.search(owner["text"]):
                    continue
                if owner["kind"] == "text" and not owner.get("formulas"):
                    if key != _compact(owner["text"]):
                        continue
                    owner["kind"] = "formula"
                if owner["kind"] == "table":
                    if any(box.intersects(fitz.Rect(c["bbox"])) for c in owner.get("text_cells", ())):
                        continue
                    if not any(r.intersects(fitz.Rect(owner["bbox"])) and r.x1 > box.x0 and r.x0 < box.x1
                               and -1 <= box.y0 - r.y0 <= 2.6 * box.height for r in relations):
                        continue
                seen.add(bounds)
                labels = owner.setdefault("math_labels", [])
                # Some publishers put every word of one phrase in its
                # own PDF line. Rejoin only contiguous runs on one baseline.
                if labels and owner["kind"] == "formula":
                    prev = labels[-1]
                    combined = prev["text"] + " " + phrase
                    if (abs(box.y0 - prev["bbox"][1]) < .1 * box.height
                            and 0 <= box.x0 - prev["bbox"][2] < 1.15 * box.height
                            and combined in " ".join(owner["text"].split())):
                        union = fitz.Rect(prev["bbox"]) | box
                        prev.update(text=combined, bbox=[union.x0, union.y0, union.x1, union.y1],
                                    expression=" ".join(owner["text"].split()).replace(combined, "【" + combined + "】", 1))
                        continue
                expression = raw[max(0, a - 70):a] + "【" + phrase + "】" + raw[b:b + 70]
                if not (raw[:a] + raw[b:]).strip() and raw.strip() in owner["text"]:
                    expression = owner["text"].replace(raw.strip(), expression, 1)[:180]
                labels.append(dict(id=f"{owner['id']}m{len(labels) + 1}", page=owner["page"],
                                   kind="math_label", text=phrase, bbox=list(bounds),
                                   baseline=chars[a]["origin"][1], font_size=chars[a]["size"],
                                   expression=expression))
