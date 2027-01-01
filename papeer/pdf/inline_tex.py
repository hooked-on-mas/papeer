"""Recover a conservative TeX spelling for Papeer's inline formula crops.

The searchable string deliberately flattens scripts and drops some accents.
Read the *source* glyphs instead, before redaction. Unsupported layouts leave
the ordinary PDF search/copy text intact.
"""
from __future__ import annotations

from bisect import bisect_left
from collections import defaultdict
from dataclasses import dataclass, replace
import json
import re
from statistics import median
import unicodedata

import pymupdf as fitz

from papeer.pdf.pdf_math_crops import encoding_differences


_COMMANDS = dict(zip(
    "αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΥΦΨΩ",
    "alpha beta gamma delta varepsilon zeta eta theta iota kappa lambda mu nu xi pi rho sigma tau "
    "upsilon varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega".split(),
    strict=True,
))
_COMMANDS.update({
    "ϕ": "phi", "ϵ": "epsilon", "ϑ": "vartheta", "∈": "in", "∉": "notin", "⊂": "subset",
    "⊆": "subseteq", "⊃": "supset", "⊇": "supseteq", "≈": "approx", "≡": "equiv",
    "∇": "nabla", "∂": "partial", "≤": "le", "≥": "ge", "→": "to", "←": "gets",
    "∞": "infty", "∼": "sim", "∗": "ast", "⋆": "star", "⊗": "otimes", "∑": "sum",
    "⊙": "odot", "⋅": "cdot", "×": "times", "±": "pm", "◦": "circ", "⋯": "cdots",
    "…": "ldots", "∀": "forall", "∃": "exists", "⩽": "leqslant", "⩾": "geqslant",
    "∧": "wedge", "∨": "vee", "∝": "propto", "∣": "mid", "≃": "simeq", "≅": "cong",
    "∥": "Vert", "‖": "Vert", "⊤": "top", "⟨": "langle", "⟩": "rangle", "≠": "ne",
    "⇐": "Leftarrow", "⇒": "Rightarrow", "ς": "varsigma", "↑": "uparrow", "↓": "downarrow",
})

# MMGreekItalic stores Latin character codes for the Greek glyphs. Keep in
# sync with sourceFormulaTex.ts. Do not guess unmapped symbols from the code.
_MM_GREEK = dict(zip("abdfhilmnprtvwz{}", "αβδεηθκλμξπρσςϕφψ", strict=True))

# Some MathTime subsets have no Unicode mapping for capitals. MuPDF then
# returns a control code. Its meaning depends on this particular font subset.
_GREEK_CAPITALS = "ΓΔΘΛΞΠΣΥΦΨΩ"
_CAPITAL_NAMES = {_COMMANDS[c] + "1": c for c in _GREEK_CAPITALS}
# STIXMathCalligraphy encodes the upper-case alphabet in its private range.
# MuPDF truncates the suffix of this font's name in the text layer.
_CALLIGRAPHIC = {chr(0xE22D + i): chr(65 + i) for i in range(26)}
RECOVERED_CHARACTERS = _GREEK_CAPITALS + "".join(_MM_GREEK.values()) + "≠∉" + "".join(_CALLIGRAPHIC.values())


def _capital_codes(page: fitz.Page) -> dict[str, str]:
    fonts = {xref for xref, _, _, name, *_ in page.get_fonts() if name.split("+")[-1] == "MTMI"}
    if len(fonts) != 1:
        return {}
    names = encoding_differences(page.parent, next(iter(fonts)))
    return {chr(code): _CAPITAL_NAMES[name] for code, name in names.items() if code < 32 and name in _CAPITAL_NAMES}


def _spacing(char: str) -> bool:
    # Math fonts can use tab or CR as a glyph code too (see math_layout).
    return char.isspace() and ord(char) >= 32


@dataclass(frozen=True)
class Glyph:
    text: str
    x: float
    y: float
    size: float
    face: str
    flags: int
    end: float
    fraction: str | None = None


def _symbol(g: Glyph) -> str:
    if g.fraction:
        return g.fraction
    char, face = g.text, g.face.upper()
    if face.startswith("STIXMATHCALLIGRAPHY") and char in _CALLIGRAPHIC:
        return rf"\mathcal{{{_CALLIGRAPHIC[char]}}}"
    if face == "MMGREEKITALIC":
        char = _MM_GREEK.get(char, char)
        if char not in _COMMANDS:
            raise ValueError("unknown Greek glyph")
    elif face in {"MMRELATION", "MMVARIABLE", "MMETC"}:
        raise ValueError("unknown math encoding")
    if face.startswith("CMEX"):
        raise ValueError("extension glyph")
    # Some STIX subsets map a mathematical character to its low 16 bits.
    if face.startswith("STIX") and 0xD400 <= ord(char) <= 0xD7FF:
        char = chr(ord(char) + 0x10000)
    name = unicodedata.name(char, "")
    # NFKC merges distinct TeX symbols such as ϑ and θ, and ϵ and ε.
    value = char if char in _COMMANDS else unicodedata.normalize("NFKC", char)
    if " PHI SYMBOL" in name:
        value = "ϕ"
    if face.startswith("CMMI") and char == "ϕ":
        value = "φ"
    command = _COMMANDS.get(value) or _COMMANDS.get(char)
    bold = "BOLD" in name or "BOLD" in face or g.flags & 16
    italic = "ITALIC" in name or "ITALIC" in face or g.flags & 2 or face.startswith("CMMI")
    if command:
        return rf"\boldsymbol{{\{command}}}" if bold else "\\" + command + " "
    if value in ("{", "}"):
        return "\\" + value
    if value == "−":
        return "-"
    if re.fullmatch(r"[0-9()[\]|/<>.,:;!+*=~-]", value):
        return value
    if not re.fullmatch("[a-zA-Z]", value):
        raise ValueError("unknown symbol")
    if "DOUBLE-STRUCK" in name or face.startswith("MSBM"):
        style = "mathbb"
    elif " SCRIPT " in name or face.startswith("CMSY") and value.isupper():
        style = "mathcal"
    elif bold:
        style = "boldsymbol" if italic else "mathbf"
    elif "SANS-SERIF" in name or face.startswith("CMSS"):
        style = "mathsf"
    elif not italic:
        style = "mathrm"
    else:
        return value
    return rf"\{style}{{{value}}}"


def _row(glyphs: list[Glyph], baseline: float, em: float, bars: list[fitz.Rect], depth=0) -> str:
    if depth > 2 or em <= 0:
        raise ValueError("complex layout")
    # A small Palatino subscript can be displaced by just .07 em. Keep
    # baseline jitter of full-sized letters separate from reduced scripts.
    def on_line(g):
        return abs(g.y - baseline) < (.06 if g.size < .94 * em else .105) * em

    base = sorted((g for g in glyphs if on_line(g)), key=lambda g: g.x)
    if not base:
        raise ValueError("missing base")
    scripts = [defaultdict(list) for _ in base]
    hats = set()
    for g in glyphs:
        if on_line(g):
            continue
        if g.text in ("ˆ", "̂", "^") or g.face.startswith("CMEX") and g.text == "b":
            index = min(range(len(base)), key=lambda i: abs(base[i].x - g.x))
            if index in hats or abs(base[index].x - g.x) > .5 * em:
                raise ValueError("ambiguous accent")
            hats.add(index)
            continue
        index = next((i for i in reversed(range(len(base))) if base[i].x < g.x - .08 * em), -1)
        if index < 0 or g.size > .94 * em or abs(g.y - baseline) > em:
            raise ValueError("unattached script")
        if base[index].text in ("=", "+", "−", "-", "≤", "≥", "∈", ",", "(", "["):
            # A lost fraction bar can leave two small rows next to an operator.
            raise ValueError("missing operand")
        scripts[index]["_" if g.y > baseline else "^"].append(g)
    overlined = set()
    for bar in bars:
        covered = [i for i, g in enumerate(base) if bar.x0 - .15 * em < g.x < bar.x1 - .08 * em]
        if len(covered) != 1 or bar.width > 1.8 * em or covered[0] in overlined:
            raise ValueError("ambiguous overline")
        overlined.add(covered[0])
    result = ""
    for i, g in enumerate(base):
        atom = _symbol(g)
        if i in hats:
            atom = rf"\hat{{{atom.strip()}}}"
        for marker in ("_", "^"):
            group = scripts[i].get(marker)
            if group:
                anchor = max(group, key=lambda a: (a.size, -a.x))
                sub = _row(group, anchor.y, anchor.size, [], depth + 1)
                atom = atom.rstrip() + marker + "{" + sub + "}"
        if i in overlined:
            atom = rf"\overline{{{atom.strip()}}}"
        result += atom
    # Merge adjacent upright letters in labels such as ICNN, preserving scripts.
    return re.sub(r"(?:\\mathrm\{[A-Za-z]\}){2,}", lambda m: "\\mathrm{" +
                  "".join(re.findall(r"\{(.)\}", m[0])) + "}", result.strip())


def _fraction(row: list[Glyph], bar: fitz.Rect, baseline: float, em: float) -> list[Glyph]:
    group = [g for g in row if bar.x0 <= (g.x + g.end) / 2 <= bar.x1]

    def part(chars):
        if not chars:
            raise ValueError("incomplete fraction")
        anchor = max(chars, key=lambda a: (a.size, -a.x))
        return _row(chars, anchor.y, anchor.size, [], 1)

    numerator = part([g for g in group if g.y < bar.y0])
    denominator = part([g for g in group if g.y > baseline])
    if any(bar.y0 <= g.y <= baseline for g in group):
        raise ValueError("ambiguous fraction")
    frac = rf"\frac{{{numerator}}}{{{denominator}}}"
    return [g for g in row if g not in group] + [Glyph("", bar.x0, baseline, em, "", 0, bar.x1, frac)]


def inline_tex(glyphs: list[Glyph], baseline: float, rules: list[fitz.Rect]) -> str | None:
    if not glyphs or len(glyphs) > 160:
        return None
    text = "".join(g.text for g in glyphs)
    if any(text.count(a) != text.count(b) for a, b in ("()", "[]", "{}", "⟨⟩")) or sum(text.count(c) for c in "∥‖|") % 2:
        return None
    if re.search(r"^[=<>≤≥∈∉⊆→←⇒⇐]|[=<>≤≥∈∉⊆→←⇒⇐+−×⋅/]$|(?:max|min|lim)", text):
        return None
    # Initials and uppercase abbreviations in a prose face are not sufficient
    # evidence of a formula. Do not discard products from math fonts.
    if re.fullmatch(r"[A-Z](?:[. -]*[A-Z])+", text) and all(
            abs(g.y - baseline) < .5 and not g.face.startswith(("CM", "MT", "MM", "STIX")) for g in glyphs):
        return None
    sizes = [g.size for g in glyphs if abs(g.y - baseline) < .5]
    if not sizes:
        return None
    em = median(sizes)
    # STIX positions large delimiters and summation signs by their top.
    row = [replace(g, y=baseline) if g.face.startswith("STIXMathExtensions") and g.text in "()[]∑"
           and .44 * em < baseline - g.y < .91 * em else g for g in glyphs]
    left, right = min(g.x for g in row), max(g.end for g in row)
    bars = []
    try:
        for rule in rules:
            if not (left - .3 * em <= rule.x0 < rule.x1 <= right + .3 * em
                    and baseline - em * 1.1 <= rule.y0 <= baseline + em * .25):
                continue
            if rule.y0 < baseline - .42 * em:
                bars.append(rule)
            elif rule.y0 < baseline - .12 * em:
                row = _fraction(row, rule, baseline, em)
            else:
                return None
        return _row(row, baseline, em, bars)
    except ValueError:
        return None


def _negated_relations(text: str, glyphs: list[Glyph]) -> tuple[str, list[Glyph]]:
    # MathTime paints the slash first, sometimes to the right of the
    # relation's origin. Resolve overlays before sorting glyphs by x.
    for mark, face, relation, symbol in (("\u0338", "MTSY", "=", "≠"), ("/", "MTMI", "∈", "∉")):
        pattern = mark + r"\s*" + relation
        if not re.search(pattern, text):
            continue
        pairs = [(i, a, b) for i, (a, b) in enumerate(zip(glyphs, glyphs[1:]))
                 if a.text == mark and b.text == relation]
        if len(pairs) != len(re.findall(pattern, text)) or not all(
                a.face == face and b.face == "MTSY" and abs(a.y - b.y) < .1 and abs(a.x - b.x) < .3 * b.size
                for _, a, b in pairs):
            continue
        glyphs = glyphs.copy()
        for i, _, base in reversed(pairs):
            glyphs[i:i + 2] = [replace(base, text=symbol)]
        text = re.sub(pattern, " " + symbol, text)
    return text, glyphs


class PageFormulas:
    """Index raw glyphs once, using the same unrotated origins as math_layout."""
    def __init__(self, page: fitz.Page):
        self.glyphs = {}
        self.capitals = _capital_codes(page)
        blocks = page.get_text("rawdict", flags=fitz.TEXTFLAGS_RAWDICT & ~fitz.TEXT_PRESERVE_IMAGES)["blocks"]
        for block in blocks:
            for line in block.get("lines", []):
                for span in line["spans"]:
                    for char in span["chars"]:
                        if _spacing(char["c"]):
                            continue
                        origin = tuple(char["origin"])
                        glyph = Glyph(char["c"], *origin, span["size"], span["font"], span["flags"], char["bbox"][2])
                        self.glyphs[origin] = glyph if origin not in self.glyphs else None
        self.rules = [d["rect"] for d in page.get_drawings() if d["rect"].height < 1.2 and d["rect"].width > 1]

    def recover(self, formula: dict) -> tuple[str, str | None]:
        text = formula["text"]
        origins = formula.get("glyph_origins")
        if not origins:
            return text, None
        glyphs = []
        for pos in origins:
            glyph = self.glyphs.get(tuple(pos))
            if glyph is None:
                return text, None
            glyphs.append(glyph)
        if any((g.face == "MTMI" and g.text in self.capitals) or g.face == "MMGreekItalic"
               or (g.face.startswith("STIXMathCalligraphy") and g.text in _CALLIGRAPHIC) for g in glyphs):
            # Preserve the cached formula's spaces. Matching by position prevents
            # the same code in a different font from being converted as well.
            if "".join(c for c in text if not _spacing(c)) != "".join(g.text for g in glyphs):
                return text, None
            glyphs = [replace(g, text=self.capitals.get(g.text, g.text)) if g.face == "MTMI" else
                      replace(g, text=_MM_GREEK.get(g.text, g.text)) if g.face == "MMGreekItalic" else g for g in glyphs]
            chars = iter(_CALLIGRAPHIC.get(g.text, g.text) if g.face.startswith("STIXMathCalligraphy") else g.text
                         for g in glyphs)
            text = "".join(c if _spacing(c) else next(chars) for c in text)
        text, glyphs = _negated_relations(text, glyphs)
        if re.search(r"/\s*∈", text):
            return text, None
        if formula.get("extra_ink") or formula.get("baseline") is None:
            return text, None
        return text, inline_tex(glyphs, formula["baseline"], self.rules)


def recover_formula(original: fitz.Document, number: int, formula: dict, indexes: dict) -> tuple[str, str | None]:
    # A paragraph can flow onto another output page. Resolve each formula
    # against the very same source page that supplied its rendered image.
    source_number = formula.get("source_page", number)
    if source_number not in indexes:
        indexes[source_number] = PageFormulas(original[source_number - 1])
    return indexes[source_number].recover(formula)


def display_slots(blocks: list[dict], painted: set[str], matrix: fitz.Matrix) -> dict:
    """Keep consecutive source equation fragments together before the next translated block."""
    slots, pending = {}, []
    for block in blocks:
        if block["id"] in painted:
            if pending:
                slots[block["id"]], pending = pending, []
        elif block.get("kind") == "formula":
            pending.append([round(v, 3) for v in fitz.Rect(block["bbox"]) * matrix])
    if pending:
        slots[None] = pending
    return slots


def formula_order(page: fitz.Page, start: int, events: list) -> list:
    """Map each preserved equation or inline image to the next typeset word.

    MuPDF numbers images and text in the same draw sequence. PDF.js can split
    a word differently, so address it by its first glyph, not by a span index.
    A null destination means the equation ends the page.
    """
    if not events:
        return []
    matrix = ~page.transformation_matrix
    positions, points = [], []
    for span in page.get_texttrace():
        if span["seqno"] < start:
            continue
        for code, _, origin, _ in span["chars"]:
            if 0 <= code <= 0x10FFFF and not chr(code).isspace():
                positions.append(span["seqno"])
                points.append([round(v, 3) for v in fitz.Point(origin) * matrix])
                break
    if not points:
        return []
    order = [points[0]]
    for index, source in events:
        pos = bisect_left(positions, index)
        order.append([points[pos] if pos < len(points) else None, source])
    return order


# Page-numbered custom Info strings travel with the translated PDF on both hosts.
def write_page_math(pdf: fitz.Document, page_number: int, entries: list, order: list | None = None) -> None:
    if not entries and not order:
        return
    if pdf.xref_get_key(-1, "Info")[0] != "xref":
        pdf.set_metadata(pdf.metadata)
    info = int(pdf.xref_get_key(-1, "Info")[1].split()[0])
    for key, rows in (("Math", entries), ("Order", order)):
        if rows:
            data = json.dumps(rows, ensure_ascii=True, separators=(",", ":"))
            pdf.xref_set_key(info, f"Papeer{key}V1Page{page_number}", fitz.get_pdf_str(data))


def copy_page_math(source: fitz.Document, source_number: int, target: fitz.Document, target_number: int) -> None:
    def read(key):
        kind, value = source.xref_get_key(-1, f"Info/Papeer{key}V1Page{source_number}")
        if kind != "string" or len(value) > 1_000_000:
            return []
        try:
            rows = json.loads(value)
        except (ValueError, RecursionError):
            return []
        return rows if isinstance(rows, list) and len(rows) <= 2000 else []

    write_page_math(target, target_number, read("Math"), read("Order"))
