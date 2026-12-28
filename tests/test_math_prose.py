"""Equation prose travels through the ordinary provider, cache and PDF renderer."""
import json
import threading
from typing import cast

import pymupdf as fitz

from papeer.layout.math_prose import collect_math_labels
from papeer.pdf.pdf_engine import build_translated_pdf, extract_pdf, translation_units
from papeer.pdf.pdf_math_labels import draw_math_labels
from papeer.translation.translation import translate_batch
from papeer.translation.translation_context import contextual_units


def test_unseen_connector_uses_only_provider_output_and_keeps_both_operands(tmp_path):
    source = tmp_path / "source.pdf"
    with fitz.open() as pdf:
        p = pdf.new_page(width=400, height=500)
        p.insert_text((35, 60), "The relation below defines the feasible process.")
        p.insert_text((50, 110), "x = 1    provided that    y > 0", fontsize=10)
        p.insert_text((330, 110), "(23)", fontsize=10)
        p.insert_text((50, 150), "max F(x) = log(x)", fontsize=10)
        coords = {s: p.search_for(s)[0] for s in ("x = 1", "y > 0", "(23)", "log(x)")}
        pdf.save(source)
    document = extract_pdf(source)
    units = contextual_units(document, translation_units(document))
    label, = [u for u in units if "math_label" in u]
    assert label["text"] == "provided that"
    assert all("provided" not in u["text"] for u in units if u != label)

    class Translator:
        def generate(self, prompt, request, schema):
            item, = json.loads(request)["blocks"]
            assert item["text"] == "provided that"
            context = item["context"]["math_label"]
            assert "【provided that】" in context["expression"] and context["max_chars"] > 0
            return json.dumps({"translations": [{"id": item["id"], "text": "ただし"}]})

    done = {}
    translate_batch(Translator(), [label], threading.Event(), lambda _: None, done.update)
    out = tmp_path / "translated.pdf"
    report = build_translated_pdf(source, document, {label["block"]: done[label["id"]]}, out)
    assert report["skipped_math_labels"] == []
    with fitz.open(out) as pdf:
        assert pdf[0].search_for("ただし") and not pdf[0].search_for("provided")
        for word, rect in coords.items():
            assert pdf[0].search_for(word)[0].irect == rect.irect
    report = build_translated_pdf(source, document, {label["block"]: "非常に長い説明文" * 12}, out)
    assert report["skipped_math_labels"] == [label["block"]]
    with fitz.open(out) as pdf:
        assert pdf[0].search_for("provided that")


def test_operator_subscript_and_equation_number_never_become_labels(tmp_path):
    source = tmp_path / "plain.pdf"
    with fitz.open() as pdf:
        p = pdf.new_page()
        p.insert_text((50, 70), "The following expression is used in the computation.")
        p.insert_text((100, 150), "x", fontname="tiit", fontsize=12)
        p.insert_text((106, 153), "active", fontsize=7)
        p.insert_text((140, 150), "= argmax f(x) + Rank(x) + Bu", fontsize=12)
        p.insert_text((380, 150), "(5)", fontsize=10)
        pdf.save(source)
    doc = extract_pdf(source)
    assert not [u for u in translation_units(doc) if "math_label" in u]


def test_tall_formula_box_overlapping_a_neighbor_does_not_capture_its_prose():
    with fitz.open() as pdf:
        page = pdf.new_page()
        page.insert_text((40, 65), "Compute the error", fontsize=10)
        page.insert_text((40, 80), "x = y", fontsize=10)
        block = dict(id="p1b1", page=1, kind="formula", text="x = y", bbox=[35, 50, 180, 90])
        collect_math_labels(cast(dict, page.get_text("rawdict"))["blocks"], [block])
        assert "math_labels" not in block


def test_operator_with_a_spaced_argument_and_upright_operands_are_protected():
    with fitz.open() as pdf:
        page = pdf.new_page()
        text = "energy = cost + Scale (k)   provided that   x > 0"
        page.insert_text((40, 65), text, fontsize=10)
        block: dict = dict(id="p1b1", page=1, kind="formula", text=text, bbox=[30, 50, 380, 90])
        collect_math_labels(cast(dict, page.get_text("rawdict"))["blocks"], [block])
        assert [l["text"] for l in block["math_labels"]] == ["provided that"]


def test_detached_word_over_a_centered_index_stays_with_the_display():
    with fitz.open() as pdf:
        page = pdf.new_page()
        page.insert_text((40, 70), "Optimize", fontsize=10)
        word: dict = dict(id="w", page=1, kind="text", text="Optimize", bbox=[40, 60, 80, 72], font_size=10)
        index = dict(id="i", page=1, kind="formula", text="i", bbox=[58, 72, 62, 79])
        term = dict(id="f", page=1, kind="formula", text="x", bbox=[83, 61, 93, 72])
        items = cast(dict, page.get_text("rawdict"))["blocks"]
        collect_math_labels(items, [word, term])
        assert word["kind"] == "text" and "math_labels" not in word
        collect_math_labels(items, [word, index, term])
        assert word["kind"] == "formula" and word["math_labels"][0]["text"] == "Optimize"


def test_redaction_preserves_original_if_another_glyph_touches_the_phrase():
    with fitz.open() as pdf:
        page = pdf.new_page()
        page.insert_text((40, 80), "x = y unless z < 0", fontsize=12)
        block: dict = dict(id="p1b1", page=1, kind="formula", text="x = y unless z < 0", bbox=[30, 60, 200, 90])
        collect_math_labels(cast(dict, page.get_text("rawdict"))["blocks"], [block])
        label, = block["math_labels"]
        page.insert_text((label["bbox"][0] + 1, 82), "i", fontsize=8)
        before = page.get_pixmap().digest
        skipped = draw_math_labels(page, [block], {label["id"]: "除外"}, fitz.Font("japan"), [], [])
        assert skipped == [label["id"]]
        assert page.get_pixmap().digest == before


def test_restored_clips_count_only_the_original_glyphs():
    with fitz.open() as src, fitz.open() as out:
        source = src.new_page()
        text = "x = y unless z < 0"
        source.insert_text((40, 80), text, fontsize=12)
        source.insert_text((40, 120), "Other content", fontsize=12)
        block: dict = dict(id="p1b1", page=1, kind="formula", text=text, bbox=[30, 60, 200, 90])
        collect_math_labels(cast(dict, source.get_text("rawdict"))["blocks"], [block])
        label, = block["math_labels"]
        page = out.new_page()
        for clip in [fitz.Rect(block["bbox"]), fitz.Rect(30, 100, 200, 150)]:
            page.show_pdf_page(clip, src, 0, clip=clip)
        before = page.get_pixmap(clip=clip).digest
        assert not draw_math_labels(page, [block], {label["id"]: "除外"}, fitz.Font("japan"), [], [],
                                    restored_from=source)
        assert page.search_for("除外")
        assert page.get_pixmap(clip=clip).digest == before
