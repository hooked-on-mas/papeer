"""OCR during extraction with stand-in engines: kept readings, cancelling, the page language and the lock,
and the connections' image input. No real AI, network or language data is used."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import sys
import threading
from unittest.mock import patch

import pymupdf as fitz
from PIL import Image
import pytest

from papeer.ai.settings import Settings
from papeer.layout import ocr_engines
from papeer.layout.ocr_engines import (OcrError, OcrLine, OcrOptions, OcrWord, VisionEngine, WindowsOcrEngine,
                                       download_tessdata)
from papeer.pdf import pdf_ocr
from papeer.pdf.pdf_engine import PDF_LOCK, OcrRun, extract_pdf
from papeer.pdf.pdf_ocr import OcrPage
from papeer.ai.backends import Cancelled, create_provider

FIXTURES = Path(__file__).parent / "fixtures" / "ocr"


class StandIn:
    """An OCR engine that reads every region as a line of fixed words, spanning the region."""
    name = "tesseract"

    def __init__(self, text: str = "Scanned words read by the stand-in engine"):
        self.text = text
        self.calls = 0
        self.entered = threading.Event()
        self.release: threading.Event | None = None

    def languages(self) -> set[str]:
        return {"en", "ja"}

    def recognize(self, image: Image.Image, lang: str) -> list[OcrLine]:
        self.calls += 1
        self.entered.set()
        if self.release is not None:
            self.release.wait(10)
        return [OcrLine((OcrWord((0, 0, image.width, min(image.height, 40)), self.text),))]


@pytest.fixture
def engine(monkeypatch):
    """The stand-in in place of Tesseract, and no system OCR."""
    stand_in = StandIn()
    monkeypatch.setattr(ocr_engines, "TesseractEngine", lambda directory, dpi, lock: stand_in)
    monkeypatch.setattr(WindowsOcrEngine, "languages", lambda self: set())
    monkeypatch.setattr(VisionEngine, "languages", lambda self: set())
    return stand_in


def ocr_run(cancel: threading.Event | None = None) -> OcrRun:
    options = OcrOptions(enabled=True, engine="tesseract", lang="en")
    return OcrRun(ocr_engines.EngineSet(options, PDF_LOCK, cancel=cancel))


def scan_pdf(folder: Path, pages: int = 1) -> Path:
    """A PDF whose pages are the image of a scanned two-column English page (and, after it, a page of text)."""
    image = Image.open(FIXTURES / "synth_en_2col.png").convert("L")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    path = folder / "scan.pdf"
    width, height = image.width * 72 / 300, image.height * 72 / 300  # Scanned at 300 dpi.
    with fitz.open() as document:
        page = document.new_page(width=width, height=height)
        page.insert_image(page.rect, stream=buffer.getvalue())
        for _ in range(pages - 1):
            page = document.new_page(width=width, height=height)
            page.insert_text((72, 100), "An ordinary page with a text layer, which needs no OCR at all. " * 3, fontsize=9)
        document.save(path)
    return path


# ---------------------------------------------------------------- language data

def _fake_data(monkeypatch, content: bytes) -> None:
    monkeypatch.setitem(ocr_engines.TESSDATA, "en", ("eng", len(content), hashlib.sha256(content).hexdigest()))


class _Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_a_cancelled_download_leaves_nothing_behind(tmp_path, monkeypatch):
    content = b"x" * 300_000
    _fake_data(monkeypatch, content)

    def stop(received, size):
        raise Cancelled("中止")

    with pytest.raises(Cancelled):
        download_tessdata("en", lambda url, size: True, tmp_path, opener=lambda url, timeout: _Response(content), progress=stop)
    assert list(tmp_path.iterdir()) == []


# ---------------------------------------------------------------- readings and extraction

def test_a_page_read_once_is_built_again_from_its_reading_without_any_engine(engine, tmp_path):
    source = scan_pdf(tmp_path, pages=2)
    run = ocr_run()
    first = extract_pdf(source, run=run)
    assert first["ocr_applied"] == [{"page": 1, "reason": "image", "engine": "tesseract", "lang": "en", "skew": 0.0}]
    assert run.read_now == [1] and set(run.readings) == {"1"} and engine.calls
    assert "Scanned words read by the stand-in engine" in first["pages"][0]["text"]

    calls = engine.calls
    again = OcrRun(saved=json.loads(json.dumps(run.readings)))  # As kept on disk.
    second = extract_pdf(source, run=again)
    assert engine.calls == calls
    # The first extraction is built from the reading as kept, so building it again gives the very same document.
    assert second == first
    assert again.readings == run.readings
    record = run.readings["1"]
    assert OcrPage.from_record(record).to_record() == record
    # Without its reading, the page stays 要OCR.
    assert extract_pdf(source, run=OcrRun())["ocr_pages"] == [{"page": 1, "reason": "image"}]
    # A reading of another format is not used.
    assert "ocr_applied" not in extract_pdf(source, run=OcrRun(saved={"1": {"version": 99}}))


def test_a_cancelled_reading_stops_between_regions(engine, tmp_path):
    cancel = threading.Event()
    cancel.set()
    with pytest.raises(Cancelled):
        extract_pdf(scan_pdf(tmp_path), run=ocr_run(cancel))
    assert engine.calls == 0


# ---------------------------------------------------------------- images to the CLIs

def test_the_cli_connections_get_the_images_and_keep_their_tools_off(tmp_path):
    seen = {}

    def popen(command, cwd=None, stdin=None, stdout=None, stderr=None, **kwargs):
        seen["command"] = command
        stdin.seek(0)
        seen["stdin"] = stdin.read()
        seen["files"] = {path.name: path.read_bytes() for path in Path(cwd).glob("*.png")}
        answer = json.dumps({"type": "result", "result": '{"texts": ["x"]}', "usage": {}}) + "\n"
        stdout.write(answer.encode())
        (Path(cwd) / "answer.txt").write_text('{"texts": ["x"]}', "utf-8")

        class Done:
            returncode = 0
            pid = 1

            def poll(self):
                return 0

            def wait(self, timeout=None):
                return 0
        return Done()

    png = b"\x89PNG fake"
    with patch("subprocess.Popen", popen), patch("shutil.which", lambda name: f"/bin/{name}"):
        create_provider(Settings(provider="claude"), threading.Event()).read_images("Read", [png], None)
        command = seen["command"]
        assert command[command.index("--input-format") + 1] == "stream-json" and command[command.index("--tools") + 1] == ""
        message = json.loads(seen["stdin"])
        blocks = message["message"]["content"]
        assert message["type"] == "user" and blocks[0]["type"] == "text" and blocks[1]["type"] == "image"
        assert blocks[1]["source"]["media_type"] == "image/png"

        create_provider(Settings(provider="codex"), threading.Event()).read_images("Read", [png, png], None)
        command = seen["command"]
        images = [command[i + 1] for i, part in enumerate(command) if part == "--image"]
        assert images == ["image-1.png", "image-2.png"]  # Named relative to the run's folder, its working folder.
        assert seen["files"]["image-1.png"] == png
        # --image takes the files up to the next option: one follows them.
        assert command[command.index(images[-1]) + 1].startswith("--")
        assert command[-1] == "-" and b"Read" in seen["stdin"]

    for provider in ("antigravity", "gemini"):
        with pytest.raises(ValueError, match="提供を終了"):
            create_provider(Settings(provider=provider), threading.Event()).read_images("Read", [png])


# ---------------------------------------------------------------- macOS Vision

def test_vision_reads_nothing_off_macos_and_tesseract_takes_over():
    if sys.platform == "darwin":
        pytest.skip("on macOS Vision may be there")
    assert VisionEngine().languages() == set()
    with pytest.raises(OcrError):
        VisionEngine().recognize(Image.new("L", (10, 10), 255), "en")


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Vision only on a Mac")
def test_vision_reads_an_english_page_on_macos():  # pragma: no cover - run on a Mac only
    engine = VisionEngine()
    if "en" not in engine.languages():
        pytest.skip("Vision (pyobjc) is not available")
    image = Image.open(FIXTURES / "synth_en_2col.png").convert("L")
    lines = engine.recognize(image.crop((0, 0, image.width, image.height // 4)), "en")
    assert lines and any(len(word.text) > 3 for line in lines for word in line.words)


# ---------------------------------------------------------------- review fixes

class Reader:
    """An engine that reads every image as the given text, one line per region, and counts its calls."""

    def __init__(self, name: str, texts: dict[str, str]):
        self.name, self.texts, self.calls = name, texts, []

    def languages(self) -> set[str]:
        return set(self.texts)

    def recognize(self, image: Image.Image, lang: str) -> list[OcrLine]:
        self.calls.append(lang)
        words = self.texts[lang].split()
        return [OcrLine(tuple(OcrWord((i * 10, 0, i * 10 + 9, 30), word) for i, word in enumerate(words)),
                        spaced=lang != "ja")]


# How Windows' Japanese recognizer read the first lines of an English scan (ResNet's page 2): 36% kana and kanji.
NOISE = ("D に 〃 夜 ・ れ に ″ ra 〃 et ル 0 お た 、 ゞ 尾 川 0 尾 ( 〃 加 ( Ⅲ ″ な ⅲ . We 〃 尾 、 に 〃 ー 4 尾 ⅵ イ ″ "
         "ar 〃 ⅲ g 第 れ 〃 肥 Ⅳ 0 欣 に 仏 ゞ e 〃 に 作 ⅲ ⅲ g 可 netW01 ・ ks ⅲ 襯 4 尾 Ⅷ 伝 ta 〃 行")
ENGLISH = "way networks have not demonstrated accuracy gains with extremely increased depth of over one hundred layers"
JAPANESE = "本研究では 観測 データ から 潜在 構造 を 推定 する 手法 を 提案 し その 有効性 を 実験 により 確かめる"


def _layout():
    from papeer.layout.ocr_regions import segment_page
    return segment_page(Image.open(FIXTURES / "synth_en_2col.png").convert("L"), 300)


def _engines(ja: str, en: str):
    return ocr_engines.EngineSet(OcrOptions(enabled=True), engines={
        "windows": Reader("windows", {"ja": ja}), "tesseract": Reader("tesseract", {"en": en})})


def test_an_english_scan_read_as_kana_by_the_japanese_recognizer_stays_english():
    layout = _layout()
    with patch.object(sys, "platform", "win32"):
        for document_lang in ("en", None):
            assert pdf_ocr._probe_language(layout, _engines(NOISE, ENGLISH), document_lang) == "en", document_lang
        # Without an English engine to compare with, the share alone decides: still English.
        engines = ocr_engines.EngineSet(OcrOptions(enabled=True), engines={"windows": Reader("windows", {"ja": NOISE}),
                                                                            "tesseract": Reader("tesseract", {"ja": NOISE})})
        assert pdf_ocr._probe_language(layout, engines, "en") == "en"
        # Japanese read as Japanese stays Japanese, also in a document whose other pages are English.
        assert pdf_ocr._probe_language(layout, _engines(JAPANESE, "iii Ar rn ii ftv Ji oo"), "en") == "ja"
        # In between (a Japanese line full of English terms), an English reading decides.
        mixed = "深層学習の手法 ResNet と VGG を比べる"  # 57% kana and kanji
        assert pdf_ocr._probe_language(layout, _engines(mixed, ENGLISH)) == "en"
        assert pdf_ocr._probe_language(layout, _engines(mixed, "iii Ar rn ii")) == "ja"


def test_reading_a_page_holds_no_pdf_lock(engine, tmp_path):
    held = []

    def recognize(image, lang):
        # Another thread (the UI rendering a page) can take the lock while the page is being read.
        free = []

        def take():
            if PDF_LOCK.acquire(timeout=1):
                PDF_LOCK.release()
                free.append(True)

        thread = threading.Thread(target=take)
        thread.start()
        thread.join()
        held.append(not free)
        return [OcrLine((OcrWord((0, 0, image.width, 30), "Words of the page read without the lock"),))]

    engine.recognize = recognize
    document = extract_pdf(scan_pdf(tmp_path), run=ocr_run())
    assert document["ocr_applied"] and held and not any(held)
