import json

import pymupdf as fitz

from papeer.pdf.inline_tex import Glyph, copy_page_math, inline_tex, recover_formula
from papeer.pdf.pdf_engine import build_translated_pdf, extract_pdf
from test_math_layout import make_math_pdf


def glyph(text, x, y=30, size=10, face="CMMI10"):
    return Glyph(text, x, y, size, face, 0, x + size / 2)


def test_inline_scripts_accents_faces_and_overlines():
    assert inline_tex([glyph("g", 0), glyph("θ", 6, 33, 7), glyph("−", 6, 26, 7),
                       glyph("1", 11, 26, 7)], 30, []) == r"g_{\theta}^{-1}"
    assert inline_tex([glyph("H", 0, face="CMSY10"), glyph("e", 8, 33, 7),
                       glyph("1", 12, 31.5, 5), glyph("β", 8, 26, 7)], 30, []) == r"\mathcal{H}_{e^{1}}^{\beta}"
    assert inline_tex([glyph("R", 0, face="MSBM10"), glyph("d", 8, 26, 7)], 30, []) == r"\mathbb{R}^{d}"
    assert inline_tex([glyph("ˆ", 1, 27), glyph("f", 0), glyph("i", 6, 32, 7)], 30, []) == r"\hat{f}_{i}"
    assert inline_tex([glyph("u", 0, face="STIXGeneral-BoldItalic3")], 30, []) == r"\boldsymbol{u}"
    assert inline_tex([glyph("t", 0), glyph("1", 5, 32, 7)], 30, [fitz.Rect(0, 23, 9, 23)]) == r"\overline{t_{1}}"


def test_simple_fraction_requires_a_rule_and_both_sides():
    row = [glyph("x", 0), glyph("=", 8), glyph("1", 17, 24, 7), glyph("2", 17, 34, 7)]
    bar = fitz.Rect(15, 27.5, 23, 27.5)
    assert inline_tex(row, 30, [bar]) == r"x=\frac{1}{2}"
    assert inline_tex(row[:-1], 30, [bar]) is None
    assert inline_tex(row, 30, []) is None


def test_greek_encoding_and_shallow_scripts_are_read_from_the_original_faces():
    def greek(text, x, y=30, size=7.65):
        return glyph(text, x, y, size, "MMGreekItalic")

    row = [greek("t", 0), glyph("w", 5, 30.69, 5.58, "PalatinoLTStd-Italic"),
           glyph(",", 9, size=9), greek("t", 16), greek("w", 21, 30.69, 4.74)]
    assert inline_tex(row, 30, []) == r"\rho_{w},\rho_{\varsigma}"
    assert inline_tex([greek("t", 0), greek("i", 5, 30.69, 4.74)], 30, []) == r"\rho_{\theta}"
    assert inline_tex([greek("p", 0)], 30, []) == r"\xi"
    assert inline_tex([greek("n", 0)], 30, []) == r"\mu"
    assert inline_tex([glyph("p", 0)], 30, []) == "p"
    assert inline_tex([greek("q", 0)], 30, []) is None
    assert inline_tex([glyph("x", 0), glyph("!", 6, face="MMRelation")], 30, []) is None


def test_unsupported_or_partial_equations_stay_plain():
    for text in ("x=", "(x", "√x", "max", "x$y"):
        assert inline_tex([glyph(c, i * 5) for i, c in enumerate(text)], 30, []) is None
    assert inline_tex([glyph("x", 0), glyph("y", 6, 25)], 30, []) is None


def test_source_page_follows_the_formula_across_a_paragraph_break():
    with fitz.open() as doc:
        for letter in ("x", "z"):
            doc.new_page().insert_text((40, 80), letter, fontname="tiit")
        formula = {"text": "z", "glyph_origins": [[40, 80]], "baseline": 80, "source_page": 2}
        indexes = {}
        assert recover_formula(doc, 1, formula, indexes) == ("z", "z")
        assert recover_formula(doc, 1, dict(formula, extra_ink=[[0, 0, 1, 1]]), indexes) == ("z", None)


def test_mathtime_capitals_from_subset_encoding_survive_translation(tmp_path):
    source, output = tmp_path / "source.pdf", tmp_path / "output.pdf"
    with fitz.open() as pdf:
        page = pdf.new_page(width=420, height=420)
        page.insert_text((35, 40), "Controller Design", fontname="hebo", fontsize=14)
        page.insert_text((35, 80), "The state ", fontname="tiro", fontsize=11)
        xref = page.insert_font(fontname="tiit")
        pdf.xref_set_key(xref, "BaseFont", "/ABCDEE+MTMI")
        pdf.xref_set_key(xref, "Encoding", "<</Type/Encoding/Differences[4/Theta1 9/Omega1 7/Xi1]>>")
        page.insert_text((79, 80), "\x04\x09\x07", fontname="tiit", fontsize=11)
        page.insert_text((90, 80), " evolves under feedback control.", fontname="tiro", fontsize=11)
        pdf.save(source)
    document = extract_pdf(source)
    block = next(b for b in document["blocks"] if "The state" in b["text"])
    [formula] = block["formulas"]
    assert formula["text"] == "\x04\x09\x07"
    with fitz.open(source) as pdf:
        indexes = {}
        assert recover_formula(pdf, 1, dict(formula, extra_ink=[[0, 0, 1, 1]]), indexes) == ("ΘΩΞ", None)
        assert recover_formula(pdf, 1, dict(formula, text="\x07"), indexes) == ("\x07", None)
    build_translated_pdf(source, document, {block["id"]: "状態 " + formula["token"] + " が変化する。"}, output)
    with fitz.open(output) as pdf:
        assert "ΘΩΞ" in pdf[0].get_text()
        [image] = [fitz.Rect(i["bbox"]) for i in pdf[0].get_image_info()]
        [label] = pdf[0].search_for("ΘΩΞ")
        assert abs(label.x0 - image.x0) < .05 and abs(label.x1 - image.x1) < .05
        [entry] = json.loads(pdf.xref_get_key(-1, "Info/PapeerMathV1Page1")[1])
        assert entry[2:] == ["ΘΩΞ", r"\Theta \Omega \Xi"]


def test_translated_page_keeps_plain_text_and_separate_tex_when_renumbered(tmp_path):
    source, output = tmp_path / "source.pdf", tmp_path / "output.pdf"
    make_math_pdf(source)
    document = extract_pdf(source)
    block = next(b for b in document["blocks"] if "The state" in b["text"] and b.get("formulas"))
    translation = "状態 " + block["formulas"][0]["token"] + " はフィードバック制御で変化する。"
    build_translated_pdf(source, document, {block["id"]: translation}, output)
    with fitz.open(output) as pdf, fitz.open() as retained:
        [entry] = json.loads(pdf.xref_get_key(-1, "Info/PapeerMathV1Page1")[1])
        x, y, plain, tex = entry
        assert plain == "x k" and tex == "x_{k}"
        start = fitz.Point(x, y) * pdf[0].transformation_matrix
        assert any(start in r + (-.1, -.1, .1, .1) for r in pdf[0].search_for(plain))
        retained.new_page()
        retained.insert_pdf(pdf)
        copy_page_math(pdf, 1, retained, 2)
        assert json.loads(retained.xref_get_key(-1, "Info/PapeerMathV1Page2")[1]) == [entry]
        info = int(pdf.xref_get_key(-1, "Info")[1].split()[0])
        pdf.xref_set_key(info, "PapeerMathV1Page1", "(invalid)")
        copy_page_math(pdf, 1, retained, 1)
        assert retained.xref_get_key(-1, "Info/PapeerMathV1Page1")[0] == "null"
