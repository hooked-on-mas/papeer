"""Carry the source paper's navigation over to newly typeset Japanese text."""
from __future__ import annotations

from collections import defaultdict
import re
import unicodedata

import pymupdf as fitz

from papeer.layout.math_layout import MATH_TOKEN
from papeer.pdf.pdf_outline import OUTLINE_LIMIT


_SECTION_NUMBER = re.compile(r"^(?:\d+(?:\.\d+)*|[IVX]+)\.?\s+", re.I)
_REFERENCE_HEADINGS = {"references": "参考文献", "bibliography": "参考文献"}
_INTERNAL = {fitz.LINK_GOTO, fitz.LINK_NAMED}


def _title_key(text: str) -> str:
    value = unicodedata.normalize("NFKC", text).strip()
    return "".join(_SECTION_NUMBER.sub("", value).casefold().split())


def _translate_outline(pdf, pages, blocks, translations):
    """Change only bookmark titles. In particular, do not rewrite named destinations."""
    for index, (_, title, number, action) in enumerate(pdf.get_toc(simple=False)[:OUTLINE_LIMIT]):
        if action.get("kind") not in _INTERNAL or not 1 <= number <= len(pages):
            continue
        key = _title_key(title)
        candidates = set()
        for block in blocks.get(pages[number - 1], []):
            source = block["text"].strip()
            if not source:
                continue
            translated = translations.get(block["id"], "").strip()
            if _title_key(source) == key:
                # A whole multi-line title, sometimes split across several lines in both languages.
                if not translated:
                    translated = _REFERENCE_HEADINGS.get(key, "")
            elif _title_key(source.splitlines()[0]) == key and "\n" in translated:
                # A numbered subheading and its paragraph can be a single translation unit.
                translated = translated.splitlines()[0]
            else:
                continue
            # Short acronyms in a heading can be printed in the equation
            # font. PDF outline entries are plain text, so use the extracted
            # letters only when they are actually part of the source title.
            for formula in block.get("formulas", []):
                label = formula.get("text", "").strip()
                if re.fullmatch(r"[A-Z]{2,12}", label) and label in title:
                    translated = translated.replace(formula["token"], label)
            if translated and not MATH_TOKEN.search(translated):
                candidates.add(" ".join(translated.split()))
        if len(candidates) == 1:
            pdf.set_toc_item(index, title=candidates.pop())


# Keep the reference type as well as the number: [3], (3), Fig. 3 and §3
# often occur in the same paragraph and lead to four different places.
_LABELS = {
    "figure": r"(?:\bfig(?:ure)?s?\.?|図)\s*(\d+(?:\.\d+)*)",
    "table": r"(?:\btables?|表)\s*(\d+(?:\.\d+)*)",
    "algorithm": r"(?:\balgorithms?|アルゴリズム)\s*(\d+)",
    "theorem": r"(?:\btheorems?|定理)\s*(\d+(?:\.\d+)*)",
    "equation": r"[(]\s*(\d+(?:\.\d+)*[a-z]?)\s*[)]",
    "section": r"(?:\bsec(?:tion)?s?\.?|§)\s*(\d+(?:\.\d+)*)",
}
_REFERENCES = [(kind, re.compile(pattern, re.I)) for kind, pattern in _LABELS.items()]
_REFERENCES.append(("section", re.compile(r"(?<![\d.])(\d+(?:\.\d+)*)\s*節")))
_CITATION = re.compile(r"\[[\d,\s、–—−-]+\]")


def _numbers(line: str):
    for kind, pattern in _REFERENCES:
        for match in pattern.finditer(line):
            yield (kind, match[1]), match.start(1), match.end(1)
    for citation in _CITATION.finditer(line):
        for number in re.finditer(r"\d+", citation[0]):
            yield ("citation", number[0]), citation.start() + number.start(), citation.start() + number.end()


def _references(page, *, translated):
    for block in page.get_text("rawdict", flags=fitz.TEXTFLAGS_RAWDICT & ~fitz.TEXT_PRESERVE_IMAGES)["blocks"]:
        for line in block.get("lines", []):
            if tuple(line["dir"]) != (1, 0):
                continue
            # Ignore protected drawings, equations and invisible source text in
            # the output. Their original links, if present, remain in position.
            chars = [(letter, char["bbox"]) for span in line["spans"]
                     if not translated or ("PapeerSerif" in span["font"] and span.get("alpha", 255))
                     for char in span["chars"] for letter in unicodedata.normalize("NFKC", char["c"])]
            text = "".join(value for value, _ in chars)
            for key, start, end in _numbers(text):
                yield key, fitz.Rect(chars[start][1]) | fitz.Rect(chars[end - 1][1])


def _restore_links(source, page, page_map, blocks):
    links = [link for link in source.get_links()
             if link["kind"] in _INTERNAL and link.get("page") in page_map and isinstance(link.get("to"), fitz.Point)]
    if not links:
        return
    occupied = [link["from"] for link in page.get_links()]
    algorithms = [fitz.Rect(block["bbox"]) for block in blocks if block.get("kind") == "algorithm"]
    destinations = defaultdict(set)

    def place(rect, target):
        if rect.is_empty or not page.rect.contains(rect) or any(rect.intersects(other) for other in occupied):
            return
        number, x, y = target
        if number == page.number and abs(y - rect.y0) < rect.height * 2:
            return  # The figure caption or section heading itself.
        page.insert_link({"kind": fitz.LINK_GOTO, "from": rect, "page": number, "to": fitz.Point(x, y)})
        occupied.append(rect)

    for key, rect in _references(source, translated=False):
        center = (rect.tl + rect.br) / 2
        for link in links:
            if not link["from"].contains(center):
                continue
            number = page_map[link["page"]]
            target = page.parent[number]
            if target.rotation:
                continue
            point = link["to"]
            if link["kind"] == fitz.LINK_NAMED:
                point = point * target.transformation_matrix
            if target.rect.contains(point):
                destination = (number, point.x, point.y)
                destinations[key].add(destination)
                # A full-page redaction recovery can restore pseudocode as
                # clipped source content, without its original annotations.
                if any(box.contains(center) for box in algorithms):
                    place(rect, destination)
    if not destinations:
        return
    for key, rect in _references(page, translated=True):
        targets = destinations.get(key)
        if targets and len(targets) == 1:
            place(rect, next(iter(targets)))


def replace_page_contents(pdf, number, previous):
    """Keep the destination page object so links and named bookmarks still point to it."""
    # Import the saved page's resources into this document first. Its geometry
    # is unchanged, and the original page still belongs to the same page tree.
    pdf.insert_pdf(previous)
    target, imported = pdf.page_xref(number - 1), pdf.page_xref(pdf.page_count - 1)
    for key in ("Contents", "Resources", "Annots"):
        pdf.xref_set_key(target, key, pdf.xref_get_key(imported, key)[1])
    pdf.delete_page(pdf.page_count - 1)


def restore_retained_navigation(original, pdf, blocks, retained, previous_toc):
    """Single-page previews lose their outgoing links to other pages and the outline."""
    if previous_toc:
        try:
            for index, (old, current) in enumerate(zip(previous_toc, pdf.get_toc())):
                level, title, number = old
                if number in retained and level == current[0] and number == current[2] and title != current[1]:
                    pdf.set_toc_item(index, title=title)
        except (ValueError, RuntimeError, IndexError):
            pass
    page_map = {i: i for i in range(pdf.page_count)}
    for number in retained:
        page = pdf[number - 1]
        if page.rotation:
            continue
        try:
            _restore_links(original[number - 1], page, page_map, [b for b in blocks if b["page"] == number])
        except (ValueError, RuntimeError, IndexError):
            continue


def restore_navigation(original, pdf, blocks, translations, selected, translate_page_numbers=None):
    """Run after selecting pages. Source page numbers in the layout are one-based."""
    if not translations:
        return
    pages = sorted(selected)
    page_map = {number - 1: index for index, number in enumerate(pages)}
    translated = selected if translate_page_numbers is None else selected & translate_page_numbers
    by_page = defaultdict(list)
    for block in blocks:
        if block["page"] in translated:
            by_page[block["page"]].append(block)
    try:
        _translate_outline(pdf, pages, by_page, translations)
    except (ValueError, RuntimeError, IndexError):
        # Malformed optional navigation must not discard a completed translation.
        pass
    for number, page_blocks in by_page.items():
        if not any(block["id"] in translations for block in page_blocks):
            continue
        page = pdf[page_map[number - 1]]
        if page.rotation:
            continue
        try:
            _restore_links(original[number - 1], page, page_map, page_blocks)
        except (ValueError, RuntimeError, IndexError):
            continue
