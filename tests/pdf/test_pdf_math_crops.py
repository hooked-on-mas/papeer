import unittest
from types import SimpleNamespace
from unittest.mock import patch

import pymupdf as fitz

from papeer.pdf.pdf_math_crops import (attach_inline_scripts, formula_crop, page_glyph_bounds, _type3_bounds,
                                      _rebuild_type3_rows, _attach_unmapped_math_images)


class MathCropTests(unittest.TestCase):
    def test_detached_radical_is_cropped_and_cleared_only_beside_its_operand(self):
        operand = dict(text="x", bbox=[100, 91, 106, 99], baseline=99)
        prose = dict(id="a", page=1, kind="text", font_size=10, bbox=[20, 90, 180, 100],
                     text="The quantity is x.", formulas=[operand], regions=[[20, 90, 180, 100]])
        hook = dict(id="b", page=1, kind="formula", font_size=10, bbox=[92, 89, 100, 100], text="√")
        for sign in (hook, dict(hook, text="p ﬃﬃﬃ", bbox=[92, 89, 106, 100])):
            merged, = attach_inline_scripts([prose, sign])
            self.assertEqual(merged["formulas"][0]["bbox"], [92, 89, 106, 100])
            self.assertIn(sign["bbox"], merged["regions"])
            self.assertIn(sign["bbox"], merged["formulas"][0]["extra_ink"])
        for other in (dict(hook, text="p"), dict(hook, bbox=[92, 77, 100, 88]), dict(hook, page=2)):
            self.assertEqual(attach_inline_scripts([prose, other]), [prose, other])

    def test_inline_equality_receives_its_detached_numerator_and_denominator(self):
        formula = dict(token="[[PD_MATH_p1b1_0]]", text="𝐿=", bbox=[210, 94, 228, 100], baseline=100)
        block = dict(id="p1b1", page=1, kind="text", font_size=10, bbox=[30, 90, 228, 102],
                     text="The number of terms is 𝐿=", translation_text="The number of terms is " + formula["token"],
                     formulas=[formula], regions=[[30, 90, 228, 102]])
        upper = dict(id="p1b2", page=1, kind="formula", font_size=7, text="𝑛!",
                     bbox=[233, 90, 249, 96], regions=[[233, 90, 249, 96]])
        lower = dict(upper, id="p1b3", text="𝑚!", bbox=[235, 99, 247, 106], regions=[[235, 99, 247, 106]])
        merged, = attach_inline_scripts([block, upper, lower])
        self.assertEqual(merged["formulas"][0]["bbox"], [210, 90, 249, 106])
        self.assertEqual(merged["formulas"][0]["text"], "𝐿=(𝑛!)/(𝑚!)")
        self.assertEqual(attach_inline_scripts([merged]), [merged])
        for other in (dict(lower, bbox=[240, 99, 264, 106]), dict(lower, page=2),
                      dict(lower, font_size=10), dict(lower, bbox=[235, 111, 247, 118])):
            self.assertEqual(attach_inline_scripts([block, upper, other]), [block, upper, other])

    def test_zero_advance_derivative_dot_missing_in_raw_text_stays_with_its_variable(self):
        # STIX draws the dot first, sometimes centred over both letters of PO.
        # Only the trace includes the dot. A distant mark belongs to another run.
        page = SimpleNamespace(
            get_fonts=lambda: [(1, "cff", "Type1", "STIXMath-Italic")],
            parent=SimpleNamespace(extract_font=lambda _: ("font", "cff", "Type1", b"test")),
            get_texttrace=lambda: [{"font": "STIXMath-Italic", "dir": (1, 0), "size": 8,
                                   "chars": [(0x307, 0, (43.15, 296.1), (43, 290, 43, 298)),
                                             (ord("𝑃"), 1, (37.59, 297.84), (38, 290, 44, 298)),
                                             (0x307, 0, (63, 296.1), (63, 290, 63, 298)),
                                             (ord("𝑇"), 1, (74, 297.84), (74, 290, 80, 298)),
                                             (0x307, 0, (77, 296.1), (77, 290, 77, 298)),
                                             (ord("𝑚"), 1, (74, 308), (74, 300, 80, 309))]}],
            get_text=lambda *args, **kwargs: {"blocks": []})
        with patch("papeer.pdf.pdf_math_crops._cff_outline_bounds",
                   return_value=[(0, 520, 100, 620), (40, 0, 700, 650)]):
            bounds = page_glyph_bounds(page)
        self.assertAlmostEqual(bounds[(37.59, 297.84)].y0, 291.14, places=4)
        self.assertAlmostEqual(bounds[(74, 297.84)].y0, 292.64, places=4)
        self.assertAlmostEqual(bounds[(74, 308)].y0, 302.8, places=4)

    def test_second_matrix_index_moves_with_the_first_but_not_a_standalone_inequality(self):
        matrix = dict(text="P = [pij] 1 ≤ i ≤ n", bbox=[75, 90, 140, 101])
        prose = dict(id="row", page=1, kind="text", font_size=10, bbox=[40, 90, 145, 101], formulas=[matrix])
        lower = dict(id="index", page=1, kind="formula", text="1 ≤ j ≤ m", font_size=5, bbox=[118, 100, 139, 105])
        merged, = attach_inline_scripts([prose, lower])
        self.assertEqual(merged["formulas"][0]["bbox"], [75, 90, 140, 105])
        self.assertEqual(merged["formulas"][0]["extra_ink"], [matrix["bbox"], lower["bbox"]])
        for other in (dict(lower, font_size=10), dict(lower, bbox=[118, 108, 139, 113])):
            self.assertEqual(attach_inline_scripts([prose, other]), [prose, other])
        plain = dict(prose, formulas=[dict(matrix, text="1 ≤ i ≤ n")])
        self.assertEqual(attach_inline_scripts([plain, lower]), [plain, lower])

    def test_primed_superscript_joins_the_same_inline_comparison_as_the_unprimed_one(self):
        comparison = dict(text="𝛿𝑁𝑗 ≤ 𝛿𝑁𝑗", bbox=[198, 574, 232, 584])
        prose = dict(id="prose", page=1, kind="text", font_size=8, bbox=[38, 574, 288, 605],
                     formulas=[comparison])
        left = dict(id="left", page=1, kind="formula", font_size=5.5, bbox=[202, 569, 209, 575], text="𝑐𝑁")
        right = dict(left, id="right", bbox=[226, 569, 235, 575], text="′𝑐𝑁")
        merged, = attach_inline_scripts([left, right, prose])
        self.assertEqual(merged["formulas"][0]["bbox"], [198, 569, 235, 584])
        self.assertEqual(merged["formulas"][0]["extra_ink"],
                         [comparison["bbox"], left["bbox"], right["bbox"]])
        standalone = dict(right, text="′")
        self.assertEqual(attach_inline_scripts([standalone, prose]), [standalone, prose])

    def test_brace_tops_require_both_matching_sides_inside_the_same_formula(self):
        tops = dict(id="hooks", page=1, kind="formula", text="⎧\n⎫", font_size=10,
                    bbox=[302, 659, 383, 669], regions=[[302, 659, 305, 669], [380, 659, 383, 669]])
        pair = dict(text="⎨⎩ x + y > 0 ⎭⎬", bbox=[300, 663, 409, 695], glyph_origins=[[300, 680]])
        row = dict(id="row", page=1, kind="text", font_size=10, bbox=[104, 663, 409, 695],
                   formulas=[pair])
        merged, = attach_inline_scripts([tops, row])
        self.assertEqual(merged["bbox"], [104, 659, 409, 695])
        image = merged["formulas"][0]
        self.assertEqual(image["extra_ink"], tops["regions"])
        crop = formula_crop(image, {(300, 680): fitz.Rect(pair["bbox"])})
        self.assertAlmostEqual(crop.y0, 658.7)
        for other in (dict(pair, text="⎨⎩ x + y > 0"), dict(pair, bbox=[300, 663, 378, 695]),
                      dict(pair, bbox=[300, 670, 409, 695])):
            blocks = [tops, dict(row, formulas=[other])]
            self.assertEqual(attach_inline_scripts(blocks), blocks)

    def test_script_between_rows_moves_with_the_touching_inline_formula(self):
        def row(name, top, bottom):
            bbox = [204, top, 285, bottom]
            return dict(id=name, page=1, kind="text", font_size=8, bbox=bbox,
                        formulas=[dict(token=name, bbox=bbox, glyph_origins=[[210, bottom]])])

        previous, current = row("previous", 412, 421.5), row("current", 426.5, 437)
        script = dict(id="script", page=1, kind="formula", text="𝑐𝑁", font_size=5.5,
                      bbox=[280, 421.6, 287, 427.1])
        display = dict(script, id="display", font_size=8)
        other_page = dict(script, id="other", page=2)
        result = attach_inline_scripts([previous, script, current, display, other_page])
        self.assertEqual([b["id"] for b in result], ["previous", "current", "display", "other"])
        self.assertEqual(result[0], previous)
        self.assertEqual([round(x, 1) for x in result[1]["bbox"]], [204, 421.6, 287, 437])
        formula = result[1]["formulas"][0]
        self.assertEqual(formula["token"], "current")
        crop = formula_crop(formula, {(210, 437): fitz.Rect(204, 427, 285, 437)})
        self.assertAlmostEqual(crop.y0, 421.3, places=4)
        self.assertNotIn("extra_ink", current["formulas"][0])

    def test_prose_units_and_punctuation_in_formula_do_not_force_whole_line_crop(self):
        page = SimpleNamespace(
            get_fonts=lambda: [(1, "pfa", "Type1", "ABCDEF+Serif"), (2, "ttf", "Type0", "UVWXYZ+Serif")],
            parent=SimpleNamespace(extract_font=lambda _: ("font", "pfa", "Type1", b"test")),
            get_texttrace=lambda: [dict(font="Serif", dir=(1, 0), size=8,
                                        chars=[(58, 200, (40, 100), (40, 92, 42, 100)),
                                               (40, 202, (42, 100), (42, 93, 44, 101)),
                                               (109, 203, (44, 100), (44, 93, 50, 101)),
                                              (44, 201, (50, 100), (50, 93, 52, 101))])])
        with patch("papeer.pdf.pdf_math_crops._outline_bounds", return_value=[None]):
            bounds = page_glyph_bounds(page)
        crop = formula_crop(dict(bbox=[30, 88, 60, 103], glyph_origins=[[x, 100] for x in (40, 42, 44, 50)],
                                 extra_ink=[[30, 93, 60, 102]]), bounds)
        self.assertAlmostEqual(crop.y0, 91.7)
        self.assertAlmostEqual(crop.y1, 102.3)

    def test_stretched_truetype_fraction_bar_uses_separate_horizontal_and_vertical_scales(self):
        page = SimpleNamespace(
            get_fonts=lambda: [(1, 'ttf', 'Type0', 'ABCDEF+HyhwpEQ')],
            parent=SimpleNamespace(extract_font=lambda _: ('font', 'ttf', 'Type0', b'test')),
            get_texttrace=lambda: [dict(font='HyhwpEQ', dir=(1, 0), size=200,
                                       chars=[(0xE06D, 0, (40, 100), (40, -60, 140, 140))])],
            get_text=lambda *a, **kw: dict(blocks=[dict(lines=[dict(spans=[dict(
                font='HyhwpEQ', size=(200 * 10) ** .5,
                chars=[dict(c='\ue06d', origin=(40, 100))])])])]))
        with patch('papeer.pdf.pdf_math_crops._truetype_outline_bounds',
                   return_value=[(0, 600, 500, 640)]):
            box = page_glyph_bounds(page)[(40, 100)]
        self.assertAlmostEqual(box.width, 100)
        self.assertAlmostEqual(box.y0, 93.6)
        self.assertAlmostEqual(box.y1, 94)

    def test_unmapped_inline_math_image_is_kept_but_unrelated_icon_is_not(self):
        script = dict(font='T7', flags=0, size=6, math_font=True,
                      chars=[dict(c='f', origin=(62, 102), bbox=(62, 96, 66, 103))])
        prose = dict(font='Times-Roman', flags=0, size=10, math_font=False,
                     chars=[dict(c='a', origin=(70, 100), bbox=(70, 92, 75, 102)),
                            dict(c='n', origin=(75, 100), bbox=(75, 92, 80, 102))])
        items = [dict(type=0, bbox=(62, 92, 80, 103), lines=[dict(bbox=(62, 92, 80, 103), spans=[script, prose])])]
        page = SimpleNamespace(rect=fitz.Rect(0, 0, 400, 400), get_image_info=lambda: [
            dict(bbox=(53, 93, 60, 100)), dict(bbox=(300, 150, 310, 160))])
        _attach_unmapped_math_images(page, items, {})
        virtual = [c for line in items[0]['lines'] for span in line['spans'] for c in span['chars'] if c.get('ink_bbox')]
        self.assertEqual(len(virtual), 1)
        self.assertEqual(virtual[0]['ink_bbox'], [53, 93, 60, 100])
        crop = formula_crop(dict(bbox=[53, 93, 60, 100], glyph_origins=[], extra_ink=[[53, 93, 60, 100]]), {})
        self.assertAlmostEqual(crop.y0, 92.7)
        self.assertAlmostEqual(crop.y1, 100.3)

    def test_type3_d1_boxes_follow_compact_encoding_and_font_matrix(self):
        keys = {(1, 'FontMatrix'): ('array', '[.01 0 0 .01 0 0]'),
                (1, 'Encoding/Differences'): ('array', '[0/A/B 8/C]'),
                (1, 'CharProcs'): ('xref', '2 0 R'),
                (2, 'A'): ('xref', '3 0 R'), (2, 'B'): ('xref', '4 0 R'), (2, 'C'): ('xref', '5 0 R')}
        doc = SimpleNamespace(xref_get_key=lambda ref, key: keys[(ref, key)],
                              xref_stream=lambda ref: b'15 0 2 -3 12 20 d1\nq\nQ')
        bounds = _type3_bounds(doc, 1)
        self.assertEqual(set(bounds), {0, 1, 8})
        self.assertAlmostEqual(bounds[0].x0, .02)
        self.assertAlmostEqual(bounds[0].y1, .20)

    def test_type3_row_rebuild_separates_mixed_baselines(self):
        with fitz.open() as pdf:
            page = pdf.new_page()
            page.insert_text((40, 100), 'The first row is ready.', fontsize=10)
            page.insert_text((40, 112), 'The second row stays intact.', fontsize=10)
            lines = [line for b in page.get_text('rawdict')['blocks'] for line in b['lines']]
        item = dict(lines=[dict(lines[0], spans=[s for line in lines for s in line['spans']])])
        _rebuild_type3_rows(item)
        text = [''.join(c['c'] for s in line['spans'] for c in s['chars']) for line in item['lines']]
        self.assertEqual(text, ['The first row is ready.', 'The second row stays intact.'])

    def test_cff_subset_fonts_use_glyph_outlines(self):
        page = SimpleNamespace(
            get_fonts=lambda: [(1, "cff", "Type1", "ABCDEF+CMSY10")],
            parent=SimpleNamespace(extract_font=lambda _: ("font", "cff", "Type1", b"test")),
            get_texttrace=lambda: [{"font": "CMSY10", "dir": (1, 0), "size": 10,
                                   "chars": [(123, 0, (40, 100), (40, 92, 45, 111))]}])
        with patch("papeer.pdf.pdf_math_crops._cff_outline_bounds", return_value=[(72, -250, 427, 750)]):
            bounds = page_glyph_bounds(page)
        self.assertEqual(bounds[(40, 100)], fitz.Rect(40.72, 92.5, 44.27, 102.5))

    def test_shifted_combining_negation_uses_outline_and_keeps_both_overlays(self):
        page = SimpleNamespace(
            get_fonts=lambda: [(1, "pfa", "Type1", "CMSY10")],
            parent=SimpleNamespace(extract_font=lambda _: ("font", "pfa", "Type1", b"test")),
            get_texttrace=lambda: [{"font": "CMSY10", "dir": (1, 0), "size": 10,
                                   "chars": [(824, 0, (45, 100), (45, 92, 45, 111)),
                                             (61, 1, (45, 100), (45, 92, 52, 111))]}],
            get_text=lambda *args, **kwargs: {"blocks": [{"lines": [{"spans": [{"chars": [
                {"c": "\u0338", "origin": (40, 100)}, {"c": "=", "origin": (45, 100)}]}]}]}]})
        with patch("papeer.pdf.pdf_math_crops._outline_bounds",
                   return_value=[(-500, -200, 100, 750), (0, 100, 700, 500)]):
            bounds = page_glyph_bounds(page)
        self.assertEqual(bounds[(40, 100)], fitz.Rect(40, 92.5, 46, 102))
        self.assertEqual(bounds[(45, 100)], fitz.Rect(40, 92.5, 52, 102))
        crop = formula_crop({"bbox": [40, 92, 52, 111], "glyph_origins": [[40, 100], [45, 100]]}, bounds)
        self.assertAlmostEqual(crop.y1, 102.3)

    def test_edge_padding_does_not_copy_a_prime_from_the_neighboring_row(self):
        formula = dict(bbox=[40, 91, 100, 111], glyph_origins=[[40, 100]])
        ink = {(40, 100): fitz.Rect(40, 92, 100, 103),
               (50, 91): fitz.Rect(50, 88, 51, 91.95), (103, 110): fitz.Rect(103, 103.1, 104, 106)}
        crop = formula_crop(formula, ink)
        self.assertAlmostEqual(crop.y0, 92)
        self.assertAlmostEqual(crop.y1, 103.3)
        ink[(70, 110)] = fitz.Rect(70, 102.96, 71, 106)
        self.assertAlmostEqual(formula_crop(formula, ink).y1, 103)

    def test_outline_crop_excludes_neighbor_line_but_keeps_descender(self):
        page = SimpleNamespace(
            get_fonts=lambda: [(1, "pfa", "Type1", "ABCDEF+CMSY10")],
            parent=SimpleNamespace(extract_font=lambda _: ("font", "pfa", "Type1", b"test")),
            get_texttrace=lambda: [{"font": "CMSY10", "dir": (1, 0), "size": 10,
                                   "chars": [(123, 0, (40, 100), (40, 92, 45, 111))]}])
        with patch("papeer.pdf.pdf_math_crops._outline_bounds", return_value=[(72, -250, 427, 750)]):
            bounds = page_glyph_bounds(page)
        formula = {"bbox": [40, 92, 45, 111], "glyph_origins": [[40, 100]]}
        crop = formula_crop(formula, bounds)
        self.assertAlmostEqual(crop.y0, 92.2)
        self.assertAlmostEqual(crop.y1, 102.8)
        self.assertLess(crop.y1, 104)  # next prose row begins at 104
        self.assertEqual(formula_crop(formula, {}), fitz.Rect(formula["bbox"]))

