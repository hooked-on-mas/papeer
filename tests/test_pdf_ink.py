from __future__ import annotations

import io
import json
import math
import threading

from _summary_responses import clean_summary_response

from fastapi.testclient import TestClient
from PIL import Image
import pymupdf as fitz
import pytest

from papeer.core.paths import PaperFiles
from papeer.core.service import PaperService
from papeer.core.storage import Library
from papeer.pdf.pdf_ink import annotated_pdf
from papeer.pdf.pdf_viewer import page_png
from sidecar.app import app


def stroke(identity="stroke-1", **kwargs):
    return {"id": identity, "color": "#dc2626", "width": 0.006,
            "points": [[0.2, 0.3], [0.7, 0.3], [0.7, 0.5]], **kwargs}


@pytest.fixture
def ink_env(tmp_path, monkeypatch):
    monkeypatch.setenv("PAPEER_DATA_DIR", str(tmp_path / "library"))
    monkeypatch.setenv("PAPEER_DEV_NO_AUTH", "1")
    source = tmp_path / "sample.pdf"
    with fitz.open() as pdf:
        for _ in range(2):
            pdf.new_page(width=400, height=600).insert_text((40, 40), "Original paper")
        pdf.save(source)
    lib = Library(tmp_path / "library")
    identity, _ = lib.import_pdf(source)
    return TestClient(app), lib, identity


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_export_renders_same_coordinates_on_rotated_cropped_pages(ink_env, tmp_path, rotation):
    _, lib, identity = ink_env
    source = tmp_path / f"crop-{rotation}.pdf"
    with fitz.open() as pdf:
        page = pdf.new_page(width=500, height=700)
        page.set_cropbox(fitz.Rect(50, 50, 450, 650))
        page.set_rotation(rotation)
        pdf.save(source)
    before = source.read_bytes()
    lib.save_ink(identity, "original", 1, [stroke(), stroke("dot", points=[[0.5, 0.7]])])
    result = tmp_path / f"ink-{rotation}.pdf"
    result.write_bytes(annotated_pdf(source, lib.ink_by_page(identity, "original")))
    assert source.read_bytes() == before
    png = page_png(result, 0, 800)
    assert png
    image = Image.open(io.BytesIO(png)).convert("RGB")
    for x, y in [(0.3, 0.3), (0.7, 0.4), (0.5, 0.7)]:
        red, green, blue = image.getpixel((round(x * image.width), round(y * image.height)))
        assert red > 180 and green < 90 and blue < 90
    # The open polyline must not be closed into a triangle.
    assert min(image.getpixel((round(0.45 * image.width), round(0.4 * image.height)))) > 240


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_export_paints_highlights_under_the_ink_where_the_reader_showed_them(ink_env, tmp_path, rotation):
    _, lib, identity = ink_env
    source = tmp_path / f"highlight-{rotation}.pdf"
    with fitz.open() as pdf:
        page = pdf.new_page(width=500, height=700)
        page.set_cropbox(fitz.Rect(50, 50, 450, 650))
        page.set_rotation(rotation)
        pdf.save(source)
    lib.add_bookmark(identity, 1, "original", "passage", "", kind="highlight", color="blue", rects=[[.1, .6, .4, .1]])
    lib.save_ink(identity, "original", 1, [stroke()])
    result = tmp_path / f"highlighted-{rotation}.pdf"
    result.write_bytes(annotated_pdf(source, lib.ink_by_page(identity, "original"), lib.highlights_by_page(identity, "original")))
    image = Image.open(io.BytesIO(page_png(result, 0, 800))).convert("RGB")
    at = lambda x, y: image.getpixel((round(x * image.width), round(y * image.height)))
    # Translucent blue inside the rectangle, white paper around it, the ink as before.
    red, green, blue = at(.3, .65)
    assert blue > 230 and red < 225 and blue - red > 25
    assert min(at(.3, .75)) > 240 and min(at(.6, .65)) > 240
    red, green, blue = at(.3, .3)
    assert red > 180 and green < 90 and blue < 90


def test_ink_is_in_library_backup(ink_env, tmp_path):
    from papeer.core.reading_tools import create_backup, restore_backup
    _, lib, identity = ink_env
    lib.save_ink(identity, "original", 1, [stroke()])
    archive = tmp_path / "backup.zip"
    create_backup(lib, archive)
    lib.save_ink(identity, "original", 1, [])
    restore_backup(lib, archive)
    assert Library(lib.root).ink(identity, "original", 1) == [stroke()]


@pytest.mark.parametrize("page_rotation", [0, 90, 180, 270])
def test_export_japanese_text_rotated_box_and_transparent_highlighter(ink_env, tmp_path, page_rotation):
    _, lib, identity = ink_env
    source = tmp_path / "text-source.pdf"
    with fitz.open() as pdf:
        page = pdf.new_page(width=500, height=700)
        page.set_cropbox(fitz.Rect(20, 30, 480, 660))
        page.set_rotation(page_rotation)
        width, height = page.rect.width, page.rect.height
        pdf.save(source)
    angle, ratio = math.pi / 6, height / width
    points = [[0.25, 0.3], [0.65, 0.3], [0.65, 0.42], [0.25, 0.42]]
    rotated = [[0.25 + (x - 0.25) * math.cos(angle) - (y - 0.3) * ratio * math.sin(angle),
                0.3 + (x - 0.25) * math.sin(angle) / ratio + (y - 0.3) * math.cos(angle)] for x, y in points]
    lib.save_ink(identity, "original", 1, [
        stroke("highlight", kind="highlighter", width=0.04, color="#facc15", points=[[0.1, 0.8], [0.8, 0.8]]),
        stroke("text", kind="text", text="日本語の注釈\nTest 123", color="#dc2626", points=rotated),
    ])
    output = tmp_path / "annotated-text.pdf"
    output.write_bytes(annotated_pdf(source, lib.ink_by_page(identity, "original")))
    with fitz.open(output) as pdf:
        assert "日本語の注釈" in pdf[0].get_text()
        assert "Test 123" in pdf[0].get_text()
        assert pdf[0].rotation == page_rotation
    image = Image.open(io.BytesIO(page_png(output, 0, 800))).convert("RGB")
    red, green, blue = image.getpixel((int(image.width * 0.4), int(image.height * 0.8)))
    assert red > 240 and green > 220 and 150 < blue < 210  # 30% opacity on white
    # Every red text pixel remains inside the expected transformed text box (with font overshoot tolerance).
    red_pixels = [(i % image.width / image.width, i // image.width / image.height)
                  for i, (r, g, b) in enumerate(image.get_flattened_data()) if r > 130 and g < 100 and b < 100]
    assert len(red_pixels) > 100
    assert min(x for x, _ in red_pixels) >= min(x for x, _ in rotated) - 0.015
    assert max(x for x, _ in red_pixels) <= max(x for x, _ in rotated) + 0.015
    assert min(y for _, y in red_pixels) >= min(y for _, y in rotated) - 0.015
    assert max(y for _, y in red_pixels) <= max(y for _, y in rotated) + 0.015


class SummaryProvider:
    def __init__(self, fail=False):
        self.fail = fail

    def generate(self, instruction, data, schema=None):
        if self.fail:
            raise RuntimeError("summary failed")
        if schema:
            return clean_summary_response(data)
        return "# サマリー\n\n" + data.split("\n\n## Available images")[0]


def test_locked_old_summary_figure_does_not_fail_the_summary(ink_env, monkeypatch):
    from pathlib import Path

    _, lib, identity = ink_env
    files = PaperFiles(lib.folder(identity))
    files.media.mkdir()
    stale = files.media / "p9i1.png"
    stale.write_bytes(b"old figure")
    unlink = Path.unlink

    def locked(path, *args, **kwargs):
        if path == stale:
            raise PermissionError("in use by another process")
        return unlink(path, *args, **kwargs)

    class MeteredProvider(SummaryProvider):
        def usage_report(self):
            return {"input_tokens": 10}

    monkeypatch.setattr(Path, "unlink", locked)
    PaperService(lib, MeteredProvider(), threading.Event()).article(identity)
    assert files.article_md.is_file() and stale.is_file()
    assert json.loads(files.article_usage.read_text("utf-8")) == {"input_tokens": 10}
    monkeypatch.setattr(Path, "unlink", unlink)
    PaperService(lib, SummaryProvider(), threading.Event()).article(identity)
    assert not stale.exists(), "the leftover goes with the next successful summary"


def test_ink_page_capture_and_export_rules_without_the_routes(ink_env, tmp_path):
    from papeer.core import ink
    from papeer.core.errors import Invalid, NotFound

    _, lib, identity = ink_env
    folder = lib.folder(identity)
    assert ink.check_page(lib, identity, "original", 2) == (PaperFiles(folder).original_pdf, 1)
    for side, page in (("original", 0), ("original", 3), ("translated", 1)):
        with pytest.raises(Invalid):
            ink.check_page(lib, identity, side, page)
    with pytest.raises(NotFound):
        ink.check_page(lib, "0" * 32, "original", 1)
    # Library.paper_folder, which the routes use too: NotFound also for an ID that is not one.
    assert lib.paper_folder(identity) == folder
    for unknown in ("0" * 32, "../papers", ""):
        with pytest.raises(NotFound, match="論文が見つかりません"):
            lib.paper_folder(unknown)

    lib.save_ink(identity, "original", 1, [stroke()])
    saved = ink.save_capture(lib, identity, "original", 1, (0.1, 0.1, 0.5, 0.5), include_ink=True)
    assert (saved["page"], saved["side"]) == (1, "original")
    assert (folder / saved["file"]).read_bytes().startswith(b"\x89PNG")

    data, written = ink.export_annotated(lib, identity, "original", None)
    assert written is None and data.startswith(b"%PDF")
    target = tmp_path / "exports" / "annotated.PDF"
    data, written = ink.export_annotated(lib, identity, "original", str(target))
    assert written == target.resolve() and target.read_bytes() == data
    for refused in (lib.root / "annotated.pdf", tmp_path / "annotated.png"):
        with pytest.raises(Invalid, match="ライブラリの外"):
            ink.export_annotated(lib, identity, "original", str(refused))
    with pytest.raises(Invalid, match="保存するPDF"):
        ink.export_annotated(lib, identity, "translated", None)
    assert not (lib.root / "annotated.pdf").exists()
