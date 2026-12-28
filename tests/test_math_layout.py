import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import pymupdf as fitz

from papeer.layout.bitmap_math import bitmap_glyphs, bitmap_label, insert_bitmap_math, trailing_bitmap_mark
from papeer.layout.math_layout import LAYOUT_VERSION, MATH_TOKEN, _math_ranges, annotate_math_fonts, formula_only_block, layout_blocks, merge_inline_items, merge_overlapping_prose, merge_continued_prose
from papeer.pdf.pdf_engine import build_translated_pdf, extract_pdf, translation_units
from papeer.ai.service import PaperService
from papeer.translation.translation import validate_translations
from _papers import Papers
from test_workflow import FakeProvider


def make_math_pdf(path, rotation=0):
    with fitz.open() as pdf:
        page = pdf.new_page(width=420, height=420)
        page.insert_text((35, 40), "Controller Design", fontname="hebo", fontsize=14)
        # All spans share a baseline but have different fonts and scripts.
        page.insert_text((35, 80), "The state ", fontname="tiro", fontsize=11)
        page.insert_text((79, 80), "x", fontname="tiit", fontsize=11)
        page.insert_text((85, 83), "k", fontname="tiit", fontsize=7)
        page.insert_text((91, 80), " evolves under feedback control.", fontname="tiro", fontsize=11)
        page.insert_text((105, 135), "x(k + 1) = A x(k) + B u(k)", fontname="tiit", fontsize=12)
        page.insert_text((355, 135), "(1)", fontname="tiro", fontsize=10)
        page.insert_text((35, 180), "The energy is defined by the following expression.", fontname="tiro", fontsize=11)
        page.insert_text((120, 225), "E(q) =", fontname="tiit", fontsize=12)
        page.insert_text((165, 218), "1", fontname="tiro", fontsize=10)
        page.draw_line((162, 222), (173, 222))
        page.insert_text((165, 233), "2", fontname="tiro", fontsize=10)
        page.insert_text((180, 225), "q", fontname="tiit", fontsize=12)
        page.insert_text((187, 219), "T", fontname="tiit", fontsize=7)
        page.insert_text((194, 225), "K q", fontname="tiit", fontsize=12)
        page.insert_text((355, 225), "(2)", fontname="tiro", fontsize=10)
        page.insert_text((35, 280), "This is a normal italic sentence, with no formula.", fontname="tiit", fontsize=11)
        page.set_rotation(rotation)
        pdf.save(path)


class MathLayoutTests(unittest.TestCase):
    def test_bold_indexed_products_keep_both_sides_of_definition(self):
        text = "where Axj := BjLu, Cyj := DjLv."
        chars = [dict(c=c, font="CMR10", flags=4, size=10, math_font=False) for c in text]
        for i, glyph in enumerate(chars):
            if glyph["c"] in "ABCD":
                glyph.update(font="CMBX10")
            elif glyph["c"] in "xyjuvL":
                glyph.update(font="CMMI", math_font=True, size=10 if glyph["c"] == "L" else 7)
        self.assertEqual([text[a:b] for a, b in _math_ranges(chars)], ["Axj := BjLu", "Cyj := DjLv"])

    def test_italic_articles_and_possessives_do_not_become_variables(self):
        text = "We use a priori estimates of Euler’s method."
        chars = [dict(c=c, font="Times-Italic", flags=6, size=10, math_font=False) for c in text]
        self.assertEqual(_math_ranges(chars), [])

    def test_accent_in_roman_font_stays_with_greek_variable(self):
        text = "The bound is ˜β."
        chars = [dict(c=c, font="CMR10", flags=4, size=10, math_font=c == "β") for c in text]
        self.assertEqual([text[a:b] for a, b in _math_ranges(chars)], ["˜β"])

    def test_closing_constraint_on_next_line_is_part_of_prose(self):
        token = "[[PD_MATH_a_0]]"
        prose = dict(id="a", page=1, kind="text", font_size=10, bbox=[20, 50, 260, 80],
                     text="The bound is P({x : x ≥", translation_text="The bound is " + token,
                     formulas=[dict(token=token, text="P({x : x ≥")], regions=[[20, 50, 260, 80]])
        tail = dict(id="b", page=1, kind="formula", font_size=10, bbox=[20, 82, 60, 92],
                    text="t}) ≤ f(t).", regions=[[20, 82, 60, 92]])
        merged, = merge_continued_prose([prose, tail])
        self.assertEqual(merged["formulas"][-1]["text"], tail["text"])
        self.assertEqual(len(merge_continued_prose([prose, dict(tail, text="x ≤ f(t).")])), 2)

    @staticmethod
    def _row(text, wide_gap=None):
        spans = []
        x = 40
        for i, char in enumerate(text):
            if i == wide_gap:
                x += 50
            glyph = dict(c=char, bbox=[x, 92, x + 5, 100], origin=(x, 100))
            spans.append(dict(font="STIXMath" if ord(char) > 127 or char == "=" else "Times",
                              size=10, flags=0, chars=[glyph]))
            x += 5
        return dict(bbox=[40, 92, x, 100], spans=spans)

    def test_ordinal_suffix_is_translatable_without_moving_the_variable(self):
        line = self._row("Use the 𝑖𝑡ℎ and 𝑗𝑡ℎ columns for 𝑥𝑡ℎ = 𝑦.")
        row, = layout_blocks(dict(lines=[line]), 1, 1)
        self.assertEqual(MATH_TOKEN.sub("#", row["translation_text"]), "Use the #th and #th columns for #.")
        self.assertEqual([f["text"] for f in row["formulas"]], ["𝑖", "𝑗", "𝑥𝑡ℎ = 𝑦"])

    def test_parenthesized_prose_is_not_part_of_the_variable(self):
        for text, phrase, formulas in [
            ("Consider the neighborhood (in 𝑀) 𝑉 of a point.", "(in ", ["𝑀", "𝑉"]),
            ("Use the result (i.e., 𝑥 = 𝑦) here.", "(i.e., ", ["𝑥 = 𝑦"]),
        ]:
            row, = layout_blocks(dict(lines=[self._row(text)]), 1, 1)
            self.assertIn(phrase, row["translation_text"])
            self.assertEqual([f["text"] for f in row["formulas"]], formulas)

    def test_stacked_limits_stay_in_the_display(self):
        for text in ("lim sup", "lim inf"):
            row, = layout_blocks(dict(lines=[self._row(text)]), 1, 1)
            self.assertEqual(row["kind"], "formula")

    def test_logical_qualifiers_in_a_math_face_are_sent_with_prose(self):
        for text, expected in [("x if and only if y", ["x", "y"]),
                               ("(or C=2 if k=1 or j=0)", ["C=2", "k=1", "j=0"])]:
            glyphs = [dict(c=c, font="Math", flags=2, size=10, math_font=True) for c in text]
            for c in glyphs:
                if c["c"] in "()":
                    c.update(font="Times", math_font=False)
            self.assertEqual([text[a:b] for a, b in _math_ranges(glyphs)], expected)

    def test_conditions_around_bitmap_variables_are_prose_but_a_display_stays_fixed(self):
        mixed, = layout_blocks(dict(lines=[self._row("with \ufffc and \ufffc. If")]), 1, 1)
        self.assertEqual(mixed["kind"], "text")
        self.assertEqual(MATH_TOKEN.sub("@", mixed["translation_text"]), "with @ and @. If")
        display, = layout_blocks(dict(lines=[self._row("\ufffc and \ufffc")]), 1, 1)
        self.assertEqual(display["kind"], "formula")

    def test_prose_comma_separates_definitions_without_splitting_vector_entries(self):
        row, = layout_blocks(dict(lines=[self._row("Given 𝑝(𝜉), 𝑎 denotes the coefficient.")]), 1, 1)
        self.assertEqual([f["text"] for f in row["formulas"]], ["𝑝(𝜉)", "𝑎"])
        row, = layout_blocks(dict(lines=[self._row("Given 𝑝(𝜉, 𝑎 = 𝑥), we proceed.")]), 1, 1)
        self.assertEqual([f["text"] for f in row["formulas"]], ["𝑝(𝜉, 𝑎 = 𝑥)"])

    def test_right_aligned_number_survives_translation_of_a_mixed_condition(self):
        body = "𝛿 ∈ {𝑥 that satisfies (10a)} "
        blocks = layout_blocks(dict(lines=[self._row(body + "(11c)", len(body))]), 1, 1)
        self.assertEqual([b["kind"] for b in blocks], ["text", "formula"])
        self.assertEqual(blocks[1]["text"], "(11c)")
        self.assertIn("(10a)", blocks[0]["translation_text"])
        self.assertLess(blocks[0]["bbox"][2], blocks[1]["bbox"][0])
        together, = layout_blocks(dict(lines=[self._row(body + "(11c)")]), 1, 1)
        self.assertIn("(11c)", together["text"])

    def test_mathematical_condition_with_connectives_is_in_the_translation(self):
        row, = layout_blocks(dict(lines=[self._row("for 𝑖 = 1, … , 𝑁, and")]), 1, 1)
        self.assertEqual(row["kind"], "text")
        self.assertIn("and", row["translation_text"])

    def test_italic_sentence_tails_and_lead_ins_are_translatable(self):
        for text in ["and 𝑘.", "conditions. Then", "Then", "Then, for 𝑥 ∈ (0, 1),",
                     "when 𝑥 > 𝑦.", "𝑥 ≤ 𝑦 with 𝑦 = 1."]:
            with self.subTest(text=text):
                line = self._row(text)
                for span in line["spans"]:
                    span["flags"] = 2
                row, = layout_blocks(dict(lines=[line]), 1, 1)
                self.assertEqual(row["kind"], "text")
                if "𝑥" in text:
                    self.assertNotIn("𝑥", row["translation_text"])
        display, = layout_blocks(dict(lines=[self._row("𝑥 = 1 if 𝑦 > 0")]), 1, 1)
        self.assertEqual(display["kind"], "formula")

    def test_wrapped_variable_finishes_a_sentence_without_swallowing_a_display(self):
        a = dict(id="p1b1", page=1, kind="text", font_size=9, bbox=[30, 42, 260, 62],
                 text="The variance of 𝑍 for each sample", translation_text="The variance of [[PD_MATH_p1b1_0]] for each sample",
                 formulas=[dict(token="[[PD_MATH_p1b1_0]]")], regions=[[30, 42, 260, 62]])
        tail = dict(id="p1b2", page=1, kind="formula", font_size=9, bbox=[30, 65, 35, 71],
                    text="𝑠", translation_text="𝑠", formulas=[], regions=[[30, 65, 35, 71]])
        row, = merge_continued_prose([a, tail])
        self.assertEqual(row["formulas"][-1]["text"], "𝑠")
        self.assertIn(row["formulas"][-1]["token"], row["translation_text"])
        for display in (dict(tail, bbox=[100, 65, 105, 71]), dict(tail, text="𝑠 = 𝑢 + 𝑣"),
                        dict(tail, bbox=[30, 77, 35, 83])):
            self.assertEqual(merge_continued_prose([a, display]), [a, display])

    def test_wrapped_expression_crosses_indented_first_line_but_not_a_paragraph_break(self):
        a = dict(id="p1b1", page=1, kind="text", font_size=9, bbox=[44, 42, 260, 62],
                 text="The probability of violation for 𝑍 =", translation_text="The probability of violation for [[PD_MATH_p1b1_0]]",
                 formulas=[dict(token="[[PD_MATH_p1b1_0]]")], regions=[[44, 42, 260, 62], [110, 59, 117, 62]])
        b = dict(a, id="p1b2", bbox=[30, 66, 260, 78], text="𝑋 is bounded.", translation_text="[[PD_MATH_p1b2_0]] is bounded.",
                 formulas=[dict(token="[[PD_MATH_p1b2_0]]")], regions=[[30, 66, 260, 78]])
        row, = merge_continued_prose([a, b])
        self.assertEqual(len(row["formulas"]), 2)
        self.assertEqual(len(merge_continued_prose([dict(a, text="A completed sentence."), b])), 2)
        self.assertEqual(len(merge_continued_prose([a, dict(b, bbox=[30, 78, 260, 93])])), 2)

    def test_larger_inline_call_is_not_a_display_equation(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 90), "Simulation trials use the seed ", fontsize=8)
            page.insert_text((145, 90), "rng(1000+i)", fontname="cour", fontsize=9.7)
            spans = [s for b in page.get_text("rawdict")["blocks"] for line in b["lines"] for s in line["spans"]]
        blocks = layout_blocks(dict(lines=[dict(spans=spans, bbox=[40, 79, 215, 93])]), 1, 1)
        unit, = translation_units({"blocks": blocks})
        self.assertIn("Simulation trials use the seed", unit["text"])
        self.assertEqual(blocks[0]["formulas"][0]["text"], "rng(1000+i)")

    def test_bitmap_math_between_sentence_fragments_reaches_the_translation(self):
        # The publisher places each glyph as a one-bit image mask. There
        # are no characters for the expression in the PDF text layer.
        with fitz.open() as doc:
            page = doc.new_page(width=300, height=220)
            page.insert_text((40, 75), "The value", fontsize=10)
            page.insert_text((125, 75), "is increasing.", fontsize=10)
            mask = doc.get_new_xref()
            doc.update_object(mask, "<< /Type/XObject /Subtype/Image /Width 4 /Height 6 "
                                    "/ImageMask true /BitsPerComponent 1 >>")
            doc.update_stream(mask, b"\x30\x30\x60\x60\xc0\xc0")
            resources = int(doc.xref_get_key(page.xref, "Resources")[1].split()[0])
            doc.xref_set_key(resources, "XObject", f"<< /mask {mask} 0 R >>")
            stream = page.get_contents()[-1]
            masks = "".join(f"q 3 0 0 6 {87+3*j} 145 cm /mask Do Q\n" for j in range(12))
            doc.update_stream(stream, doc.xref_stream(stream) + b"\n" + masks.encode())
            glyphs = bitmap_glyphs(page)
            items = page.get_text("rawdict", flags=fitz.TEXTFLAGS_RAWDICT & ~fitz.TEXT_PRESERVE_IMAGES)["blocks"]
        self.assertEqual(len(glyphs), 12)
        # Rows rebuilt from Type 3 glyphs have origins only on the characters.
        for line in items[0]["lines"]:
            for span in line["spans"]:
                span.pop("origin", None)
        # A mark in the next column and another on the next line are not part of this formula.
        insert_bitmap_math(items, glyphs + [fitz.Rect(225, 69, 231, 75), fitz.Rect(88, 82, 95, 88)])
        block, = layout_blocks(items[0], 1, 1)
        unit, = translation_units({"blocks": [block]})
        self.assertEqual(MATH_TOKEN.sub("@", unit["text"]), "The value @ is increasing.")
        formula, = block["formulas"]
        self.assertEqual(formula["bbox"], [87, 69, 123, 75])
        self.assertEqual(formula["baseline"], 75)

    def test_bitmap_condition_and_number_are_not_a_paragraph(self):
        label = dict(text="for\n(24)", font_size=10, bbox=[40, 60, 200, 70],
                     regions=[[40, 60, 52, 70], [180, 60, 200, 70]])
        masks = [fitz.Rect(55, 61, 61, 69)]
        self.assertTrue(bitmap_label(label, masks))
        self.assertFalse(bitmap_label(dict(label, text="for the next step"), masks))
        self.assertFalse(bitmap_label(label, [fitz.Rect(55, 75, 61, 82)]))

    def test_isolated_square_after_proof_is_not_part_of_the_paragraph(self):
        proof = dict(font_size=10, bbox=[40, 60, 280, 115], regions=[[40, 60, 280, 70], [40, 105, 100, 115]])
        square = fitz.Rect(273, 106, 280, 113)
        self.assertEqual(trailing_bitmap_mark(proof, [square]), square)
        merged = dict(proof, bbox=[40, 60, 280, 128], regions=proof["regions"] + [[40, 118, 280, 128]])
        self.assertEqual(trailing_bitmap_mark(merged, [square]), square)
        self.assertIsNone(trailing_bitmap_mark(proof, [fitz.Rect(273, 67, 280, 74)]))
        self.assertIsNone(trailing_bitmap_mark(dict(proof, regions=[[40, 105, 275, 115]]), [square]))

    def test_bitmap_constraint_does_not_take_the_lead_in_below_it(self):
        with fitz.open() as doc:
            page = doc.new_page()
            page.insert_text((90, 75), "subject to", fontsize=10)
            page.insert_text((40, 90), "where", fontsize=10)
            lines = [line for b in page.get_text("rawdict")["blocks"] for line in b["lines"]]
        item = dict(type=0, bbox=[40, 63, 140, 94], lines=lines)
        start = lines[0]["bbox"][2] + 10.5
        insert_bitmap_math([item], [fitz.Rect(start, 69, start + 6, 75)])
        constraint, prose = layout_blocks(item, 1, 1)
        self.assertEqual(constraint["kind"], "formula")
        self.assertEqual(prose["translation_text"], "where")
        self.assertEqual(prose["kind"], "text")

    def test_roman_operator_keeps_its_math_subscript_without_matching_ordinary_words(self):
        for op, index, condition in [("inf", "t", ">0"), ("max", "Q", "∈M"), ("argmin", "λ", "∈Δ")]:
            prefix = "The maximum is "
            text = prefix + op + index + condition
            chars = [dict(c=c, font="CMR10", size=10, flags=0, math_font=False) for c in text]
            for char in chars[len(prefix + op):]:
                char.update(font="CMMI7", size=7, math_font=True)
            self.assertEqual(_math_ranges(chars), [(len(prefix), len(text))])

    def test_large_word_space_does_not_hide_prose_beside_a_variable(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 110), "nodes", fontsize=8)
            page.insert_text((61.35, 110), " ", fontname="tiro", fontsize=10)
            page.insert_text((63.85, 110), "x", fontname="tiit", fontsize=8)
            spans = [s for b in page.get_text("rawdict")["blocks"] for line in b["lines"] for s in line["spans"]]
        line = dict(spans=spans, bbox=[40, 101, 69, 112])
        blocks = layout_blocks({"lines": [line]}, 1, 1)
        unit, = translation_units({"blocks": blocks})
        self.assertEqual(MATH_TOKEN.sub("@", unit["text"]), "nodes @")

    def test_disjoint_inline_fragments_join_within_a_known_column_only(self):
        items = []
        fragments = [(40, 60, 'The left column describes the proposed control method.', 'tiro'),
                     (310, 60, 'The right column describes the proposed control method.', 'tiro'),
                     (310, 150, 'with', 'tiro'), (336, 150, 'x = 1', 'tiit'),
                     (365, 150, 'then the next result follows.', 'tiro'),
                     (40, 150, 'The left column stays separate.', 'tiro')]
        for x, y, text, font in fragments:
            with fitz.open() as pdf:
                page = pdf.new_page()
                page.insert_text((x, y), text, fontname=font, fontsize=9)
                items.extend(page.get_text('rawdict')['blocks'])
        annotate_math_fonts(items)
        blocks = [b for item in merge_inline_items(items) for b in layout_blocks(item, 1, 1)]
        row = next(b for b in blocks if b['text'].startswith('with'))
        self.assertIn('x = 1', row['text'])
        self.assertIn('then the next result', row['text'])
        self.assertNotIn('left column', row['text'])
        self.assertEqual(row['kind'], 'text')

    def test_interleaved_other_column_does_not_prevent_a_sentence_tail_join(self):
        a = dict(id='a', page=1, kind='text', bbox=[310, 100, 550, 120], font_size=10,
                 text='The distance function and the symmetric weighting matrix defined by Q = 0',
                 translation_text='The distance function and the symmetric weighting matrix defined by Q = 0',
                 formulas=[], regions=[[310, 100, 550, 120]])
        other = dict(a, id='left', bbox=[40, 110, 280, 150], text='The other column is independent.')
        tail = dict(a, id='tail', bbox=[310, 121, 550, 140], text='is selected by the controller designer.',
                    translation_text='is selected by the controller designer.')
        blocks = merge_continued_prose([a, other, tail])
        self.assertEqual(len(blocks), 2)
        self.assertIn('is selected', blocks[0]['text'])
        self.assertNotIn('other column', blocks[0]['text'])

    def test_whitespace_control_code_in_inline_math_is_protected(self):
        text = 'The value \rt is known.'
        chars = [dict(c=c, font='T7' if c in '\rt' else 'Times-Roman', size=10, flags=0,
                      math_font=c in '\rt') for c in text]
        ranges = _math_ranges(chars)
        self.assertIn('\rt', [text[a:b] for a, b in ranges])

    def test_detached_accent_stays_with_inline_variable(self):
        text = 'The value V is known.'
        chars = [dict(c=c, bbox=[40 + i * 5, 93, 45 + i * 5, 101], origin=[40 + i * 5, 100])
                 for i, c in enumerate(text)]
        # A visible base glyph can use a whitespace control code in Type3.
        chars[10]['c'] = '\r'
        spans = [dict(font='Times-Roman', flags=0, size=10, chars=chars[:10]),
                 dict(font='Math', flags=0, size=10, chars=[chars[10]]),
                 dict(font='Times-Roman', flags=0, size=10, chars=chars[11:])]
        main = dict(bbox=[40, 93, 145, 101], spans=spans)
        accent = dict(bbox=[90, 90, 95, 91], spans=[dict(font='Math', flags=0, size=10,
                      chars=[dict(c='~', bbox=[90, 90, 95, 91], origin=[90, 95])])])
        blocks = layout_blocks(dict(lines=[main, accent]), 1, 1)
        self.assertEqual(len(blocks), 1)
        self.assertEqual(len(blocks[0]['formulas']), 1)
        formula = blocks[0]['formulas'][0]
        self.assertIn('~', formula['text'])
        self.assertIn([90, 95], formula['glyph_origins'])
        self.assertIn([90, 100], formula['glyph_origins'])

    def test_nested_subscript_stays_with_math_above_intervening_prose(self):
        # A subscript on the delta of kappa_delta is closer in baseline
        # to the next row, sometimes even inside a word on that row.
        def span(text, x, baseline, size, width, top, bottom, math=False):
            return dict(font="Math" if math else "Times-Roman", math_font=math, flags=0, size=size,
                        chars=[dict(c=c, origin=[x + j * width, baseline],
                                    bbox=[x + j * width, top, x + (j + 1) * width, bottom])
                               for j, c in enumerate(text)])

        for tail, start, expected in [("intermediate", 32, True), ("therefore", 5, True),
                                      ("intermediate", 32, False)]:
            with self.subTest(tail=tail, nested=expected):
                top = dict(bbox=[10, 94, 49, 104], spans=[
                    span("implies", 10, 100, 8, 3.5, 94, 100),
                    span(" ", 34.5, 100, 10, 3.5, 94, 100),
                    span("𝜅", 38, 100, 8, 4, 96, 100, True),
                    span("𝛿", 42, 103.7, 6, 2.4, 99.7, 103.8, True),
                    span("(q)", 45, 101.4, 5, 1.3, 97, 101.5, True)])
                x = 44.8 if expected else 53
                index = dict(bbox=[x, 103.1, x + 1, 106.3],
                             spans=[span("𝑖", x, 106.1, 5, 1, 103.1, 106.3, True)])
                next_line = dict(bbox=[start, 105.8, start + 4 * len(tail) + 2, 113.7],
                                 spans=[span(tail, start, 111.8, 8, 4, 105.8, 113.7),
                                        span(" ", start + 4 * len(tail), 111.8, 10, 2, 105.8, 113.7)])
                item = dict(type=0, bbox=[5, 94, 80, 114], lines=[top, index, next_line])
                merged, = merge_inline_items([item])
                first, second = merged["lines"]
                self.assertEqual(index["spans"][0] in first["spans"], expected)
                self.assertEqual(index["spans"][0] in second["spans"], not expected)
                if expected:
                    block, = layout_blocks(merged, 1, 1)
                    self.assertIn(tail, block["translation_text"])
                    self.assertEqual(len(block["formulas"]), 1)
                    self.assertIn([x, 106.1], block["formulas"][0]["glyph_origins"])

    def test_short_word_after_equation_is_prose_not_an_equation_number(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 80), 'x = 1', fontname='tiit', fontsize=10)
            page.insert_text((40, 100), 'has', fontname='tiro', fontsize=10)
            lines = [line for item in page.get_text('rawdict')['blocks'] for line in item['lines']]
        blocks = layout_blocks(dict(lines=lines), 1, 1)
        self.assertEqual([b['kind'] for b in blocks], ['formula', 'text'])

    def test_invisible_space_block_cannot_join_title_body_and_footnote(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            items = []
            for y, text in ((60, "THE PAPER TITLE"), (140, "The body describes our method."),
                            (700, "A short publication footnote.")):
                page.insert_text((40, y), text, fontsize=10)
            items.extend(page.get_text("rawdict")["blocks"])
            # A publisher's invisible positioning block spans the full page.
            with fitz.open() as blank:
                blank_page = blank.new_page()
                for y in (60, 140, 700):
                    blank_page.insert_text((40, y), " " * 50, fontsize=10)
                blank_page.insert_text((40, 50), "ABCDEFGHIJKLMNOPQRSTUVWXYZ", fontsize=.2)
                items.extend(blank_page.get_text("rawdict")["blocks"])
            annotate_math_fonts(items)
            blocks = [b for item in merge_inline_items(items) for b in layout_blocks(item, 1, 1)]
        self.assertEqual(len(blocks), 3)
        self.assertTrue(all(b["bbox"][3] - b["bbox"][1] < 20 for b in blocks))

    def test_control_code_in_math_font_is_a_visible_matrix_delimiter(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), "[", fontsize=12)
            item = page.get_text("rawdict")["blocks"][0]
        span = item["lines"][0]["spans"][0]
        span.update(font="CMEX10", math_font=True)
        span["chars"][0]["c"] = "\r"
        blocks = layout_blocks(merge_inline_items([item])[0], 1, 1)
        self.assertEqual(len(blocks), 1)
        self.assertEqual(blocks[0]["kind"], "formula")
        self.assertEqual(blocks[0]["bbox"], list(item["bbox"]))

    def test_same_height_rows_with_different_baselines_are_not_interleaved(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), "End of a reference entry.", fontsize=8)
            page.insert_text((40, 108), "Start of the following reference.", fontsize=8)
            lines = page.get_text("rawdict")["blocks"][0]["lines"]
        # Tall symbol boxes can put adjacent rows' top/bottom edges within 2pt.
        lines[0]["bbox"] = list(lines[1]["bbox"])
        blocks = layout_blocks({"lines": lines}, 1, 1)
        self.assertIn("entry.\nStart", blocks[0]["text"])

    def test_redaction_losing_unrelated_equation_glyphs_restores_them(self):
        document = extract_pdf(self.source)
        prose = next(b for b in document["blocks"] if "The state" in b["text"])
        apply = fitz.Page.apply_redactions
        rewritten = False
        def lose_equation(page, *args, **kwargs):
            nonlocal rewritten
            # Reproduce a backend form-redaction failure beyond the text box.
            page.add_redact_annot(fitz.Rect(100, 110, 385, 150), fill=(1, 1, 1))
            result = apply(page, *args, **kwargs)
            if not rewritten:
                page.insert_text((40, 15), "Unexpected source ghost.")
                rewritten = True
            return result
        destination = self.root / "unrelated-equation.pdf"
        text = "状態は" + " ".join(f["token"] for f in prose["formulas"]) + "である。"
        with patch.object(fitz.Page, "apply_redactions", lose_equation):
            build_translated_pdf(self.source, document, {prose["id"]: text}, destination)
        with fitz.open(destination) as translated:
            self.assertIn("x(k + 1)", translated[0].get_text())
            self.assertNotIn("Unexpected source ghost", translated[0].get_text())

    def test_wrapped_inline_math_split_between_pdf_items_stays_in_prose(self):
        with fitz.open() as pdf:
            page = pdf.new_page(width=420, height=420)
            page.insert_text((40, 70), ["Assumption 2: The partition contains a set of values",
                                       "for every pair of indices in the domain",
                                       "x = 1, y = 2, and"], fontname="tiit", fontsize=10)
            # Force the publisher's grouping: the prefix and suffix of the
            # third row belong to different rawdict items.
            items = page.get_text("rawdict", sort=True)["blocks"]
            baseline = items[0]["lines"][-1]["spans"][0]["origin"][1]
            for x, y, text, font in ((110, baseline, "z = 3. The sets are known.", "tiit"),
                                     (40, 130, "We observe two aspects in this assumption.", "helv"),
                                     (300, baseline, "The other column.", "helv")):
                with fitz.open() as fragment:
                    fragment_page = fragment.new_page(width=420, height=420)
                    fragment_page.insert_text((x, y), text, fontname=font, fontsize=10)
                    items.extend(fragment_page.get_text("rawdict")["blocks"])
            annotate_math_fonts(items)
            before = [b for item in items for b in layout_blocks(item, 1, 1)]
            self.assertTrue(any(b["kind"] == "formula" and "x = 1" in b["text"] for b in before))
            merged = merge_inline_items(items)
            blocks = [b for item in merged for b in layout_blocks(item, 1, 1)]
            assumption = next(b for b in blocks if "Assumption 2:" in b["text"])
            self.assertEqual(assumption["kind"], "text")
            self.assertIn("x = 1, y = 2, and z = 3. The sets are known.", assumption["text"])
            self.assertNotIn("We observe", assumption["text"])
            self.assertNotIn("other column", assumption["text"])
            self.assertFalse(any(b["kind"] == "formula" for b in blocks))
            self.assertTrue(any("x = 1" in f["text"] for f in assumption["formulas"]))

    def test_italic_lettered_heading_is_text_but_variables_stay_math(self):
        for text in ("A. Partitioning scheme", "B. Problem formulation"):
            chars = [dict(c=c, font="Times-Italic", flags=6, size=10, math_font=False) for c in text]
            self.assertEqual(_math_ranges(chars), [])
        text = "A. x = 2"
        chars = [dict(c=c, font="Times-Italic", flags=6, size=10, math_font=False) for c in text]
        self.assertTrue(any("x = 2" in text[a:b] for a, b in _math_ranges(chars)))

    def test_short_prose_row_with_tall_math_does_not_absorb_next_row(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), "over ", fontname="tiro", fontsize=10)
            page.insert_text((60, 100), "x = 1", fontname="tiit", fontsize=10)
            page.insert_text((40, 112), "Then, the variables follow a mixture.", fontname="tiro", fontsize=10)
            lines = [line for item in page.get_text("rawdict")["blocks"] for line in item.get("lines", [])]
        for line in lines:
            if line["spans"][0]["origin"][1] == 100:
                line["bbox"] = [line["bbox"][0], 92, line["bbox"][2], 110]
        blocks = layout_blocks({"lines": lines}, 1, 1)
        text = "\n".join(b["text"] for b in blocks)
        self.assertIn("over x = 1\nThen, the variables follow a mixture.", text)
        formulas = [f for b in blocks for f in b["formulas"]]
        self.assertEqual([f["text"] for f in formulas], ["x = 1"])
        self.assertTrue(all(y == 100 for f in formulas for x, y in f["glyph_origins"]))

    def test_math_row_with_connective_does_not_absorb_following_prose(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), 'diag(x), and y', fontname='tiro', fontsize=10)
            page.insert_text((130, 100), 'denote the concatenated coefficients.', fontname='tiro', fontsize=10)
            page.insert_text((40, 112), 'of the polynomial expansion for the state.', fontname='tiro', fontsize=10)
            lines = [line for item in page.get_text('rawdict')['blocks'] for line in item['lines']]
        lines[0]['bbox'] = [40, 90, 98, 110]
        blocks = layout_blocks({'lines': lines}, 1, 1)
        text = '\n'.join(b['text'] for b in blocks)
        self.assertIn('diag(x), and y', text)
        self.assertIn('of the polynomial expansion', text)

    def test_tall_inline_operator_keeps_same_baseline_connective_fragment(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), 'A typical choice can be ', fontname='tiro', fontsize=10)
            page.insert_text((140, 100), 'i=1 x or', fontname='tiro', fontsize=10)
            page.insert_text((40, 112), 'another choice follows.', fontname='tiro', fontsize=10)
            lines = [line for item in page.get_text('rawdict')['blocks'] for line in item['lines']]
        lines[0]['bbox'] = [40, 88, 144, 127]
        blocks = layout_blocks({'lines': lines}, 1, 1)
        self.assertFalse(any(b['kind'] == 'formula' for b in blocks))
        self.assertIn('i=1 x or\nanother', blocks[0]['text'])

    def test_multiple_integral_differentials_are_math_not_prose(self):
        for differential in ("dudv", "dxdy", "dudvdz", "du dv"):
            block = dict(text="integrand " + differential,
                         translation_text="[[PD_MATH_p1b1_0]]" + differential,
                         formulas=[dict(token="[[PD_MATH_p1b1_0]]")])
            self.assertTrue(formula_only_block(block))
            self.assertFalse(formula_only_block(dict(block,
                translation_text=block['translation_text'] + " is nonnegative")))

    def test_same_baseline_prose_keeps_optimal_value_and_subscript_together(self):
        # The second fragment has a tall symbol box. Its bottom edge differs
        # from the first fragment even though both sentences share a baseline.
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), "with optimal value ", fontname="tiro", fontsize=10)
            page.insert_text((117, 100), "J", fontname="tiit", fontsize=10)
            page.insert_text((122, 96), "*", fontname="tiit", fontsize=7)
            page.insert_text((122, 103), "CP", fontname="tiro", fontsize=7)
            page.insert_text((135, 100), "and feasible set", fontname="tiro", fontsize=10)
            lines = [line for item in page.get_text("rawdict")["blocks"] for line in item.get("lines", [])]
        first = [span for line in lines for span in line["spans"] if span["origin"][0] < 130 and span["size"] != 7 or span["origin"][1] == 96]
        second = [span for line in lines for span in line["spans"] if span not in first]
        for span in first:
            if "".join(c["c"] for c in span["chars"]).strip() == "J":
                span["font"] = "CMMI10"
            elif span["origin"][1] == 96:
                span["font"] = "CMMI7"
        # Simulate the publisher's two extracted fragments, including a
        # reversed extraction order caused by the upper script bounds.
        split = [{"bbox": [122, 90, 210, 114], "spans": second},
                 {"bbox": [40, 90, 130, 104], "spans": first}]
        block = layout_blocks({"lines": split}, 1, 1)[0]
        self.assertTrue(block["text"].startswith("with optimal value"))
        self.assertEqual(len(block["formulas"]), 1)
        self.assertIn("J", block["formulas"][0]["text"])
        self.assertIn("CP", block["formulas"][0]["text"].replace("*", ""))
        self.assertNotIn("CP", block["translation_text"])

    def test_optimization_problem_label_and_min_are_display_math(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), "CP", fontname="tiro", fontsize=10)
            page.insert_text((55, 102), "e", fontname="tiit", fontsize=7)
            page.insert_text((62, 100), ": min", fontname="tiro", fontsize=10)
            lines = [line for item in page.get_text("rawdict")["blocks"] for line in item.get("lines", [])]
        self.assertTrue(all(b["kind"] == "formula" for b in layout_blocks({"lines": lines}, 1, 1)))

        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), "UP : min", fontname="tiro", fontsize=10)
            item = page.get_text("rawdict")["blocks"][0]
        self.assertEqual(layout_blocks(item, 1, 1)[0]["kind"], "formula")

    def test_overlapping_paragraph_fragments_share_layout_box(self):
        a = {"id": "a", "kind": "text", "bbox": [40, 100, 280, 125], "text": "The sum",
             "translation_text": "The sum", "formulas": [], "regions": [[40, 100, 280, 125]]}
        b = dict(a, id="b", bbox=[40, 115, 280, 160], text="is bounded.", translation_text="is bounded.")
        right = dict(a, id="right", bbox=[320, 100, 560, 125])
        blocks = merge_overlapping_prose([a, right, b])
        self.assertEqual(len(blocks), 2)
        self.assertEqual(blocks[0]["text"], "The sum\nis bounded.")
        self.assertEqual(blocks[0]["bbox"], [40, 100, 280, 160])
        self.assertEqual(a["text"], "The sum")

    def test_italic_articles_next_to_formulas_remain_prose(self):
        text = "Definition 1. A hybrid system has X = R a domain of states."
        chars = [{"c": c, "font": "Italic", "flags": 6, "size": 10,
                  "math_font": False} for c in text]
        protected = [text[a:b] for a, b in _math_ranges(chars)]
        self.assertEqual(protected, ["X = R"])

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "math.pdf"
        make_math_pdf(self.source)

    def tearDown(self):
        self.tmp.cleanup()

    def test_display_equations_and_fraction_keep_original_pixels(self):
        document = extract_pdf(self.source)
        formulas = [b for b in document["blocks"] if b["kind"] == "formula"]
        self.assertTrue(any("x(k" in b["text"] for b in formulas))
        self.assertTrue(any("E(q)" in b["text"] for b in formulas))
        units = translation_units(document)
        self.assertFalse(set(b["id"] for b in formulas) & set(u["block"] for u in units))
        # Even a stale caller supplying a translation for math cannot erase it.
        translations = {b["id"]: "状態を制御します。" + " ".join(f["token"] for f in b["formulas"])
                        for b in document["blocks"]}
        destination = self.root / "translated.pdf"
        report = build_translated_pdf(self.source, document, translations, destination)
        self.assertGreater(report["inline_formulas"], 0)
        with fitz.open(self.source) as original, fitz.open(destination) as translated:
            self.assertEqual(translated.page_count, original.page_count)
            for rect in (fitz.Rect(100, 110, 380, 150), fitz.Rect(110, 205, 380, 240)):
                a = original[0].get_pixmap(clip=rect, matrix=fitz.Matrix(2, 2))
                b = translated[0].get_pixmap(clip=rect, matrix=fitz.Matrix(2, 2))
                self.assertEqual(a.samples, b.samples)
            self.assertIn("状態", translated[0].get_text())
            self.assertNotIn("PD_MATH", translated[0].get_text())
            self.assertTrue(translated[0].get_images())

    def test_inline_subscript_is_one_crop_and_prose_is_translatable(self):
        document = extract_pdf(self.source)
        block = next(b for b in document["blocks"] if "The state" in b["text"])
        self.assertEqual(block["kind"], "text")
        self.assertEqual(len(block["formulas"]), 1)
        self.assertEqual(block["formulas"][0]["text"].replace(" ", ""), "xk")
        self.assertIn("evolves under feedback control", block["translation_text"])
        prose = next(b for b in document["blocks"] if "normal italic" in b["text"])
        self.assertEqual(prose["kind"], "text")
        self.assertEqual(prose["formulas"], [])

    def test_mixed_pdf_block_is_split_around_display_math(self):
        with fitz.open(self.source) as pdf:
            lines = [line for b in pdf[0].get_text("rawdict")["blocks"] if b["type"] == 0
                     for line in b["lines"] if 150 < line["bbox"][1] < 240]
            blocks = layout_blocks({"lines": lines}, 1, 1)
        self.assertEqual(blocks[0]["kind"], "text")
        self.assertTrue(any(b["kind"] == "formula" for b in blocks[1:]))
        self.assertNotIn("E(q)", blocks[0]["translation_text"])

    def test_math_fonts_with_opaque_names_and_missing_italic_flags(self):
        with fitz.open(self.source) as pdf:
            items = [b for b in pdf[0].get_text("rawdict")["blocks"] if b["type"] == 0 and b["bbox"][1] < 250]
        for item in items:
            for line in item["lines"]:
                for span in line["spans"]:
                    if "Italic" in span["font"]:
                        span["font"], span["flags"] = "OpaqueSubsetA", 4
        annotate_math_fonts(items)
        blocks = []
        for item in items:
            blocks.extend(layout_blocks(item, 1, len(blocks) + 1))
        inline = next(b for b in blocks if "The state" in b["text"])
        self.assertEqual(len(inline["formulas"]), 1)
        self.assertTrue(any(b["kind"] == "formula" and "x(k" in b["text"] for b in blocks))

    def test_invalid_formula_output_does_not_overwrite_existing_pdf(self):
        document = extract_pdf(self.source)
        block = next(b for b in document["blocks"] if b["formulas"])
        destination = self.root / "existing.pdf"
        destination.write_bytes(self.source.read_bytes())
        original = destination.read_bytes()
        with self.assertRaisesRegex(ValueError, "数式"):
            build_translated_pdf(self.source, document, {block["id"]: "数式が欠落した訳文"}, destination)
        self.assertEqual(destination.read_bytes(), original)

    def test_overlapping_text_box_cannot_erase_display_math(self):
        document = extract_pdf(self.source)
        prose = next(b for b in document["blocks"] if "The energy" in b["text"])
        prose["bbox"][3] = 240
        destination = self.root / "overlap.pdf"
        build_translated_pdf(self.source, document, {prose["id"]: "エネルギーは以下で定義する。"}, destination)
        with fitz.open(self.source) as a, fitz.open(destination) as b:
            clip = fitz.Rect(110, 205, 380, 240)
            before = a[0].get_pixmap(clip=clip, matrix=fitz.Matrix(2, 2)).samples
            after = b[0].get_pixmap(clip=clip, matrix=fitz.Matrix(2, 2)).samples
            # A clipped PDF form can round antialiasing at its boundary.
            self.assertLessEqual(max(abs(x - y) for x, y in zip(before, after)), 3)
            self.assertIn("エネルギー", b[0].get_text())

    def test_tokens_must_survive_exactly_once(self):
        token = "[[PD_MATH_p1b1_0]]"
        expected = [{"id": "a", "text": "The value " + token}]
        for value in ("値", token + token, "[[PD_MATH_p1b1_1]]"):
            with self.assertRaisesRegex(ValueError, "数式"):
                validate_translations(json.dumps({"translations": [{"id": "a", "text": value}]}), expected)
        valid = "値は" + token + "である。"
        self.assertEqual(validate_translations(json.dumps({"translations": [{"id": "a", "text": valid}]}), expected)["a"], valid)

    def test_formula_union_box_enclosing_prose_uses_line_regions(self):
        document = extract_pdf(self.source)
        prose = next(b for b in document["blocks"] if "The energy" in b["text"])
        equations = [b for b in document["blocks"] if b["kind"] == "formula"]
        box = fitz.Rect(prose["bbox"])
        for equation in equations:
            box |= fitz.Rect(equation["bbox"])
        combined = dict(equations[0], bbox=list(box),
                        regions=[r for b in equations for r in b["regions"]])
        document["blocks"] = [b for b in document["blocks"] if b["kind"] != "formula"] + [combined]
        destination = self.root / "enclosed.pdf"
        build_translated_pdf(self.source, document, {prose["id"]: "エネルギーは以下で定義する。"}, destination)
        with fitz.open(self.source) as original, fitz.open(destination) as translated:
            self.assertIn("エネルギー", translated[0].get_text())
            for clip in (fitz.Rect(100, 110, 380, 150), fitz.Rect(110, 205, 380, 240)):
                self.assertEqual(original[0].get_pixmap(clip=clip).samples,
                                 translated[0].get_pixmap(clip=clip).samples)

    def test_partial_formula_union_cannot_restore_english_inside_translated_prose(self):
        document = extract_pdf(self.source)
        prose = next(b for b in document['blocks'] if 'The energy' in b['text'])
        equations = [b for b in document['blocks'] if b['kind'] == 'formula']
        combined = dict(equations[0], bbox=[100, 110, 385, 240],
                        regions=[region for b in equations for region in b['regions']])
        document['blocks'] = [b for b in document['blocks'] if b['kind'] != 'formula'] + [combined]
        destination = self.root / 'partial-formula-union.pdf'
        build_translated_pdf(self.source, document, {prose['id']: 'エネルギーは以下で定義する。'}, destination)
        with fitz.open(destination) as translated:
            text = translated[0].get_text()
            self.assertIn('エネルギー', text)
            self.assertNotIn('The energy', text)

    def test_legacy_formula_geometry_is_enriched_without_mutating_cache(self):
        document = extract_pdf(self.source)
        for block in document["blocks"]:
            block.pop("regions", None)
        before = json.dumps(document)
        prose = next(b for b in document["blocks"] if "The energy" in b["text"])
        build_translated_pdf(self.source, document, {prose["id"]: "エネルギー"}, self.root / "legacy.pdf")
        self.assertEqual(json.dumps(document), before)

    def test_chunk_boundaries_never_cut_formula_tokens(self):
        text = "English " * 5 + "[[PD_MATH_p1b1_0]]" + " ending" * 10
        units = translation_units({"blocks": [{"id": "p1b1", "page": 1, "text": text}]}, limit=50)
        self.assertEqual("".join(u["text"] for u in units), text)
        self.assertEqual(sum(len(MATH_TOKEN.findall(u["text"])) for u in units), 1)
        self.assertTrue(all(len(u["text"]) <= 50 for u in units))

    def test_inline_closing_bracket_in_prose_font_stays_with_formula(self):
        text = "The time (k = [1: Nt]) is known."
        start, end = text.index("k"), text.index("]")
        chars = [{"c": c, "font": "Times-Roman", "flags": 0, "size": 11,
                  "math_font": start <= i < end and c in "kNt="}
                 for i, c in enumerate(text)]
        ranges = _math_ranges(chars)
        self.assertEqual([text[a:b] for a, b in ranges], ["k = [1: Nt]"])

    def test_false_superscript_flags_do_not_hide_english_after_product(self):
        text = "where ς(ξ) = Q ςi(ξi) is the joint probability density"
        start, end = text.index("ς"), text.index(" is")
        chars = [{"c": c, "font": "Times-Roman", "flags": 5, "size": 10,
                  "math_font": start <= i < end} for i, c in enumerate(text)]
        protected = "".join(text[a:b] for a, b in _math_ranges(chars))
        self.assertIn("ς", protected)
        self.assertNotIn("joint", protected)
        self.assertNotIn(" is", protected)

    def test_cached_integrand_with_differential_is_preserved(self):
        block = {"id": "p3b11", "page": 3, "kind": "text", "text": "integrand",
                 "translation_text": "0\n[[PD_MATH_p3b11_0]]dt [[PD_MATH_p3b11_1]] (1a)",
                 "formulas": [{"token": "[[PD_MATH_p3b11_0]]"}, {"token": "[[PD_MATH_p3b11_1]]"}]}
        self.assertTrue(formula_only_block(block))
        self.assertEqual(translation_units({"blocks": [block]}), [])
        self.assertFalse(formula_only_block(dict(block, translation_text="The integrand is [[PD_MATH_p3b11_0]]")))

    def test_roman_operators_between_formula_crops_keep_the_whole_display(self):
        block = dict(id="p1b2", page=1, kind="text", text="(4.2) Prob {Opt(L) > Opt*} ≤ Σ r",
                     translation_text="(4.2) Prob [[PD_MATH_p1b2_0]]Opt[[PD_MATH_p1b2_1]]",
                     formulas=[dict(token="[[PD_MATH_p1b2_0]]"), dict(token="[[PD_MATH_p1b2_1]]")])
        self.assertEqual(translation_units({"blocks": [block]}), [])
        for prefix in ["Since ", "条件は", "If "]:
            self.assertFalse(formula_only_block(dict(block, translation_text=prefix + block["translation_text"])))
        # An old multi-page translation may now use this space for some of the next paragraph.
        moved = [dict(f, source_page=1) for f in block["formulas"]]
        self.assertFalse(formula_only_block(dict(block, formulas=moved)))

    def test_optimization_operators_and_overlined_arguments_keep_the_display_together(self):
        for op in ("Sat", "Obj", "Opx"):
            block = dict(text=f"P = {op}[R¯r(x)]", formulas=[dict(token=f"[[PD_MATH_{i}]]") for i in range(3)],
                         translation_text=f"[[PD_MATH_0]] {op}[ [[PD_MATH_1]]¯[[PD_MATH_2]]")
            self.assertTrue(formula_only_block(block))
            self.assertFalse(formula_only_block(dict(block, translation_text=block["translation_text"] + " if ")))

    def test_case_condition_with_its_own_tall_brace_stays_aligned_to_otherwise(self):
        block = dict(text="\x08 P{f(Opx[R]) > 0} if x > 0", font_size=10,
                     formulas=[dict(bbox=[80, 100, 95, 124]), dict(bbox=[97, 100, 130, 110]),
                               dict(bbox=[150, 100, 185, 110])],
                     translation_text="[[PD_MATH_0]](Opx[ [[PD_MATH_1]] if [[PD_MATH_2]]")
        self.assertTrue(formula_only_block(block))
        self.assertFalse(formula_only_block(dict(block, text=block["text"][2:])))
        self.assertFalse(formula_only_block(dict(block, translation_text=block["translation_text"] + " holds")))
        block["formulas"][0]["bbox"][3] = 110
        self.assertFalse(formula_only_block(block))

    def test_numbered_matrix_products_with_scrambled_operator_codes_stay_together(self):
        block = dict(text="k\nZ ðk þ 1Þ ¼ AkZ ð1Þ þ X AkBu ðiÞ (54)",
                     translation_text="k\n[[PD_MATH_p1b3_0]]k [[PD_MATH_p1b3_1]] AkZ [[PD_MATH_p1b3_2]] (54)",
                     formulas=[dict(token=f"[[PD_MATH_p1b3_{i}]]") for i in range(3)])
        self.assertTrue(formula_only_block(block))
        self.assertFalse(formula_only_block(dict(block, translation_text=block["translation_text"].replace(
            "(54)", "as in (54)"))))
        self.assertFalse(formula_only_block(dict(block, translation_text=block["translation_text"].replace(
            "(54)", ""))))

    def test_math_implication_at_a_page_break_is_not_a_sentence_fragment(self):
        block = dict(text="tin>f0 log x ≤ 0 implies ProbP {X = 1} ≤ ε,",
                     translation_text="tin[[PD_MATH_a]]f0 log [[PD_MATH_b]] implies ProbP [[PD_MATH_c]]",
                     formulas=[dict(token=f"[[PD_MATH_{c}]]") for c in "abc"])
        self.assertTrue(formula_only_block(block))
        self.assertFalse(formula_only_block(dict(block, translation_text="This bound " + block["translation_text"])))

    def test_prose_ligature_in_inferred_math_font_is_not_a_formula(self):
        text = "Mathematics Subject Classiﬁcation"
        chars = [{"c": c, "font": "Subset", "flags": 4, "size": 8,
                  "math_font": c == "ﬁ"} for c in text]
        self.assertEqual(_math_ranges(chars), [])

    def test_variables_in_italic_theorem_are_kept_as_whole_expressions(self):
        text = "For every convex function f ∈ C(K) and every x, y ∈ K"
        chars = [{"c": c, "font": "Italic", "flags": 6, "size": 10,
                  "math_font": c in "∈(),"} for c in text]
        self.assertEqual([text[a:b] for a, b in _math_ranges(chars)], ["f ∈ C(K)", "x, y ∈ K"])

    def test_author_year_citation_plus_is_not_math(self):
        text = "We use [VLK+19, PA18] and the interval [x+2]."
        chars = [{"c": c, "font": "Roman", "flags": 4, "size": 10,
                  "math_font": c == "+"} for c in text]
        protected = [text[a:b] for a, b in _math_ranges(chars)]
        self.assertFalse(any("19" in value or "VLK" in value for value in protected))
        self.assertTrue(any("x+2" in value for value in protected))

    def test_legacy_extraction_is_refreshed_and_markdown_has_no_tokens(self):
        library = Papers(self.root / "library")
        identity, _ = library.import_pdf(self.source)
        path = library.folder(identity) / "document.json"
        old = json.loads(path.read_text("utf-8"))
        old.pop("layout_version")
        old["blocks"] = []
        path.write_text(json.dumps(old), "utf-8")
        refreshed = library.document(identity)
        self.assertEqual(refreshed["layout_version"], LAYOUT_VERSION)
        self.assertTrue(refreshed["blocks"])
        provider = FakeProvider()
        service = PaperService(library, provider, threading.Event())
        report = service.translate(identity)
        self.assertEqual(report["pages"], 1)
        calls = provider.calls
        service.translate(identity)
        self.assertEqual(provider.calls, calls)
        markdown = (path.parent / "translation.md").read_text("utf-8")
        self.assertNotIn("PD_MATH", markdown)
        self.assertIn("E(q)", markdown)

    def test_rotated_page_uses_unrotated_inline_crop(self):
        make_math_pdf(self.root / "rotated.pdf", rotation=90)
        image_bytes = []
        for name in ("math.pdf", "rotated.pdf"):
            source = self.root / name
            document = extract_pdf(source)
            translations = {b["id"]: "状態" + " ".join(f["token"] for f in b["formulas"])
                            for b in document["blocks"] if b["kind"] == "text"}
            destination = self.root / ("out-" + name)
            build_translated_pdf(source, document, translations, destination)
            with fitz.open(destination) as pdf:
                self.assertEqual(pdf[0].rotation, 90 if name == "rotated.pdf" else 0)
                image_bytes.append([pdf.extract_image(img[0])["image"] for img in pdf[0].get_images()])
        self.assertEqual(image_bytes[0], image_bytes[1])


if __name__ == "__main__":
    unittest.main()
