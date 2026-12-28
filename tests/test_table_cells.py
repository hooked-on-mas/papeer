from pathlib import Path
import tempfile
import unittest

import pymupdf as fitz

from papeer.layout.table_cells import _label, collect_table_cells
from papeer.pdf.pdf_engine import build_translated_pdf, extract_pdf, translation_units
from papeer.translation.translation_context import contextual_units


def data_table(pdf, descriptions=("Nominal initial point", "High pressure state", "Small state T")):
    page = pdf.new_page(width=400, height=400)
    page.insert_text((25, 54), "Table 1. Different experimental conditions.")
    for y in (70, 90, 145):
        page.draw_line((25, y), (375, y), width=.5)
    for x, heading in zip((35, 135, 241), ("Category", "Value", "Description")):
        page.insert_text((x, 84), heading, fontsize=9)
    for i, description in enumerate(descriptions, 1):
        for x, word in zip((35, 135, 241), (f"P{i}", f"{i}.3 kg", description)):
            page.insert_text((x, 90 + i * 15), word, fontsize=9)
    page.insert_text((25, 170), "The table shows the conditions at the time of measurement.")
    return page


class TableCellTests(unittest.TestCase):
    def test_translates_only_headers_and_descriptions_through_normal_pipeline(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, output = Path(tmp) / "source.pdf", Path(tmp) / "out.pdf"
            with fitz.open() as pdf:
                data_table(pdf)
                pdf.save(source)
            document = extract_pdf(source)
            table = next(b for b in document["blocks"] if b["kind"] == "table")
            units = contextual_units(document, translation_units(document))
            cells = [u for u in units if u["block"].startswith(table["id"])]
            self.assertEqual([u["text"] for u in cells], ["Category", "Value", "Description",
                                                         "Nominal initial point", "High pressure state", "Small state T"])
            translations = {u["block"]: text for u, text in zip(cells, (
                "区分", "値", "説明", "公称初期点", "収まらない説明" * 12, "記号を欠く訳文"))}
            build_translated_pdf(source, document, translations, output)
            with fitz.open(source) as before, fitz.open(output) as after:
                rendered = after[0].get_text()
                for expected in ("区分", "値", "説明", "公称初期点"):
                    self.assertIn(expected, rendered)
                for replaced in ("Category", "Value", "Description", "Nominal initial point"):
                    self.assertNotIn(replaced, rendered)
                for kept in ("High pressure state", "Small state T", "1.3 kg"):
                    self.assertIn(kept, rendered)
                # Numeric columns, all rules, and cells with unsafe translations retain the original pixels.
                for clip in [(25, 88, 230, 147), (25, 68, 375, 72), (25, 88, 375, 92), (25, 111, 375, 147)]:
                    self.assertEqual(before[0].get_pixmap(clip=clip).samples, after[0].get_pixmap(clip=clip).samples)

    def test_ambiguous_tables_remain_protected(self):
        for mode in ("shade", "grid", "names", "rotation"):
            with self.subTest(mode=mode), fitz.open() as pdf:
                page = data_table(pdf, ("Alpha", "Beta", "Gamma")) if mode == "names" else data_table(pdf)
                if mode == "shade":
                    page.draw_rect((25, 70, 375, 90), fill=(.9, .9, .9))
                if mode == "grid":
                    page.draw_line((125, 70), (125, 145))
                if mode == "rotation":
                    page.set_rotation(90)
                table = dict(page=1, id="p1t1", kind="table", bbox=[24, 69, 376, 146])
                collect_table_cells(page, [table])
                self.assertNotIn("text_cells", table)

    def test_header_label_stops_before_math_and_subscript(self):
        line = dict(spans=[
            dict(text="Signal ", size=9, origin=(10, 25), bbox=[10, 16, 36, 26]),
            dict(text="𝑥", size=9, origin=(38, 25), bbox=[38, 16, 43, 26]),
            dict(text="𝑞", size=6, origin=(43, 27), bbox=[43, 21, 47, 28]),
        ])
        self.assertEqual(_label(line, 120), ("Signal", 9, 25, 37))
