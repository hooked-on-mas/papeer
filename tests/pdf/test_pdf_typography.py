from pathlib import Path
import tempfile
import unittest

import pymupdf as fitz

from papeer.pdf.pdf_engine import build_translated_pdf, extract_pdf, translation_units
from papeer.pdf.pdf_typography import (
    FONT_DIRECTORY, TextStyle, equation_column, first_line_indented, heading_space, is_numbered_math_list,
    balanced_heading, caption_lines, merge_wrapped_headings, preserve_imprint, reading_space, running_headers, text_style, text_html,
)


class TypographyTests(unittest.TestCase):
    def test_title_footnote_does_not_turn_the_masthead_into_body_text(self):
        header = dict(id="j", page=1, kind="text", text="Journal homepage: example.org",
                      bbox=[40, 30, 255, 39], font_size=8)
        title = dict(header, id="t", text="A study of ﬂows ⋆", bbox=[40, 94, 285, 115], font_size=15)
        preserve_imprint(dict(blocks=[header, title], pages=[dict(height=700)], title="A study of flows"))
        self.assertTrue(header.get("preserve_source"))
        self.assertFalse(title.get("preserve_source"))

    def test_connective_between_displays_uses_the_printed_column_center(self):
        lead = dict(id="a", kind="text", bbox=[180, 145, 220, 155], text="implies that", font_size=10)
        prose = dict(lead, id="b", bbox=[50, 80, 350, 110], text="Some longer prose. " * 4)
        equation = dict(lead, id="f", kind="formula", text="x = 2", bbox=[100, 125, 310, 143])
        space = reading_space(lead, TextStyle("body", 10, 1.4), [prose, lead, equation],
                              fitz.Rect(0, 0, 510, 700), [fitz.Rect(230, 146, 260, 153)])
        self.assertEqual((space.x0, space.x1), (173, 227))
        self.assertGreater(space.y0, equation["bbox"][3])

    def test_centered_expression_can_use_the_column_but_not_a_neighboring_symbol(self):
        expr = dict(id="eq", kind="text", bbox=[95, 140, 305, 151], font_size=10,
                    text="a = b for any real x", formulas=[dict(text="a = b")])
        prose = dict(id="p", kind="text", bbox=[50, 60, 350, 131], text="A long sentence. " * 6)
        tag = dict(id="num", kind="formula", bbox=[324, 139, 350, 150])
        rect = fitz.Rect(expr["bbox"])
        wider = equation_column(expr, [expr, prose, tag], rect, [fitz.Rect(60, 139, 80, 155)])
        self.assertEqual(wider, fitz.Rect(83, 140, 321, 151))
        prose["bbox"][2] = 500
        self.assertEqual(equation_column(expr, [expr, prose], rect, []), rect)

    def test_wrapped_roman_conditions_can_use_compact_leading(self):
        listing = dict(text="(ii) The function is\nfinite.\n(iii) The range is bounded.", formulas=[dict(text="f")])
        self.assertTrue(is_numbered_math_list(listing))
        self.assertFalse(is_numbered_math_list(dict(listing, text=listing["text"].replace("(iii)", "(v)"))))

    def test_centered_appendix_breaks_at_label_inside_column(self):
        title = dict(id="h", text="APPENDIX D\nNUMERICAL RESULTS", bbox=[110, 80, 190, 102], font_size=8)
        body = dict(id="p", text="Paragraph " * 10, bbox=[40, 110, 260, 185], font_size=10)
        style = text_style(title, 10, 700)
        bounds = fitz.Rect(0, 0, 600, 700)
        space = heading_space(title, style, [title, body], bounds)
        self.assertAlmostEqual(space.x0 + space.x1, 300, places=4)
        self.assertEqual(balanced_heading("付録D　シミュレーション", 8.5), "付録D\nシミュレーション")
        obstacle = dict(body, id="eq", kind="formula", bbox=[80, 85, 105, 95])
        limited = heading_space(title, style, [title, body, obstacle], bounds)
        self.assertGreaterEqual(limited.x0, 108)
        self.assertLess(limited.width, space.width)

    def test_indented_numeric_bound_can_use_column_until_next_obstacle(self):
        expr = dict(id="a", page=2, kind="text", font_size=10, bbox=[140, 120, 235, 130],
                    text="absolute deviation ≤ 2", translation_text="absolute deviation [[PD_MATH_a_0]] 2",
                    formulas=[dict(text="≤")])
        para = dict(id="b", page=2, kind="text", font_size=10, bbox=[30, 40, 270, 95], text="long " * 20)
        space = reading_space(expr, TextStyle("body", 10, 1.4), [para, expr],
                              fitz.Rect(0, 0, 600, 800), [fitz.Rect(260, 120, 275, 130)])
        self.assertEqual(space.x1, 257)

    def test_japanese_heading_break_preserves_terms_and_existing_breaks(self):
        wrapped = dict(page=2, font_size=10, bbox=[35, 220, 278, 243],
                       text="2.3 Comparison of estimates with\nPrior Results")
        self.assertEqual(text_style(wrapped, 10, 790).role, "subsection")
        heading = "観測誤差を考慮した制御方法（MPC）"
        lines = balanced_heading(heading, 14).splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual("".join(lines), heading)
        self.assertIn("（MPC）", lines[1])
        for text in ("概要", "第1章\n補足", "係数の[[PD_MATH_p1b1_0]]について"):
            self.assertEqual(balanced_heading(text, 10), text)

    def test_publisher_marks_in_margins_are_not_translated_as_body(self):
        info = dict(page=1, kind="text", font_size=7, bbox=[40, 36, 550, 51],
                    text="Vol. 4, No. 1 © 2021 Example Press")
        margin = dict(info, bbox=[0, 100, 10, 700], text="Downloaded copy. Redistribution subject to terms.")
        body = dict(info, bbox=[40, 120, 550, 200], text="This paragraph discusses copyright.")
        preserve_imprint(dict(pages=[dict(height=800)], blocks=[info, margin, body]))
        self.assertTrue(info['preserve_source'] and margin['preserve_source'])
        self.assertNotIn('preserve_source', body)

    def test_publisher_and_linked_authors_are_left_in_place(self):
        def line(index, y, size, text):
            return dict(id=f"p1b{index}", page=1, kind="text", bbox=[32,y,510,y+size], font_size=size, text=text)
        blocks = [line(1, 30, 10, "Journal homepage: www.example.org"),
                  line(2, 75, 15, "Estimating the\nsystem state"),
                  line(3, 100, 11, "A. Author, B. Author"),
                  line(4, 117, 8, "Department of Engineering, City University"),
                  line(5, 170, 10, "Abstract"),
                  line(6, 690, 8, "E-mail address: name@example.org")]
        doc = dict(title="Estimating the system state", pages=[dict(height=750)], blocks=blocks)
        preserve_imprint(doc)
        self.assertEqual([u["block"] for u in translation_units(doc)], ["p1b2","p1b5"])
        doc["blocks"] = [line(2, 75, 15, doc["title"]), line(3, 100, 11, "Abstract"),
                         line(4, 117, 8, "The University of X collected these measurements.")]
        preserve_imprint(doc)
        self.assertEqual(len(translation_units(doc)), 3)

    def test_only_consecutive_panel_labels_start_new_caption_lines(self):
        self.assertEqual(caption_lines("図2 結果。（a）前。(b) 後。"), "図2 結果。\n（a）前。\n(b) 後。")
        text = "図3 図2(b)と図4(a)の比較。"
        self.assertEqual(caption_lines(text), text)

    def test_subsection_above_body_in_same_block_keeps_its_own_weight(self):
        block = dict(page=9, kind="text", font_size=8, bbox=[30, 125, 280, 225],
                     text="6.3.3. Allocation algorithm\nThe algorithm starts with equal shares.")
        style = text_style(block, 9, 800)
        self.assertEqual(style.role, "runin")
        html = text_html("6.3.3. リスク配分の手順\n初期値は均等配分とする。", style, {})
        self.assertIn('font-weight:bold">6.3.3. リスク配分の手順</span>', html)
        self.assertNotIn("初期値は均等配分とする。</span>", html)

    def test_uppercase_journal_volume_is_not_the_article_title(self):
        header = dict(page=1, kind="text", font_size=7, bbox=[38, 36, 552, 45],
                      text="JOURNAL OF CONTROL, VOL. 56, NO. 7, JULY 2011")
        self.assertEqual(text_style(header, 10, 800).role, "footer")

    def test_short_paragraph_uses_adjacent_body_space_before_shrinking(self):
        with tempfile.TemporaryDirectory() as temporary:
            source, output = Path(temporary) / 'source.pdf', Path(temporary) / 'output.pdf'
            with fitz.open() as pdf:
                page = pdf.new_page(width=400, height=400)
                page.insert_text((40, 90), 'A short lead-in paragraph.', fontsize=10)
                page.insert_textbox(fitz.Rect(40, 93, 280, 190),
                                    'This paragraph explains the control method and its assumptions. ' * 4, fontsize=10)
                raw = [line for item in page.get_text('dict')['blocks'] for line in item.get('lines', [])]
                pdf.save(source)
            blocks = []
            for identity, selected in [('a', [r for r in raw if r['bbox'][1] < 93]),
                                       ('b', [r for r in raw if r['bbox'][1] >= 93])]:
                box = fitz.Rect(selected[0]['bbox'])
                for line in selected[1:]: box |= fitz.Rect(line['bbox'])
                box.x1 = 280
                text = '\n'.join(''.join(s['text'] for s in line['spans']) for line in selected)
                blocks.append(dict(id=identity, page=1, kind='text', font_size=10, bbox=list(box), text=text,
                                   translation_text=text, formulas=[], regions=[list(r['bbox']) for r in selected]))
            document = dict(title='Paragraph spacing', page_count=1, pages=[dict(number=1, height=400)], blocks=blocks)
            report = build_translated_pdf(source, document, {'a': '定義に関する詳しい説明です。' * 4,
                                                            'b': '制御方法の前提を説明する。'}, output)
            self.assertFalse(report['readability_warnings'])
            with fitz.open(output) as pdf:
                self.assertIn('制御方法の前提', pdf[0].get_text())

    def test_equation_gap_can_fit_two_text_rows_without_moving_equations(self):
        body = dict(id='body', page=1, kind='text', font_size=10, bbox=[40, 491, 280, 505], text='where the value is known')
        before = dict(body, id='before', kind='formula', bbox=[100, 470, 250, 479], text='x = 1')
        after = dict(body, id='after', kind='formula', bbox=[100, 510, 250, 525], text='y = 2')
        space = reading_space(body, TextStyle('body', 10, 1.25), [before, body, after], fitz.Rect(0, 0, 600, 800), [])
        self.assertGreaterEqual(space.height, 23)
        self.assertGreater(space.y0, before['bbox'][3])
        self.assertLess(space.y1, after['bbox'][1])

    def test_small_wrapped_all_caps_title_keeps_superscript_note_and_one_translation_unit(self):
        blocks = [dict(id='title1', page=1, kind='text', font_size=10,
                       text='THE EXACT FEASIBILITY OF RANDOMIZED SOLUTIONS OF',
                       translation_text='THE EXACT FEASIBILITY OF RANDOMIZED SOLUTIONS OF',
                       bbox=[85, 111, 428, 121], formulas=[]),
                  dict(id='title2', page=1, kind='text', font_size=9.85,
                       text='UNCERTAIN CONVEX PROGRAMS∗',
                       translation_text='UNCERTAIN CONVEX PROGRAMS[[PD_MATH_title2_0]]',
                       bbox=[158, 121.5, 359, 133],
                       formulas=[dict(token='[[PD_MATH_title2_0]]', text='∗')])]
        merged = merge_wrapped_headings(blocks, {1: 792})
        self.assertEqual(len(merged), 1)
        self.assertEqual(len(merged[0]['formulas']), 1)
        self.assertIn('OF UNCERTAIN', merged[0]['translation_text'])
        self.assertEqual(text_style(merged[0], 10, 792).role, 'title')

    def test_short_bold_title_is_distinct_from_the_small_caps_author_line(self):
        title = dict(page=1, font_size=9.83, bold_heading=True, bbox=[166, 111, 351, 121],
                     text="RANDOM CONVEX PROGRAMS∗", formulas=[dict(text="∗")])
        self.assertEqual(text_style(title, 8.8, 792).role, "title")
        author = dict(title, text="ALICE ANN ADAMS†", font_size=7.9, bold_heading=False)
        self.assertEqual(text_style(author, 8.8, 792).role, "body")
        self.assertNotEqual(text_style(dict(title, page=2), 8.8, 792).role, "title")

    def test_bibliography_type_does_not_hide_smaller_footnotes(self):
        from papeer.layout.reading_flow import footnote_ids, source_body_size
        body = dict(id='body', page=1, kind='text', font_size=10, bbox=[40, 80, 280, 500],
                    text='The proposed controller maintains stability under uncertainty. ' * 8)
        note = dict(body, id='note', font_size=8, bbox=[40, 650, 280, 700])
        refs = [dict(body, id=f'ref{i}', kind='reference', font_size=8) for i in range(10)]
        self.assertEqual(source_body_size([body, note, *refs]), 9)
        self.assertEqual(footnote_ids([body, note, *refs], 792), {'note'})

    def test_lettered_subsections_use_heading_typography(self):
        for text in ("A. Partitioning scheme", "B. Problem formulation",
                     "A.1 Matrices in Equation (15)", "B.2.1. Proof of Equation (33)"):
            block = dict(text=text, bbox=[40, 90, 180, 101], font_size=10, formulas=[])
            self.assertEqual(text_style(block, 10, 792).role, "subsection")
        for label in ("I.", "V.", "X.", "III."):
            block = dict(text=label + " Uncertainty partitioning", bbox=[40, 90, 280, 101],
                         font_size=10, formulas=[])
            self.assertEqual(text_style(block, 10, 792).role, "section")

    def test_wrapped_paper_title_is_sent_as_one_phrase(self):
        lines = ['Uncertainty Partitioning with Probabilistic',
                 'Feasibility and Performance Guarantees for',
                 'Chance-Constrained Optimization']
        blocks = [dict(id=f't{i}', page=1, kind='text', font_size=18,
                       text=line, bbox=[60 if i < 2 else 110, 80 + i*24,
                                        540 if i < 2 else 490, 105 + i*24])
                  for i, line in enumerate(lines)]
        author = dict(id='author', page=1, kind='text', font_size=11,
                      text='Alice Smith and Bob Jones', bbox=[200, 164, 400, 180])
        merged = merge_wrapped_headings(blocks + [author], {1: 792})
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[0]['translation_text'], ' '.join(lines))
        self.assertEqual(merged[0]['heading_parts'], ['t0', 't1', 't2'])
        document = dict(blocks=merged)
        self.assertEqual(translation_units(document)[0]['text'], ' '.join(lines))
        self.assertEqual(merged[1], author)
        # PDF extractors can also put all three lines in a single block.
        single = dict(blocks[0], text='\n'.join(lines), bbox=[60, 80, 540, 153])
        normalized = merge_wrapped_headings([single], {1: 792})[0]
        self.assertEqual(normalized['translation_text'], ' '.join(lines))
        self.assertEqual(normalized['text'], '\n'.join(lines))
        self.assertNotIn('translation_text', single)
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / 'title.pdf'
            with fitz.open() as pdf:
                page = pdf.new_page(width=600, height=792)
                for i, line in enumerate(lines):
                    width = fitz.get_text_length(line, fontsize=18)
                    page.insert_text(((600-width)/2, 100+i*27), line, fontsize=18)
                page.insert_text((200, 190), author['text'], fontsize=11)
                pdf.save(source)
            extracted = extract_pdf(source)
            units = translation_units(extracted)
            self.assertEqual(len(units), 2)
            self.assertEqual(units[0]['text'], ' '.join(lines))
            self.assertEqual(units[1]['text'], author['text'])

    def test_centered_heading_continuation_is_one_translation_unit(self):
        first = dict(id='h', page=1, kind='text', bbox=[40, 100, 300, 110],
                     text='V. DISCUSSION ON THE RESULTS AND PRACTICAL', font_size=10)
        tail = dict(id='t', page=1, kind='text', bbox=[120, 114, 220, 124],
                    text='IMPLEMENTATION', font_size=10)
        merged = merge_wrapped_headings([first, tail])
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]['translation_text'], first['text'] + ' ' + tail['text'])
        self.assertEqual(merged[0]['bbox'], [40, 100, 300, 124])
        self.assertEqual(text_style(merged[0], 10, 700).role, 'section')
        self.assertNotIn('heading_parts', first)
        for changes in (dict(text='The results are discussed below.'), dict(page=2),
                        dict(font_size=8), dict(bbox=[330, 114, 430, 124]),
                        dict(bbox=[120, 130, 220, 140]), dict(text='VI. CONCLUSIONS'),
                        dict(kind='figure')):
            with self.subTest(changes=changes):
                self.assertEqual(len(merge_wrapped_headings([first, dict(tail, **changes)])), 2)

    def test_split_heading_extraction_and_legacy_render(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / 'source.pdf'
            lines = ['V. DISCUSSION ON THE RESULTS AND PRACTICAL', 'IMPLEMENTATION']
            with fitz.open() as pdf:
                page = pdf.new_page(width=400, height=500)
                blocks = []
                for index, text in enumerate(lines):
                    width = fitz.get_text_length(text, fontname='helv', fontsize=10)
                    x, y = (400 - width) / 2, 100 + index * 17
                    page.insert_text((x, y), text, fontsize=10)
                    blocks.append(dict(id=f'h{index}', page=1, kind='text', font_size=10,
                                       text=text, bbox=[x, y-10.75, x+width, y+2.99]))
                pdf.save(source)
            extracted = extract_pdf(source)
            self.assertEqual(len(extracted['blocks']), 1)
            self.assertIn('IMPLEMENTATION', extracted['blocks'][0]['translation_text'])
            document = dict(title='Wrapped heading', page_count=1, pages=[dict(number=1, height=500)], blocks=blocks)
            destination = root / 'out.pdf'
            build_translated_pdf(source, document, {'h0': 'V. 結果と実際の', 'h1': '実装に関する考察'}, destination)
            with fitz.open(destination) as pdf:
                spans = [s for b in pdf[0].get_text('dict')['blocks'] if b['type'] == 0
                         for line in b['lines'] for s in line['spans']]
                self.assertIn('実装に関する考察', ''.join(s['text'] for s in spans))
                self.assertTrue(all('PapeerHeading' in s['font'] for s in spans))
                self.assertEqual(len({round(s['size'], 2) for s in spans}), 1)

    def test_indent_uses_source_first_line_not_block_or_sentence_start(self):
        source = dict(bbox=[40, 50, 280, 90], font_size=10,
                      regions=[[50, 50, 280, 62], [40, 65, 280, 77]])
        self.assertTrue(first_line_indented(source))
        # Continuations after equations, ordinary splits, and page breaks all
        # start flush left, even if the Japanese translator starts a sentence.
        for text in ('where C is the output matrix', 'of the hyper-rectangles',
                     'constrained optimization', 'Hence, the optimal solution'):
            continuation = dict(source, text=text,
                                regions=[[40, 50, 280, 62], [40, 65, 280, 77]])
            self.assertFalse(first_line_indented(continuation))
        self.assertFalse(first_line_indented(dict(source, paragraph_continuation=True)))
        self.assertFalse(first_line_indented(dict(source, regions=[])))
        # Whole-block indentation is already present in the placement box.
        self.assertFalse(first_line_indented(dict(source, bbox=[50, 50, 280, 62],
                                                 regions=[[50, 50, 280, 62]])))

    def test_inline_math_fragments_do_not_create_an_indent(self):
        source = dict(bbox=[40, 48, 280, 90], font_size=10,
                      regions=[[90, 48, 100, 65], [40, 52, 88, 64],
                               [102, 52, 280, 64], [40, 68, 280, 80]])
        self.assertFalse(first_line_indented(source))

    def test_translated_newlines_do_not_invent_paragraph_indentation(self):
        style = TextStyle('body', 10, 1.4)
        text = '\n最初の文。\n続きの文。'
        self.assertNotIn('text-indent:1em', text_html(text, style, {}))
        self.assertEqual(text_html(text, style, {}, first_indent=True).count('text-indent:1em'), 1)
        self.assertNotIn('text-indent:1em', text_html(text, TextStyle('section', 12, 1.2), {}, first_indent=True))

    def test_render_recovers_indent_geometry_for_legacy_cache(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / 'source.pdf'
            with fitz.open() as pdf:
                page = pdf.new_page(width=300, height=400)
                page.insert_text((50, 70), 'A new paragraph starts here', fontsize=10)
                page.insert_text((40, 85), 'and continues on this line.', fontsize=10)
                page.insert_text((40, 150), 'where the previous text continues', fontsize=10)
                page.insert_text((40, 165), 'without a paragraph break.', fontsize=10)
                pdf.save(source)
            blocks = [dict(id='start', page=1, kind='text', bbox=[40, 58, 260, 90],
                           text='A new paragraph starts here and continues on this line.', font_size=10),
                      dict(id='tail', page=1, kind='text', bbox=[40, 138, 260, 170],
                           text='where the previous text continues without a paragraph break.', font_size=10)]
            doc = dict(title='Indent', page_count=1, pages=[dict(number=1, height=400)], blocks=blocks)
            build_translated_pdf(source, doc, {'start': '新しい段落。\nその続き。',
                                              'tail': '前からの続き。\nさらに続く。'}, root / 'out.pdf')
            with fitz.open(root / 'out.pdf') as pdf:
                lines = [line for item in pdf[0].get_text('dict')['blocks'] if item['type'] == 0
                         for line in item['lines']]
                positions = {''.join(s['text'] for s in line['spans']): line['bbox'][0] for line in lines}
                self.assertAlmostEqual(positions['新しい段落。'] - positions['その続き。'], 10, delta=.2)
                self.assertAlmostEqual(positions['前からの続き。'], positions['さらに続く。'], delta=.2)
            self.assertTrue(all('regions' not in b for b in blocks))

    def test_prominent_title_after_cover_sheet_keeps_title_style(self):
        title = dict(page=2, bbox=[60,60,550,140], font_size=24,
                     text='A General Method for Systems With Several Sources of Uncertainty')
        self.assertEqual(text_style(title,10,792).role,'title')
        header = dict(title, bbox=[40,30,550,40], font_size=8,
                      text='Journal of General Research, volume 12')
        self.assertEqual(text_style(header,10,792).role,'footer')

    def test_top_header_borrows_only_a_small_clear_space_above(self):
        header = dict(id="header", bbox=[40, 30, 550, 38])
        style = TextStyle("footer", 8, 1.2)
        bounds = fitz.Rect(0, 0, 600, 800)
        expanded = reading_space(header, style, [header], bounds, [])
        self.assertEqual(tuple(expanded), (40, 27, 550, 38))
        rule = fitz.Rect(40, 27, 550, 27)
        blocked = reading_space(header, style, [header], bounds, [rule])
        self.assertEqual(blocked.y0, 29)
        footer = dict(header, bbox=[40, 760, 550, 768])
        self.assertEqual(reading_space(footer, style, [footer], bounds, []), fitz.Rect(footer["bbox"]))

    def test_equation_lead_in_uses_column_width_but_stops_at_same_row_content(self):
        lead = {"id": "lead", "bbox": [40, 100, 120, 112], "text": "for all x", "font_size": 10}
        body = {"id": "body", "bbox": [40, 125, 280, 180], "text": "Paragraph. " * 20, "font_size": 10}
        bounds = fitz.Rect(0, 0, 600, 700)
        style = TextStyle("body", 10, 1.4)
        space = reading_space(lead, style, [lead, body], bounds, [])
        self.assertEqual(space.x1, 280)
        blocked = reading_space(lead, style, [lead, body], bounds, [fitz.Rect(180, 99, 250, 115)])
        self.assertEqual(blocked.x1, 177)
        other_column = dict(body, bbox=[310, 125, 550, 180])
        self.assertEqual(reading_space(lead, style, [lead, other_column], bounds, []).x1, 120)
        # Formula-dense pages may have only a short prose paragraph much lower down.
        distant = dict(body, bbox=[40, 400, 280, 425], text="An introductory paragraph. " * 3)
        self.assertEqual(reading_space(lead, style, [lead, distant], bounds, []).x1, 280)

    def test_indented_lead_in_keeps_its_indent_and_stops_before_the_equation(self):
        lead = dict(id="lead", bbox=[90, 442, 115, 452], text="Thus,", font_size=10)
        body = dict(id="body", bbox=[72, 390, 441, 440], text="Previous paragraph. " * 6, font_size=10)
        formula = dict(id="equation", bbox=[175, 441, 355, 456], kind="formula")
        style = TextStyle("body", 10, 1.4)
        bounds = fitz.Rect(0, 0, 612, 792)
        space = reading_space(lead, style, [body, lead], bounds, [])
        self.assertEqual((space.x0, space.x1), (90, 441))
        blocked = reading_space(lead, style, [body, lead, formula], bounds, [])
        self.assertEqual((blocked.x0, blocked.x1), (90, 172))

    def test_numbered_math_rows_can_use_their_column_width_as_a_group(self):
        conditions = dict(id="list", bbox=[308, 509, 484, 550], font_size=8, formulas=[{"text": "x"}],
                          text="1. If x > 1\n2. If x > 0\n3. If x < 0\n4. If x < -1")
        body = dict(id="body", bbox=[307, 407, 558, 477], text="Previous paragraph. " * 6, font_size=8)
        bounds = fitz.Rect(0, 0, 595, 794)
        style = TextStyle("body", 8.8, 1.4)
        self.assertTrue(is_numbered_math_list(conditions))
        self.assertFalse(is_numbered_math_list(dict(conditions, formulas=[])))
        self.assertFalse(is_numbered_math_list(dict(conditions, text="1. If x > 1\n3. If x < 0")))
        space = reading_space(conditions, style, [body, conditions], bounds, [])
        self.assertEqual(space.x1, 558)
        blocked = reading_space(conditions, style, [body, conditions], bounds, [fitz.Rect(520, 540, 530, 548)])
        self.assertEqual(blocked.x1, 517)

    def test_overlapping_translated_fragments_share_layout_without_mutating_cache(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "source.pdf"
            with fitz.open() as pdf:
                page = pdf.new_page(width=300, height=300)
                page.insert_text((40, 65), "A short fragment", fontsize=10)
                page.insert_text((130, 65), "and the continuation", fontsize=10)
                pdf.save(source)
            blocks = [dict(id="a", page=1, kind="text", bbox=[40, 50, 120, 67],
                           text="A short fragment", font_size=10, formulas=[]),
                      dict(id="b", page=1, kind="text", bbox=[41, 52, 260, 80],
                           text="and the continuation", font_size=10, formulas=[])]
            document = dict(title="Fragments", page_count=1, pages=[dict(number=1, height=300)], blocks=blocks)
            translations = {"a": "最初の断片。", "b": "続きの文章。"}
            build_translated_pdf(source, document, translations, root / "out.pdf")
            with fitz.open(root / "out.pdf") as pdf:
                text = pdf[0].get_text()
                self.assertEqual(text.count("最初の断片。"), 1)
                self.assertEqual(text.count("続きの文章。"), 1)
            self.assertEqual(blocks[0]["bbox"], [40, 50, 120, 67])
            self.assertEqual(translations["a"], "最初の断片。")

    def test_long_first_page_title_keeps_heading_typography(self):
        block = {"page": 1, "bbox": [120, 170, 490, 240], "font_size": 17,
                 "text": "A Unifying Framework to Uncertainty Quantification of Polynomial Systems Subject to Aleatory and Epistemic Uncertainty"}
        self.assertEqual(text_style(block, 11, 792).role, "title")

    def test_wrapped_title_on_a_small_type_first_page(self):
        title = dict(page=1, bbox=[38, 162, 431, 192], font_size=13,
                     text="Optimal control with joint chance constraints\nusing polynomial chaos ⋆",
                     formulas=[{"text": "⋆"}])
        self.assertEqual(text_style(title, 8.8, 794).role, "title")
        self.assertEqual(text_style(dict(title, page=2), 8.8, 794).role, "body")
        single_line = dict(title, bbox=[38, 162, 431, 175], text="First Author, Second Author, Third Author")
        self.assertEqual(text_style(single_line, 8.8, 794).role, "body")

    def test_repeated_body_sized_running_title_is_not_section(self):
        blocks = [{"id": str(p), "page": p, "bbox": [40, 60, 550, 73], "font_size": 10,
                   "text": f"{96+p} Crespo, Giesy, Kenny, Framework for uncertainty quantification"} for p in (2, 4)]
        section = dict(blocks[0], id="section", text="2 Problem formulation")
        document = {"pages": [{"number": p, "height": 792} for p in (2, 4)], "blocks": blocks + [section]}
        result = running_headers(document)
        self.assertEqual(text_style(result[0], 10, 792).role, "footer")
        self.assertEqual(text_style(result[2], 10, 792).role, "section")
        self.assertNotIn("running_header", blocks[0])

    def test_small_all_caps_paper_title_is_not_body_or_author(self):
        block = {"id": "title", "page": 1, "bbox": [130, 150, 482, 188], "font_size": 9.96,
                 "text": "GENERALIZED ADAPTIVE PARTITION-BASED METHOD FOR TWO-STAGE STOCHASTIC PROGRAMS WITH FIXED RECOURSE"}
        self.assertEqual(text_style(block, 10, 792).role, "title")
        self.assertNotEqual(text_style(dict(block, page=2), 10, 792).role, "title")
        self.assertNotEqual(text_style(dict(block, text="CRISTIAN RAMIREZ-PICO AND EDUARDO MORENO"), 10, 792).role, "title")

    def test_numbered_running_author_header_is_not_a_section(self):
        block = {"page": 2, "bbox": [126, 78, 485, 86], "font_size": 7.97,
                 "text": "2 CRISTIAN RAMIREZ-PICO AND EDUARDO MORENO"}
        self.assertEqual(text_style(block, 10, 792).role, "footer")
        journal = dict(block, font_size=9, text="900 CSEE JOURNAL OF POWER AND ENERGY SYSTEMS, VOL. 9, NO. 3, MAY 2023")
        self.assertEqual(text_style(journal, 8.8, 792).role, "footer")

    def test_paragraphs_share_blank_gap_without_touching_figures(self):
        a = {"id": "a", "bbox": [40, 50, 280, 65]}
        b = {"id": "b", "bbox": [40, 85, 280, 100]}
        style = TextStyle("body", 10, 1.4)
        bounds = fitz.Rect(0, 0, 600, 700)
        figure = fitz.Rect(40, 110, 280, 200)
        first = reading_space(a, style, [a, b], bounds, [figure])
        second = reading_space(b, style, [a, b], bounds, [figure])
        self.assertGreater(first.height, 15)
        self.assertLess(first.y1, second.y0)
        self.assertLess(second.y1, figure.y0)

    def test_short_formula_parenthesis_stays_together(self):
        token = "[[PD_MATH_p1b7_123]]"
        markup = text_html("確率空間（Ω" + token + "）を考える。", TextStyle("body", 10, 1.4), {token: '<img src="formula.png">'})
        self.assertIn('nowrap">（Ω<img src="formula.png">）</span>', markup)

    def test_numbered_heading_expands_within_its_column(self):
        heading = {"id": "h", "bbox": [40, 90, 150, 101], "text": "2 Controller Design", "font_size": 10}
        body = {"id": "b", "bbox": [40, 110, 275, 260], "text": "A paragraph of the paper. " * 10}
        other_column = {"id": "r", "bbox": [310, 70, 570, 280], "text": "Another column. " * 10}
        previous = {"id": "p", "bbox": [40, 40, 275, 76], "text": "Previous paragraph."}
        style = text_style(heading, 10, 700)
        rect = heading_space(heading, style, [heading, body, other_column, previous], fitz.Rect(0, 0, 600, 700))
        self.assertEqual(style.role, "section")
        self.assertEqual(rect.x1, 275)
        self.assertGreater(rect.height, 11)
        self.assertGreaterEqual(rect.y0, 79)
        self.assertLess(rect.y1, body["bbox"][1])

    def test_run_in_subsection_keeps_body_typography(self):
        block = {"bbox": [40, 90, 275, 120], "text": "3.1 Methodology. Let a stochastic dynamical system be expressed in the form",
                 "font_size": 10}
        self.assertEqual(text_style(block, 10, 700), TextStyle("runin", 10, 1.4))
        markup = text_html("3.1 手法。対象とする系を示す。", text_style(block, 10, 700), {})
        self.assertIn("3.1 手法。</span>　対象とする系を示す。", markup)

    def test_roman_section_sharing_a_paragraph_styles_only_the_first_line(self):
        block = dict(text="I. INTRODUCTION\nThe controller must meet its design constraints.",
                     bbox=[40, 530, 285, 570], font_size=10)
        style = text_style(block, 10, 792)
        self.assertEqual(style.role, "runin")
        markup = text_html("I. はじめに\n制約を満たす必要がある。", style, {})
        self.assertIn("I. はじめに</span></p>", markup)
        self.assertIn("制約を満たす必要がある。</p>", markup)

    def test_small_caps_section_and_appendix_can_appear_in_the_footnote_area(self):
        for title in ["II. PROBLEM FORMULATION", "APPENDIX B\nPROOF OF THEOREM 1"]:
            block = dict(id="heading", text=title, bbox=[110, 570, 215, 592], font_size=8.5)
            style = text_style(block, 10, 792, footnote=True)
            self.assertEqual(style.role, "section")
            if "APPENDIX" in title:
                space = heading_space(block, style, [block], fitz.Rect(0, 0, 600, 792))
                self.assertGreaterEqual(space.height, 2 * style.size * style.leading)
        note = dict(block, text="2 We use the approximation in Appendix B.")
        self.assertEqual(text_style(note, 10, 792, footnote=True).role, "note")

    def test_right_aligned_affiliation_shares_the_author_column(self):
        name = dict(id="name", page=1, kind="text", bbox=[80, 55, 190, 65], text="Author Name", font_size=9)
        school = dict(name, id="school", bbox=[130, 67, 190, 77], text="University")
        mail = dict(name, id="mail", bbox=[110, 79, 190, 90], text="author@example.org")
        blocks = [name, school, mail]
        bounds = fitz.Rect(0, 0, 600, 792)
        style = text_style(school, 9, 792)
        self.assertEqual(reading_space(school, style, blocks, bounds, []).x0, 80)
        self.assertEqual(reading_space(mail, style, blocks, bounds, []).x0, 80)
        self.assertEqual(reading_space(school, style, blocks, bounds, [fitz.Rect(40, 62, 100, 82)]).x0, 103)
        ordinary = [name, school, dict(mail, text="Ordinary text")]
        self.assertEqual(reading_space(school, style, ordinary, bounds, []).x0, 130)

    def test_centered_figure_caption_uses_free_width_either_side(self):
        caption = dict(id="fig", page=2, kind="text", bbox=[325, 390, 545, 404], text="Fig. 1. Results", font_size=8)
        paragraph = dict(caption, id="body", bbox=[310, 430, 560, 640], text="Column text. " * 8)
        bounds = fitz.Rect(0, 0, 600, 792)
        style = text_style(caption, 9, 792)
        for start, end, others in [(325, 545, [paragraph]), (190, 410, [])]:
            label = dict(caption, bbox=[start, 390, end, 404])
            space = reading_space(label, style, [label, *others], bounds, [])
            self.assertLess(space.x0, start)
            self.assertEqual(space.x0 + space.x1, start + end)
            obstruction = fitz.Rect(end, 385, end + 20, 398)
            self.assertEqual(reading_space(label, style, [label, *others], bounds, [obstruction]).x1, end)

    def test_embedded_japanese_faces_and_larger_heading_survive_export(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "source.pdf"
            with fitz.open() as pdf:
                page = pdf.new_page(width=600, height=700)
                page.insert_text((40, 100), "2 Controller Design", fontname="hebo", fontsize=10)
                page.insert_textbox(fitz.Rect(40, 115, 275, 250), "We study the behavior of an uncertain linear system. " * 6,
                                    fontname="tiro", fontsize=10)
                pdf.save(source)
            document = extract_pdf(source)
            translations = {b["id"]: "2 制御器の設計" if "Controller Design" in b["text"] else
                            "不確かな線形システムの挙動を調べる。状態と制御入力の制約を満たす制御器を設計する。"
                            for b in document["blocks"]}
            destination = root / "translated.pdf"
            build_translated_pdf(source, document, translations, destination)
            with fitz.open(destination) as pdf:
                self.assertEqual(pdf.page_count, 1)
                spans = [s for b in pdf[0].get_text("dict")["blocks"] if b["type"] == 0 for line in b["lines"] for s in line["spans"]]
                headings = [s for s in spans if "PapeerHeading" in s["font"]]
                body = [s for s in spans if "PapeerSerif" in s["font"]]
                self.assertTrue(headings)
                self.assertTrue(body)
                self.assertGreater(min(s["size"] for s in headings), max(s["size"] for s in body) * 1.2)
                self.assertIn("制御器の設計", pdf[0].get_text())
                self.assertLess(destination.stat().st_size, 2_000_000)
        for family in ("source-han-serif", "source-han-sans"):
            self.assertIn("SIL OPEN FONT LICENSE", (FONT_DIRECTORY / (family + "-LICENSE.txt")).read_text("utf-8"))
