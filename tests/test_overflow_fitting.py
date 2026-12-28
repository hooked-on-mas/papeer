"""Fitting a translation into its source box: leading, footnote/caption size, then a warning
with a length estimate (T24)."""
from pathlib import Path

import pymupdf as fitz
import pytest

from papeer.layout.reading_flow import footnote_ids, order_page, source_body_size
from papeer.layout.math_prose import collect_math_labels
from papeer.pdf.pdf_engine import build_translated_pdf
from papeer.pdf.pdf_typography import TIGHT_LEADING, TextStyle, character_budget, readable_size, text_style

# Full-width characters without punctuation, so that line breaking is exact.
KANA = "あいうえおかきくけこさしすせそたちつてとなにぬねの"


def japanese(count: int) -> str:
    return (KANA * (count // len(KANA) + 1))[:count]


def block(identity, bbox, text="Source text of the paragraph.", size=10, **extra):
    return dict(id=identity, page=1, kind="text", bbox=bbox, text=text, font_size=size, formulas=[], **extra)


def fenced(identity, bbox):
    """A block with source blocks 2pt above and below it, so that its box cannot grow."""
    x0, y0, x1, y1 = bbox
    return [block(identity + "-above", [x0, y0 - 40, x1, y0 - 2]), block(identity, bbox),
            block(identity + "-below", [x0, y1 + 2, x1, y1 + 40])]


def build(tmp_path: Path, blocks: list[dict], translations: dict[str, str], name="out.pdf"):
    source = tmp_path / "source.pdf"
    if not source.exists():
        with fitz.open() as pdf:
            pdf.new_page(width=400, height=500)
            pdf.save(source)
    document = dict(title="Fitting", page_count=1, pages=[dict(number=1, width=400, height=500)], blocks=blocks)
    output = tmp_path / name
    report = build_translated_pdf(source, document, translations, output)
    with fitz.open(output) as pdf:
        spans = [(span["text"], span["size"]) for item in pdf[0].get_text("dict")["blocks"]
                 for line in item.get("lines", []) for span in line["spans"] if "Papeer" in span["font"]]
    return report, spans


def test_leading_is_tightened_before_the_type_shrinks(tmp_path):
    # 20 characters a line in 53pt of height: 3 lines at leading 1.4 (14pt), 4 lines at 1.25 (12.5pt).
    blocks = fenced("body", [40, 100, 245, 155])
    report, spans = build(tmp_path, blocks, {"body": japanese(70)})
    assert report["tight_leading_blocks"] == ["body"]
    assert report["readability_warnings"] == []
    assert {round(size, 2) for _, size in spans} == {10}
    # What still fits at the regular leading keeps it.
    report, spans = build(tmp_path, blocks, {"body": japanese(55)}, "short.pdf")
    assert report["tight_leading_blocks"] == []
    assert {round(size, 2) for _, size in spans} == {10}


def test_one_line_can_use_the_ink_height_without_clipping(tmp_path):
    blocks = fenced("b", [45, 120, 260, 129])
    report, spans = build(tmp_path, blocks, {"b": "次の関係が成り立つ。"})
    assert not report["readability_warnings"]
    assert "".join(t for t, _ in spans) == "次の関係が成り立つ。"
    assert min(size for _, size in spans) >= 8
    with fitz.open(tmp_path / "out.pdf") as pdf:
        ink = [fitz.Rect(box) for kind, box in pdf[0].get_bboxlog() if kind == "fill-text"]
        assert ink and all(r.y0 > 118 and r.y1 < 131 for r in ink)


def test_contact_rows_can_share_the_narrow_column_above_the_body(tmp_path):
    rows = [block("dept", [99, 60, 162, 69], "Department."),
            block("city", [105, 70, 162, 79], "Town"),
            block("email", [73, 80, 162, 89], "a@example.org"),
            block("body", [40, 130, 360, 410], "The paper. " * 20)]
    report, spans = build(tmp_path, rows, {"dept": japanese(18), "city": "東京都", "email": "a@example.org"})
    assert not report["readability_warnings"]
    assert "a@example.org" in "".join(t for t, _ in spans)
    assert min(size for _, size in spans) >= 8


def test_neighboring_address_notes_share_height_without_losing_the_break(tmp_path):
    notes = [block("first", [30, 370, 310, 410], "Contact information.", 8, reading_margin=True),
             block("second", [30, 411, 310, 422], "E-mail: author@example.org.", 8, reading_margin=True)]
    paragraphs = [block("body", [30, 40, 310, 330], "Paragraph. " * 20)]
    report, spans = build(tmp_path, paragraphs + notes, {"first": "所属", "second": japanese(74)})
    assert not report["readability_warnings"]
    assert spans[0][0] == "所属"
    assert "".join(t for t, _ in spans[1:]) == japanese(74)
    assert min(s for _, s in spans) >= 6.8


def test_figure_matching_a_photo_leaves_the_space_under_it_usable(tmp_path):
    photo = fitz.Rect(30, 60, 118, 160)
    with fitz.open() as pdf:
        page = pdf.new_page(width=400, height=500)
        pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 88, 100), False)
        pix.clear_with(100)
        page.insert_image(photo, pixmap=pix)
        pdf.save(tmp_path / "source.pdf")
    figure = dict(block("f", list(photo), "", 0), kind="figure")
    bio = block("bio", [30, 60, 300, 239], "Biography. " * 15)
    report, spans = build(tmp_path, [bio, figure], {"bio": japanese(490)})
    assert not report["readability_warnings"]
    assert "".join(t for t, _ in spans) == japanese(490)
    with fitz.open(tmp_path / "out.pdf") as pdf:
        lines = [fitz.Rect(line["bbox"]) for item in pdf[0].get_text("dict")["blocks"]
                 for line in item.get("lines", [])]
        assert not any(line.intersects(photo) for line in lines)
        assert any(line.x0 < photo.x1 and line.y0 > photo.y1 for line in lines)
        assert any(line.x0 > photo.x1 and line.y1 < photo.y1 for line in lines)


def translated_labels(tmp_path, display, answers):
    with fitz.open(tmp_path / "source.pdf") as pdf:
        collect_math_labels(pdf[0].get_text("rawdict")["blocks"], [display])
    assert [label["text"] for label in display["math_labels"]] == list(answers)
    return {label["id"]: answers[label["text"]] for label in display["math_labels"]}


def test_display_qualifiers_are_searchable_and_keep_the_equation_in_place(tmp_path):
    source = tmp_path / "source.pdf"
    with fitz.open() as pdf:
        page = pdf.new_page(width=400, height=500)
        page.insert_text((35, 71), "The optimization problem is", fontsize=10)
        page.insert_text((60, 132), "min f(x) subject to x > 0 for all y", fontname="tiro", fontsize=10)
        page.insert_text((320, 132), "(3.2)", fontsize=10)
        page.insert_text((60, 153), "Other authors use the word otherwise.", fontsize=10)
        before = [page.search_for(s)[0] for s in ("min", "x > 0", "(3.2)")]
        pdf.save(source)
    display = dict(block("eq", [55, 119, 355, 136], "min f(x) subject to x > 0 for all y (3.2)"), kind="formula")
    labels = translated_labels(tmp_path, display, {"subject to": "制約条件", "for all": "任意の"})
    build(tmp_path, [block("a", [35, 59, 280, 74]), display], {"a": "最適化問題を示す。", **labels})
    with fitz.open(tmp_path / "out.pdf") as pdf:
        page = pdf[0]
        assert [page.search_for(s)[0] for s in ("min", "x > 0", "(3.2)")] == before
        assert page.search_for("制約条件") and page.search_for("任意の")
        assert page.search_for("otherwise")
        assert not page.search_for("subject to") and not page.search_for("for all")


def test_optimization_labels_keep_attached_indices_and_variable_names(tmp_path):
    raw = "minimizeu,v   f(u)   state constraints    x = 0 iff y = 0"
    with fitz.open() as pdf:
        page = pdf.new_page(width=400, height=500)
        x = 55 + fitz.get_text_length("minimize", fontsize=10)
        page.insert_text((55, 130), "minimize", fontsize=10)
        page.insert_text((x, 133), "u,v", fontsize=7)
        page.insert_text((x + 16, 130), raw.split("u,v")[1], fontsize=10)
        fixed = [page.search_for(s)[0] for s in ("u,v", "f(u)", "x = 0", "y = 0")]
        pdf.save(tmp_path / "source.pdf")
    display = dict(block("eq", [55, 119, 355, 136], raw), kind="formula")
    labels = translated_labels(tmp_path, display, {"minimize": "最小化", "state constraints": "状態制約", "iff": "⇔"})
    build(tmp_path, [block("a", [35, 59, 280, 74]), display], {"a": "以下を解く。", **labels})
    with fitz.open(tmp_path / "out.pdf") as pdf:
        page = pdf[0]
        for term, box in zip(("u,v", "f(u)", "x = 0", "y = 0"), fixed, strict=True):
            assert tuple(page.search_for(term)[0]) == pytest.approx(tuple(box), abs=.001)
        assert all(page.search_for(s) for s in ("最小化", "状態制約", "⇔"))
        assert not any(page.search_for(s) for s in ("minimize", "constraints", "iff"))


def test_equation_predicates_in_tables_leave_other_cells_and_rules_intact(tmp_path):
    with fitz.open() as pdf:
        page = pdf.new_page(width=400, height=500)
        page.insert_text((40, 110), "x > 0 implies y > 0", fontsize=10)
        page.insert_text((40, 145), "Area and volume", fontsize=9)
        page.insert_text((40, 175), "D = R, D is convex", fontsize=9)
        page.draw_line((35, 157), (250, 157))
        page.draw_line((35, 180), (250, 180))
        pdf.save(tmp_path / "source.pdf")
    display = dict(block("f", [38, 98, 160, 115], "x > 0 implies y > 0"), kind="formula")
    table = dict(block("t", [35, 130, 250, 182], "Area and volume\nD = R, D is convex"), kind="table")
    labels = translated_labels(tmp_path, display, {"implies": "⇒"})
    labels.update(translated_labels(tmp_path, table, {"is convex": "は凸"}))
    build(tmp_path, [block("a", [30, 60, 280, 74]), display, table], {"a": "次が成り立つ。", **labels})
    with fitz.open(tmp_path / "out.pdf") as pdf:
        page = pdf[0]
        assert all(page.search_for(s) for s in ("x > 0", "⇒", "y > 0", "Area and volume", "D", "凸"))
        assert not page.search_for("implies") and not page.search_for("convex")
        assert {d["rect"].y0 for d in page.get_drawings()} >= {157, 180}


@pytest.mark.parametrize("label", ["(12)", "(A.2)"])
def test_right_aligned_tag_keeps_its_position_above_the_translated_paragraph(tmp_path, label):
    with fitz.open() as pdf:
        page = pdf.new_page(width=400, height=500)
        page.insert_text((330, 100), label, fontsize=10)
        page.insert_text((40, 114), "where the state is constrained.", fontsize=10)
        pdf.save(tmp_path / "source.pdf")
    paragraph = block("body", [40, 89, 352, 128], f"{label}\nwhere the state is constrained.",
                      regions=[[330, 89, 352, 103], [40, 104, 352, 128]])
    translations = {"body": f"{label}\nここで状態に制約を課す。"}
    build(tmp_path, [paragraph], translations)
    with fitz.open(tmp_path / "out.pdf") as pdf:
        page = pdf[0]
        tag, = page.search_for(label)
        assert tag.x0 == pytest.approx(330)
        assert page.search_for("ここで")[0].y0 > tag.y1
        assert not page.search_for("where")
    assert translations["body"].startswith(label + "\n")
    assert paragraph["bbox"][1] == 89


def test_short_lead_in_does_not_pull_equation_tag_to_the_left(tmp_path):
    with fitz.open() as pdf:
        page = pdf.new_page(width=400, height=500)
        page.insert_text((330, 100), "(7)", fontsize=10)
        page.insert_text((40, 114), "where", fontsize=10)
        pdf.save(tmp_path / "source.pdf")
    paragraph = block("body", [40, 89, 342, 118], "(7)\nwhere",
                      regions=[[330, 89, 342, 103], [40, 104, 69, 118]])
    build(tmp_path, [paragraph], {"body": "（7）\nここで、"})
    with fitz.open(tmp_path / "out.pdf") as pdf:
        tag, = pdf[0].search_for("(7)")
        assert tag.x0 == pytest.approx(330)
        assert pdf[0].search_for("ここで")[0].y0 > tag.y1
        assert not pdf[0].search_for("where")
        assert not pdf[0].search_for("（7）")


def test_standalone_appendix_tag_is_not_retypeset(tmp_path):
    with fitz.open() as pdf:
        page = pdf.new_page(width=400, height=500)
        page.insert_text((330, 100), "(A.1)", fontsize=10)
        pdf.save(tmp_path / "source.pdf")
    label = block("tag", [330, 89, 352, 103], "(A.1)", regions=[[330, 89, 352, 103]])
    report, _ = build(tmp_path, [label], {"tag": "（A.1）"})
    assert report["preserved_formula_blocks"] == 1
    with fitz.open(tmp_path / "out.pdf") as pdf:
        assert pdf[0].get_text().strip() == "(A.1)"


def test_unchanged_running_head_keeps_original_type_and_position(tmp_path):
    with fitz.open() as pdf:
        page = pdf.new_page(width=400, height=500)
        page.insert_text((30, 25), "M. Adams et al.", fontsize=7)
        pdf.save(tmp_path / "source.pdf")
    header = block("head", [30, 17, 80, 28], "M. Adams et al.", size=7, running_header=True)
    build(tmp_path, [header], {"head": "M。Adams et al。"})
    with fitz.open(tmp_path / "out.pdf") as pdf:
        assert pdf[0].search_for("M. Adams et al.")[0].x0 == pytest.approx(30)


def test_let_above_an_equation_is_a_translatable_lead_in(tmp_path):
    intro = block("intro", [40, 55, 300, 90], "A paragraph before a displayed equation. " * 2)
    lead = block("lead", [56, 98, 71, 108], "Let")
    equation = dict(block("eq", [90, 120, 240, 145], "y = x"), kind="formula")
    _, spans = build(tmp_path, [intro, lead, equation], {"lead": "次のようにおく。"})
    assert any("次のようにおく。" in text for text, _ in spans)


def test_numbered_conditions_in_separate_blocks_keep_their_rows(tmp_path):
    blocks = [block("intro", [40, 40, 300, 85], "A short paragraph introducing the four conditions below. " * 2)]
    translations = {}
    for i in range(1, 5):
        y = 100 + 11 * i
        token = f"[[PD_MATH_c{i}_0]]"
        row = block(f"c{i}", [40, y, 170, y + 10], f"{i}. If x is positive", size=8)
        row["formulas"] = [dict(token=token, text="x", bbox=[65, y, 73, y + 9], baseline=y + 7)]
        blocks.append(row)
        translations[row["id"]] = f"{i}. {token} が正の場合"
    build(tmp_path, blocks, translations)
    with fitz.open(tmp_path / "out.pdf") as pdf:
        rows = [pdf[0].search_for(f"{i}.")[0] for i in range(1, 5)]
        assert all(row.x0 == pytest.approx(rows[0].x0) for row in rows)
        assert all(b.y0 - a.y0 > 8 for a, b in zip(rows, rows[1:]))


def test_tall_leading_reflows_at_full_size_when_the_ink_fits():
    from papeer.pdf.pdf_engine import _fit_story_canvas
    from papeer.pdf.pdf_typography import font_archive, text_html

    text = "対象" * 10
    markup = text_html(text, TextStyle("body", 10, 2.2), {}, story_canvas=True)
    placement = fitz.Rect(30, 50, 139, 88)
    _, factor, data = _fit_story_canvas(placement, markup, font_archive(text), fitz.Rect(0, 0, 600, 800),
                                        reclaim_space=True)
    assert factor == 1
    with fitz.open(stream=data, filetype="pdf") as pdf:
        assert "".join(pdf[0].get_text().split()) == text
        assert all(fitz.Rect(box) in placement for kind, box in pdf[0].get_bboxlog() if kind == "fill-text")


def test_fraction_uses_empty_vertical_space_without_crossing_its_box(tmp_path):
    token = "[[PD_MATH_body_0]]"
    blocks = fenced("body", [40, 100, 290, 118])
    blocks[1]["formulas"] = [dict(token=token, text="x/y", bbox=[55, 100, 118, 118], baseline=109)]
    report, spans = build(tmp_path, blocks, {"body": "ここで" + token + "は比を表す。"})
    assert not report["scaled_blocks"]
    assert max(size for text, size in spans if "ここで" in text) >= 8
    with fitz.open(tmp_path / "out.pdf") as pdf:
        image, = pdf[0].get_image_info()
        assert fitz.Rect(image["bbox"]) in fitz.Rect(40, 100, 290, 118)


def test_indented_math_line_and_short_tail_share_paragraph_space(tmp_path):
    token = "[[PD_MATH_intro_0]]"
    intro = block("intro", [55, 100, 300, 112], "The upper bound x is given")
    intro["formulas"] = [dict(token=token, text="x", bbox=[150, 100, 158, 110], baseline=108)]
    middle = block("middle", [40, 114, 300, 126], "by the following expression for")
    tail = block("tail", [40, 128, 126, 140], "each variable.")
    build(tmp_path, [intro, middle, tail], {"intro": "上限" + token, "middle": "を変数ごとに", "tail": "求める。"})
    with fitz.open(tmp_path / "out.pdf") as pdf:
        start, = pdf[0].search_for("上限")
        end, = pdf[0].search_for("求める")
        assert end.y0 == pytest.approx(start.y0)


def test_footnotes_and_captions_keep_their_own_smaller_size(tmp_path):
    body_text = "We study the behavior of an uncertain linear system and design a controller for it. " * 3
    blocks = [block("body", [40, 60, 360, 200], body_text),
              block("caption", [40, 220, 360, 240], "Fig. 2. Closed-loop trajectories.", size=8),
              block("note", [40, 420, 360, 440], "1 This work was supported by a grant.", size=7)]
    report, spans = build(tmp_path, blocks, {"body": japanese(120), "caption": "図2：閉ループの軌道。",
                                              "note": "本研究は助成を受けた。"})
    sizes = {text: round(size, 2) for text, size in spans}
    assert sizes["図2：閉ループの軌道。"] == 8
    assert sizes["本研究は助成を受けた。"] == 7
    assert report["note_blocks"] == ["caption", "note"]
    # Set in its own 7pt, a footnote is not reported as unreadable.
    assert report["readability_warnings"] == []


def test_note_and_caption_roles():
    note = block("n", [40, 420, 360, 440], "1 This work was supported by a grant.", size=7.5)
    assert text_style(note, 10, 500, footnote=True) == TextStyle("note", 7.5, TIGHT_LEADING)
    # Without the footnote judgment a short numbered line is taken for a heading, as before.
    heading_like = dict(note, text="1 Supported by a grant")
    assert text_style(heading_like, 10, 500).role == "section"
    assert text_style(heading_like, 10, 500, footnote=True).role == "note"
    # Never larger than the body size, never below 6pt.
    assert text_style(dict(note, font_size=12), 10, 500, footnote=True).size == 10
    assert text_style(dict(note, font_size=4), 10, 500, footnote=True).size == 6
    caption = block("c", [40, 200, 360, 220], "Fig. 3. The proposed method.")
    assert text_style(caption, 10, 500) == TextStyle("caption", 10, TIGHT_LEADING)
    assert text_style(dict(caption, text="TABLE II\nCOMPARISON OF METHODS"), 10, 500).role == "caption"
    # Headings keep their roles, which extraction (merge_wrapped_headings) relies on.
    assert text_style(dict(caption, text="TABLE I", font_size=18), 10, 500).role == "title"
    # Prose that merely starts with a figure label is body text unless it is set smaller.
    prose = dict(caption, text="Table 3 shows that the proposed method reduces the cost considerably.")
    assert text_style(prose, 10, 500).role == "body"
    assert text_style(dict(prose, text="Table 3 Results of the experiments", font_size=8.5), 10, 500) \
        == TextStyle("caption", 8.5, TIGHT_LEADING)
    # The point of a section-numbered figure is not the caption's punctuation.
    assert text_style(dict(prose, text="Figure 3.2 shows the closed-loop response of the system."), 10, 500).role == "body"
    assert text_style(dict(prose, text="Fig. 3.2: The closed-loop response."), 10, 500).role == "caption"
    # "Smaller type" is relative to the page's unrounded body size: in a paper set in 8pt,
    # 8pt prose starting with a label is body text although the typesetting rounds 8pt up to 8.8pt.
    small_paper = dict(prose, text="Table 3 lists the parameters of the experiments.", font_size=8)
    assert text_style(small_paper, 8.8, 500, source_body=8).role == "body"
    assert text_style(dict(small_paper, font_size=7), 8.8, 500, source_body=8).role == "caption"


def test_footnotes_are_judged_as_at_extraction():
    paragraph = "A body paragraph long enough to set the body type size of the page for this test. " * 2
    blocks = [block("left", [40, 60, 190, 300], paragraph), block("right", [210, 60, 360, 300], paragraph),
              block("note", [40, 400, 360, 420], "1 A footnote in small type.", size=8),
              block("low", [40, 440, 360, 460], paragraph)]
    assert footnote_ids(blocks, 500) == {"note"}
    ordered, _ = order_page(blocks, 400, 500)
    # Stored blocks carry the flags order_page set; the judgment does not change.
    assert footnote_ids(ordered, 500) == {"note"}
    assert next(b for b in ordered if b["id"] == "note")["reading_margin"]
    # References are marked after order_page; they still count for the body size.
    assert source_body_size(ordered) == source_body_size([dict(b, kind="reference") for b in ordered]) == 10


def test_readable_size_and_character_budget():
    assert readable_size(TextStyle("body", 10, 1.4)) == 8
    assert readable_size(TextStyle("footer", 8, 1.2)) == 6
    assert readable_size(TextStyle("note", 7, 1.25)) == 6
    assert readable_size(TextStyle("caption", 9, 1.25)) == pytest.approx(7.65)
    # 100pt × 50pt of text area at 10pt with leading 1.25: 40 characters, 36 with the 10% margin.
    assert character_budget(fitz.Rect(0, 0, 102, 52), 10, 1.25) == 36
    assert character_budget(fitz.Rect(0, 0, 102, 52), 10, 1.25, math_ems=6) == 30
    # Not one line at the readable size, or nothing left besides the math: no length would do.
    assert character_budget(fitz.Rect(0, 0, 102, 11), 8, 1.4) is None
    assert character_budget(fitz.Rect(0, 0, 102, 52), 10, 1.25, math_ems=36) is None


def test_overflow_warning_estimates_a_length_that_fits(tmp_path):
    blocks = fenced("body", [40, 100, 245, 155])
    report, _ = build(tmp_path, blocks, {"body": japanese(260)})
    [warning] = report["readability_warnings"]
    assert warning["block"] == "body" and warning["role"] == "body"
    assert warning["font_size"] < 8
    assert warning["chars"] == 260
    assert warning["source_blocks"] == ["body"]
    assert 0 < warning["char_budget"] < 260
    # A translation of the estimated length is typeset at a readable size.
    report, spans = build(tmp_path, blocks, {"body": japanese(warning["char_budget"])}, "budget.pdf")
    assert report["readability_warnings"] == []
    assert min(size for _, size in spans) >= 8


def test_a_box_too_small_for_any_readable_length_has_no_estimate(tmp_path):
    # Even the compact leading for short equation lead-ins cannot fit one readable line.
    blocks = fenced("b", [40, 100, 245, 108])
    blocks[1]["text"] = "where x is the state and u is the input of the system"
    report, _ = build(tmp_path, blocks, {"b": japanese(60)})
    [warning] = report["readability_warnings"]
    assert warning["char_budget"] is None and warning["chars"] == 60


def test_compact_leading_budget_fits_a_readable_short_equation_lead_in(tmp_path):
    blocks = fenced("b", [40, 100, 245, 111])
    blocks[1]["text"] = "where x is the state and u is the input of the system"
    report, _ = build(tmp_path, blocks, {"b": japanese(60)})
    [warning] = report["readability_warnings"]
    assert "b" in report["compact_blocks"]
    assert 0 < warning["char_budget"] < 60
    report, spans = build(tmp_path, blocks, {"b": japanese(warning["char_budget"])}, "budget.pdf")
    assert report["readability_warnings"] == []
    assert min(size for _, size in spans) >= 8


def test_a_warning_names_the_translation_block_of_a_continued_paragraph(tmp_path):
    first = block("first", [40, 60, 245, 90], "The paragraph starts in this column and continues", size=10)
    rest = block("rest", [40, 100, 245, 115], "in the next column with the rest of the sentence.", size=10)
    source = tmp_path / "source.pdf"
    with fitz.open() as pdf:
        pdf.new_page(width=400, height=500)
        pdf.save(source)
    document = dict(title="Flow", page_count=1, pages=[dict(number=1, width=400, height=500)],
                    blocks=[first, rest, block("wall", [40, 117, 245, 160])],
                    continuations=[dict(blocks=["first", "rest"])])
    report = build_translated_pdf(source, document, {"first": japanese(300) + "。" + japanese(300)},
                                  tmp_path / "out.pdf")
    warned = {w["block"]: w for w in report["readability_warnings"]}
    assert warned
    assert all(w["source_blocks"] == ["first"] for w in warned.values())
