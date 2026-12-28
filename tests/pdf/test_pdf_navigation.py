import pymupdf as fitz

from papeer.pdf.pdf_navigation import restore_navigation
from papeer.pdf.pdf_typography import font_subsets


def _translated_page(page, text):
    writer = fitz.TextWriter(page.rect)
    writer.append((45, 155), text, font=fitz.Font(fontbuffer=font_subsets(text)[0][0]), fontsize=10)
    writer.write_text(page)


def _source_document():
    with fitz.open() as src:
        for _ in range(4):
            src.new_page(width=500, height=600)
        page = src[0]
        page.insert_text((40, 90), "Compare Fig. 2 and (2) with [2].")
        for index, rect in enumerate(page.search_for("2"), 1):
            page.insert_link({"kind": fitz.LINK_GOTO, "page": index, "to": fitz.Point(0, 120), "from": rect})
        src.set_toc([[1, "Analysis", 1], [2, "Other results", 2], [1, "References", 4]])
        # Named destinations use PDF coordinates, unlike explicit GoTo links.
        second = src.page_xref(1)
        src.xref_set_key(src.pdf_catalog(), "Names",
                         f"<< /Dests << /Names [(picture) [{second} 0 R /XYZ 0 500 0]] >> >>")
        src.xref_set_key(src.get_toc(False)[1][3]["xref"], "A", "<< /S /GoTo /D (picture) >>")
        page = src.reload_page(page)
        src.xref_set_key(page.get_links()[0]["xref"], "A", "<< /S /GoTo /D (picture) >>")
        return fitz.open(stream=src.tobytes(), filetype="pdf")


def test_outline_can_display_acronym_set_in_math_font():
    token = "[[PD_MATH_p1b1_0]]"
    block = dict(page=1, id="a", text="1.1. A constrained MPC model\nMethods",
                 formulas=[dict(token=token, text="MPC")])
    with _source_document() as src, fitz.open(stream=src.tobytes(), filetype="pdf") as out:
        out.set_toc([[1, "A constrained MPC model", 1]])
        restore_navigation(src, out, [block], {"a": f"1.1. 制約付き{token}モデル\n手法"}, {1, 2, 3, 4})
        assert out.get_toc()[0][1] == "1.1. 制約付きMPCモデル"


def test_translated_outline_and_links_use_original_destinations_in_new_word_order():
    blocks = [dict(id="a", page=1, text="1. Analysis\nCompare Fig. 2 and (2) with [2]."),
              dict(id="b", page=2, text="Other results"),
              dict(id="r", page=4, text="References")]
    translations = {"a": "1. 解析\n文献[2]と式（2）、図2を比較する。", "b": "他の結果"}
    with _source_document() as src, fitz.open(stream=src.tobytes(), filetype="pdf") as out:
        page = out[0]
        page.add_redact_annot(fitz.Rect(30, 70, 350, 110))
        page.apply_redactions()
        _translated_page(page, translations["a"].splitlines()[1])
        page.insert_link({"kind": fitz.LINK_URI, "uri": "https://example.org/",
                          "from": fitz.Rect(35, 180, 180, 195)})
        restore_navigation(src, out, blocks, translations, {1, 2, 3, 4})
        with fitz.open(stream=out.tobytes(), filetype="pdf") as result:
            assert result.get_toc() == [[1, "1. 解析", 1], [2, "他の結果", 2], [1, "参考文献", 4]]
            assert result.get_toc(False)[1][3]["nameddest"] == "picture"
            links = result[0].get_links()
            assert len(links) == 4
            assert any(link.get("uri") == "https://example.org/" for link in links)
            jumps = sorted((link for link in links if link["kind"] == fitz.LINK_GOTO),
                           key=lambda item: item["from"].x0)
            assert [(link["page"], link["to"].y) for link in jumps] == [(3, 120), (2, 120), (1, 100)]
            assert all(link["from"].y0 > 135 for link in jumps)


def test_omitted_and_rotated_destinations_are_not_replaced_by_neighbouring_pages():
    with _source_document() as src, fitz.open() as out:
        for _ in range(3):
            out.new_page(width=500, height=600)
        out[2].set_rotation(90)
        _translated_page(out[0], "文献[2]と式（2）、図2を比較する。")
        restore_navigation(src, out, [dict(id="a", page=1, text="See (2)")], {"a": "本文"}, {1, 3, 4})
        with fitz.open(stream=out.tobytes(), filetype="pdf") as result:
            assert [link["page"] for link in result[0].get_links()] == [1]


def test_untranslated_pages_and_ambiguous_bookmarks_keep_their_titles():
    with _source_document() as src, fitz.open(stream=src.tobytes(), filetype="pdf") as out:
        blocks = [dict(id="a", page=1, text="Analysis"), dict(id="b", page=1, text="Analysis"),
                  dict(id="c", page=2, text="Other results")]
        restore_navigation(src, out, blocks, {"a": "解析", "b": "分析", "c": "別の結果"}, {1, 2, 3, 4}, {1})
        assert out.get_toc() == src.get_toc()
        assert len(out[0].get_links()) == len(src[0].get_links())


def test_protected_algorithm_restores_missing_links_without_duplicating_surviving_ones():
    with _source_document() as src, fitz.open(stream=src.tobytes(), filetype="pdf") as out:
        page = out[0]
        page.delete_link(page.get_links()[1])
        out.reload_page(page)
        blocks = [dict(id="header", page=1, text="Analysis"),
                  dict(id="steps", page=1, text="Compare", kind="algorithm", bbox=[35, 60, 250, 110])]
        restore_navigation(src, out, blocks, {"header": "解析"}, {1, 2, 3, 4})
        with fitz.open(stream=out.tobytes(), filetype="pdf") as result:
            assert sorted(link["page"] for link in result[0].get_links()) == [1, 2, 3]
