"""Place translated prose on the source baseline without retypesetting math."""
from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable

import pymupdf as fitz

from papeer.layout.reading_flow import resolve_unit_joins


def _matches_source(cut: fitz.Rect, glyphs: list[tuple[fitz.Rect, str]], source: str) -> bool:
    """A different run or a touching script would be erased by this redaction."""
    inside = sorted((r.x0, c) for r, c in glyphs if r.intersects(cut))
    actual = "".join(c for _, c in inside)
    return (unicodedata.normalize("NFKC", actual)
            == unicodedata.normalize("NFKC", "".join(source.split())))


def _remove(page: fitz.Page, cuts: list[fitz.Rect]) -> None:
    for cut in cuts:
        page.add_redact_annot(cut, fill=None, cross_out=False)
    page.apply_redactions(images=0, graphics=0, text=0)


def _local_removal(page: fitz.Page, cuts: list[fitz.Rect]) -> bool:
    """Rewriting a PDF form can displace unrelated glyphs in another column."""
    def positions(p, excluded):
        return {(c[0], c[1], round(c[2][0], 3), round(c[2][1], 3))
                for span in p.get_texttrace() for c in span["chars"] if c[0] != 32
                and not any(r.intersects(fitz.Rect(c[3])) for r in excluded)}

    number = page.number
    if number is None:
        return False
    with fitz.open() as probe:
        probe.insert_pdf(page.parent, from_page=number, to_page=number, links=False, annots=False, widgets=False)
        copy = probe[0]
        before = positions(copy, cuts)
        _remove(copy, cuts)
        return before == positions(copy, ())


def draw_math_labels(page: fitz.Page, blocks: list[dict], translations: dict[str, str],
                     font: fitz.Font, painted: list[fitz.Rect], obstacles: list[fitz.Rect], *,
                     restored_from: fitz.Page | None = None,
                     background: Callable[[fitz.Rect], tuple[float, float, float]] | None = None) -> list[str]:
    """Never erase a source label unless its complete translation fits."""
    labels = [label for b in blocks if not b.get("preserve_source") and not b.get("needs_ocr")
              and b.get("kind") in {"formula", "table"}
              for label in b.get("math_labels", ()) if label["id"] in translations]
    if not labels:
        return []
    # Each restored clip references the *whole* source page in its form.
    # Count each source glyph once, before clipping created duplicates.
    source = restored_from if restored_from is not None else page
    glyphs = [(fitz.Rect(c[3]), chr(c[0])) for span in source.get_texttrace() for c in span["chars"]
              if 0 <= c[0] <= 0x10ffff and not chr(c[0]).isspace() and c[3][2] > c[3][0]]
    protected = painted + [r + (-.3, -.3, .3, .3) for r in obstacles] + [r for r, _ in glyphs]
    skipped = []
    plans = []
    for label in labels:
        box = fitz.Rect(label["bbox"])
        cut = box + (.4, box.height * .3, -.4, -box.height * .3)
        text = resolve_unit_joins(translations[label["id"]]).strip()
        if (not text or text == label["text"] or re.search(r"[\r\nA-Za-z0-9]", text)
                or any(not font.has_glyph(ord(c)) for c in text)
                or any(box.intersects(r) for r in painted)
                or not _matches_source(cut, glyphs, label["text"])):
            skipped.append(label["id"])
            continue
        # A Type 3 box may describe only the ink, not the full em.
        size = min(label["font_size"], box.height * 1.25)
        width = font.text_length(text, fontsize=1) * size
        if width <= 0:
            skipped.append(label["id"])
            continue
        # Borrow at most half of a free gap from each side. This also
        # prevents adjacent independent labels from claiming the same space.
        area = fitz.Rect(box)
        if width > box.width:
            left, right = max(0, box.x0 - size), min(page.rect.width, box.x1 + size)
            for r in protected:
                if r.y1 <= box.y0 or r.y0 >= box.y1:
                    continue
                if r.x0 < box.x0 - .1:
                    left = max(left, r.x1)
                if r.x1 > box.x1 + .1:
                    right = min(right, r.x0)
            area.x0 -= max(0, (box.x0 - left - 1) / 2)
            area.x1 += max(0, (right - box.x1 - 1) / 2)
        stretch = min(1., area.width / width)
        if stretch < .55:
            skipped.append(label["id"])
            continue
        start = fitz.Point(area.x0 + (area.width - width * stretch) / 2,
                           min(box.y1 - .1 * size, max(box.y0 + .8 * size, label["baseline"])))
        plans.append((cut, box, start, text, size, stretch))
    if plans:
        cuts = [plan[0] for plan in plans]
        if restored_from is None and _local_removal(page, cuts):
            _remove(page, cuts)
        else:
            # Preserve the original text layer when removal is not local.
            for _, box, *_ in plans:
                fill = background(box) if background else (1., 1., 1.)
                page.draw_rect(box, color=None, fill=fill, overlay=True)
        for _, _, start, text, size, stretch in plans:
            writer = fitz.TextWriter(page.rect)
            writer.append(start, text, font=font, fontsize=size)
            writer.write_text(page, morph=(start, fitz.Matrix(stretch, 1)))
    return skipped
