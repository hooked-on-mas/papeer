"""Recover a conservative TeX spelling for Papeer's inline formula crops.

The searchable string deliberately flattens scripts and drops some accents.
Read the *source* glyphs instead, before redaction. Unsupported layouts leave
the ordinary PDF search/copy text intact.
"""
from __future__ import annotations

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
    "⇐": "Leftarrow", "⇒": "Rightarrow", "ς": "varsigma",
})

# MMGreekItalic stores Latin character codes for the Greek glyphs. Keep in
# sync with sourceFormulaTex.ts. Do not guess unmapped symbols from the code.
_MM_GREEK = dict(zip("abdfhilmnprtvwz{}", "αβδεηθκλμξπρσςϕφψ", strict=True))

# Some MathTime subsets have no Unicode mapping for capitals. MuPDF then
# returns a control code. Its meaning depends on this particular font subset.
GREEK_CAPITALS = "ΓΔΘΛΞΠΣΥΦΨΩ"
_CAPITAL_NAMES = {_COMMANDS[c] + "1": c for c in GREEK_CAPITALS}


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
    value = unicodedata.normalize("NFKC", char)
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
    if any(text.count(a) != text.count(b) for a, b in ("()", "[]", "{}")):
        return None
    if re.search(r"^(?:[=<>≤≥∈⊆])|[=<>≤≥∈⊆+−]$|(?:max|min|lim)", text):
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
        if self.capitals and any(g.text in self.capitals and g.face == "MTMI" for g in glyphs):
            # Preserve the cached formula's spaces. Matching by position prevents
            # the same code in a different font from being converted as well.
            if "".join(c for c in text if not _spacing(c)) != "".join(g.text for g in glyphs):
                return text, None
            glyphs = [replace(g, text=self.capitals.get(g.text, g.text)) if g.face == "MTMI" else g
                      for g in glyphs]
            chars = iter(g.text for g in glyphs)
            text = "".join(c if _spacing(c) else next(chars) for c in text)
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


# Page-numbered custom Info strings travel with the translated PDF on both hosts.
# Positions are the invisible search text's PDF-space origins, as returned by PDF.js.
def write_page_math(pdf: fitz.Document, page_number: int, entries: list) -> None:
    if not entries:
        return
    if pdf.xref_get_key(-1, "Info")[0] != "xref":
        pdf.set_metadata(pdf.metadata)
    info = int(pdf.xref_get_key(-1, "Info")[1].split()[0])
    data = json.dumps(entries, ensure_ascii=True, separators=(",", ":"))
    pdf.xref_set_key(info, f"PapeerMathV1Page{page_number}", fitz.get_pdf_str(data))


def copy_page_math(source: fitz.Document, source_number: int, target: fitz.Document, target_number: int) -> None:
    kind, value = source.xref_get_key(-1, f"Info/PapeerMathV1Page{source_number}")
    if kind != "string" or len(value) > 1_000_000:
        return
    try:
        entries = json.loads(value)
    except (ValueError, RecursionError):
        return
    if isinstance(entries, list) and len(entries) <= 2000:
        write_page_math(target, target_number, entries)
