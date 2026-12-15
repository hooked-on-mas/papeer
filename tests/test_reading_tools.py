from __future__ import annotations
from tests._memos import read_memo, set_memo

import json
from pathlib import Path
import sys
import threading
import zipfile

import pymupdf as fitz
import pytest

from papeer.core.config import Settings
from papeer.core.exports import interleaved_cache
from papeer.core.paths import PaperFiles
from papeer.core.reading_tools import create_backup, draft_revision, restore_backup, library_search, translation_paragraphs
from papeer.core.terminology import effective_glossary, validate_revision, global_glossary, save_global_glossary
from papeer.core.service import PaperService
from papeer.core.storage import Library
from _legacy_library import mark_unversioned
from papeer.layout.math_layout import MATH_TOKEN

FIXTURE = Path(__file__).parent / "fixtures/sample.pdf"


def candidate(source, target):
    return {"source": source, "target": target, "reason": "この文脈での用語の意味を確認", "reusable": True,
            "needs_confirmation": True, "priority": 2}


def pairs(terms):
    return [{"source": t["source"], "target": t["target"]} for t in terms]


class FakeProvider:
    def __init__(self, settings=None, cancel=None):
        self.settings = settings or Settings(translation_concurrency=1)
        self.calls = []

    def generate(self, instruction, data, schema=None):
        self.calls.append((instruction, json.loads(data)))
        units = json.loads(data)
        if isinstance(units, dict) and "blocks" in units:  # The first request of a batch.
            units = units["blocks"]
        if schema and "current" in units:
            return json.dumps({"text": "修正した日本語。" + " ".join(MATH_TOKEN.findall(units["source"]))})
        if schema:
            if isinstance(units, dict):
                units = units["texts"]
            return json.dumps({"translations": [{"id": u["id"], "text": "日本語訳。" + " ".join(MATH_TOKEN.findall(u["text"]))} for u in units]})
        return "回答。"


@pytest.fixture
def library(tmp_path):
    lib = Library(tmp_path / "data")
    identity, _ = lib.import_pdf(FIXTURE, "制御 / 読書会")
    return lib, identity


def test_tags_read_status_and_old_database_migration(library):
    lib, identity = library
    with lib.connection() as db:
        db.execute("ALTER TABLE papers DROP COLUMN tags")
        db.execute("ALTER TABLE papers DROP COLUMN read_status")
        mark_unversioned(db)  # as saved by a version before schema versioning
    lib = Library(lib.root)
    assert lib.paper(identity)["read_status"] == "未読"
    lib.update(identity, tags=[" 実装したい ", "研究/制御", "実装したい"], read_status="読書中")
    reopened = Library(lib.root)
    assert reopened.paper(identity)["tags"] == ["実装したい", "研究/制御"]
    assert reopened.papers("研究/制御")[0]["id"] == identity
    with pytest.raises(ValueError):
        lib.update(identity, read_status="不明")


def test_legacy_glossaries_migrate_once_and_survive_folder_deletion(library):
    lib, identity = library
    with lib.connection() as db:
        db.executemany("INSERT INTO collection_glossaries VALUES(?,?)", [
            ("制御", json.dumps([{"source": "control", "target": "制御"}, {"source": "delay", "target": "遅延"}])),
            ("制御 / 読書会", json.dumps([{"source": "Control", "target": "制御方式"}]))])
    (lib.folder(identity) / "glossary.json").write_text(json.dumps([{"source": "delay", "target": "むだ時間"}]))
    assert {t["source"].lower(): t["target"] for t in effective_glossary(lib, identity)} == {"control": "制御方式", "delay": "むだ時間"}
    lib.rename_collection("制御", "工学")
    assert len(effective_glossary(lib, identity)) == 2
    lib.delete_collection("工学")
    assert len(effective_glossary(lib, identity)) == 2
    save_global_glossary(lib.root, [])
    assert effective_glossary(Library(lib.root), identity) == []
    assert (lib.folder(identity) / "glossary.json").is_file()


def test_search_translation_note_and_literal_query(library):
    lib, identity = library
    set_memo(lib, identity, note="次の実験で検証したい。", tags=["検証"])
    (lib.folder(identity) / "translation.md").write_text("# 翻訳\n\n## p.1 / b1\n\nむだ時間を考慮します。", encoding="utf-8")
    assert library_search(lib, "むだ時間")["results"][0]["side"] == "translated"
    assert [hit["side"] for hit in library_search(lib, "検証")["results"]] == ["metadata"]
    assert library_search(lib, "次の実験")["results"] == []
    assert library_search(lib, "%' OR 1=1 --")["results"] == []


def test_revision_reuses_other_translations_and_updates_exports(library):
    lib, identity = library
    provider = FakeProvider()
    service = PaperService(lib, provider, threading.Event())
    service.translate(identity)
    paragraphs = translation_paragraphs(lib, identity)
    paragraph = paragraphs[0]
    calls = len(provider.calls)
    edited = "変更した日本語の段落。" + " ".join(MATH_TOKEN.findall(paragraph["source"]))
    service.translate(identity, set(paragraph["pages"]), replacements={paragraph["id"]: edited})
    assert len(provider.calls) == calls
    assert next(p for p in translation_paragraphs(lib, identity) if p["id"] == paragraph["id"])["text"] == edited
    assert "変更した日本語の段落" in (lib.folder(identity) / "translation.md").read_text("utf-8")
    with fitz.open(lib.folder(identity) / "translated.pdf") as pdf:
        assert "変更した日本語" in "".join(p.get_text() for p in pdf)
    # The paired PDF is built from the revised translation, not from a copy made before it.
    with fitz.open(interleaved_cache(PaperFiles(lib.folder(identity)))) as pdf:
        assert "変更した日本語" in "".join(p.get_text() for p in pdf)
    # Undoing reads the page records of the cache, not the page previews removed after each run.
    assert list((lib.folder(identity) / "translation-pages").rglob("*.pdf")) == []
    service.translate(identity, set(paragraph["pages"]), replacements={paragraph["id"]: paragraph["text"]})
    assert len(provider.calls) == calls
    assert next(p for p in translation_paragraphs(lib, identity) if p["id"] == paragraph["id"])["text"] == paragraph["text"]


def test_glossary_changes_only_retranslate_affected_pages(tmp_path):
    source = tmp_path / "two.pdf"
    with fitz.open() as pdf:
        for text in ["Unique terminology alpha paragraph.", "Another independent beta paragraph."]:
            page = pdf.new_page()
            page.insert_text((72, 72), text)
        pdf.save(source)
    lib = Library(tmp_path / "library")
    identity, _ = lib.import_pdf(source)
    provider = FakeProvider()
    service = PaperService(lib, provider, threading.Event())
    service.translate(identity)
    provider.calls.clear()
    save_global_glossary(lib.root, [{"source": "alpha", "target": "アルファ"}])
    report = service.translate(identity)
    assert report["already_translated_pages"] == [2]
    sent = [unit["text"] for _, values in provider.calls for unit in values.get("texts", values.get("blocks", []))]
    assert all("beta" not in text for text in sent)


def test_revision_preserves_math_token_multiplicity():
    token = "[[PD_MATH_b1_0]]"
    assert MATH_TOKEN.findall(token)
    with pytest.raises(ValueError):
        validate_revision("Source " + token, "訳文")
    with pytest.raises(ValueError):
        validate_revision(token, token + token)
    assert validate_revision(token, "訳文 " + token)


def test_backup_restore_keeps_current_data_and_rejects_bad_archive(library, tmp_path):
    lib, identity = library
    set_memo(lib, identity, tags=["日本語"], read_status="読了", note="バックアップ時のメモ")
    with lib.connection() as db:
        db.execute("INSERT INTO note_templates VALUES('自分用', '## 結果')")
    backup = tmp_path / "snapshot.zip"
    create_backup(lib, backup)
    set_memo(lib, identity, note="新しいメモ")
    previous = restore_backup(lib, backup)
    assert read_memo(Library(lib.root), identity) == "バックアップ時のメモ"
    assert read_memo(Library(previous), identity) == "新しいメモ"
    assert Library(lib.root).paper(identity)["tags"] == ["日本語"]
    invalid = tmp_path / "bad.zip"
    with zipfile.ZipFile(invalid, "w") as archive:
        archive.writestr("../outside.txt", "invalid")
    with pytest.raises(ValueError):
        restore_backup(Library(lib.root), invalid)
    assert not (tmp_path / "outside.txt").exists()
    assert read_memo(Library(lib.root), identity) == "バックアップ時のメモ"
    assert not list(tmp_path.glob("data-restore-*"))


def test_shorter_revision_draft_asks_for_the_estimated_length(library):
    lib, identity = library
    provider = FakeProvider()
    paragraph = {"source": "A long source paragraph.", "text": "長い訳文です。"}
    assert draft_revision(lib, identity, paragraph, "簡潔にしてください。", provider, threading.Event(), 120) == "修正した日本語。"
    instruction, payload = provider.calls[-1]
    assert payload["max_characters"] == 120
    assert "簡潔にしてください。" in instruction and "about 120 characters" in instruction
    draft_revision(lib, identity, paragraph, "自然な日本語にしてください。", provider, threading.Event())
    instruction, payload = provider.calls[-1]
    assert "max_characters" not in payload and "characters" not in instruction


@pytest.mark.parametrize("name", ["/outside.txt", "papers/../outside.txt", "C:/outside.txt", "papers\\outside.txt", "CON.txt", "papers/test. /file"])
def test_restore_rejects_windows_unsafe_paths(library, tmp_path, name):
    lib, identity = library
    invalid = tmp_path / "unsafe.zip"
    with zipfile.ZipFile(invalid, "w") as archive:
        archive.writestr(name.replace("\\", "/"), "invalid")
    if "\\" in name:
        invalid.write_bytes(invalid.read_bytes().replace(name.replace("\\", "/").encode(), name.encode()))
    with pytest.raises(ValueError):
        restore_backup(lib, invalid)
    assert lib.paper(identity)["id"] == identity


def test_ai_glossary_failure_and_cancel_leave_dictionary_untouched(library):
    from papeer.core.reading_tools import draft_glossary
    from papeer.providers import Cancelled
    lib, identity = library
    path = lib.folder(identity) / "glossary.json"
    path.write_text("[]", encoding="utf-8")

    class InvalidProvider:
        def generate(self, *args):
            return '{"terms": [{"source": 123, "target": "invalid"}]}'

    with pytest.raises(ValueError, match="有効な翻訳対応表"):
        draft_glossary(lib, identity, InvalidProvider(), threading.Event(), lambda _: None, [])
    cancel = threading.Event()
    cancel.set()
    with pytest.raises(Cancelled):
        draft_glossary(lib, identity, InvalidProvider(), cancel, lambda _: None, [])
    assert path.read_text("utf-8") == "[]"


def test_global_glossary_survives_backup_restore(library, tmp_path):
    lib, _ = library
    terms = [{"source": "control", "target": "制御"}]
    save_global_glossary(lib.root, terms)
    backup = tmp_path / "global.zip"
    create_backup(lib, backup)
    save_global_glossary(lib.root, [])
    restore_backup(lib, backup)
    assert global_glossary(lib.root) == terms


def test_glossary_draft_can_extend_large_global_dictionary(library):
    from papeer.core.reading_tools import draft_glossary
    lib, identity = library
    terms = [{"source": f"unrelated {i}", "target": f"訳語 {i}"} for i in range(250)]
    terms.append({"source": "control", "target": "制御"})
    save_global_glossary(lib.root, terms)
    with lib.connection() as db:
        db.execute("UPDATE pages SET text=? WHERE paper_id=?", ("control and tracking error", identity))

    class DraftProvider:
        def generate(self, instruction, data, schema):
            assert json.loads(data)["existing_terms"] == [{"source": "control", "target": "制御"}]
            return json.dumps({"terms": [candidate("CONTROL", "変更しない"), candidate("tracking error", "追従誤差")]})

    result = draft_glossary(lib, identity, DraftProvider(), threading.Event(), lambda _: None, terms)
    assert pairs(result["terms"]) == [{"source": "tracking error", "target": "追従誤差"}]
    assert global_glossary(lib.root) == terms


def test_backup_is_never_written_inside_the_library(library):
    lib, _ = library
    # Windows: also through the long-path prefix.
    long_form = Path("\\\\?\\" + str(lib.root.resolve()))
    windows_forms = [long_form / "backup.zip"] if sys.platform == "win32" else []
    for inside in (lib.root / "backup.zip", lib.root / "papers" / "backup.zip", *windows_forms):
        with pytest.raises(ValueError, match="データ保存フォルダーの外"):
            create_backup(lib, inside)
    assert not list(lib.root.rglob("backup.zip"))


def test_choices_templates_and_revisions_without_the_routes(library):
    from papeer.core import reading_tools as tools
    from papeer.core.errors import Conflict, Invalid, NotFound

    lib, identity = library
    lib.update(identity, tags=["制御", "Beta"])
    lib.add_tag_choice("paper", "alpha")
    assert tools.all_tags(lib) == ["alpha", "Beta", "制御"]
    assert tools.choice_name("paper", "  読了 ") == "読了"
    assert tools.choice_name("paper", "x" * 41) == "x" * 41
    for kind, value in (("status", "  "), ("sticky", "x" * 41)):
        with pytest.raises(Invalid):
            tools.choice_name(kind, value)
    tools.add_choice(lib, "status", "精読中")
    tools.add_choice(lib, "sticky", "要再読")
    assert lib.reading_statuses()[-1] == "精読中" and lib.tag_choices("sticky")[-1] == "要再読"

    assert tools.note_templates(lib) == [{"name": "読書メモ", "content": tools.DEFAULT_TEMPLATE, "builtin": True}]
    assert tools.template_name(" 実験メモ ", "## 条件") == "実験メモ"
    for name, content in (("読書メモ", "本文"), (" ", "本文"), ("実験メモ", "  ")):
        with pytest.raises(Invalid):
            tools.template_name(name, content)
    lib.save_note_template("実験メモ", "## 条件")
    assert tools.note_templates(lib)[1:] == [{"name": "実験メモ", "content": "## 条件", "builtin": False}]

    provider = FakeProvider()
    PaperService(lib, provider, threading.Event()).translate(identity)
    paragraph = translation_paragraphs(lib, identity)[0]
    with pytest.raises(NotFound):
        tools.find_paragraph(lib, "0" * 32, paragraph["id"])
    with pytest.raises(Invalid):
        tools.find_paragraph(lib, identity, "missing")
    with pytest.raises(Conflict):
        tools.find_paragraph(lib, identity, paragraph["id"], "別の画面で変えた訳文")
    assert tools.find_paragraph(lib, identity, paragraph["id"], paragraph["text"]) == paragraph

    edited = validate_revision(paragraph["source"], "採用した日本語の段落。" + " ".join(MATH_TOKEN.findall(paragraph["source"])))
    calls = len(provider.calls)
    result = tools.adopt_revision(lib, identity, paragraph["id"], edited, provider, threading.Event(),
                                  lambda _: None, lambda *_: None, paragraph["text"])
    assert not result.get("skipped_pages") and len(provider.calls) == calls
    assert tools.find_paragraph(lib, identity, paragraph["id"])["text"] == edited
    history = tools.revision_history(lib.folder(identity))
    assert [(item["unit_id"], item["before"], item["after"]) for item in history] == [(paragraph["id"], paragraph["text"], edited)]
    # Adopting over the text the user no longer sees is refused, and nothing is recorded.
    with pytest.raises(Conflict):
        tools.adopt_revision(lib, identity, paragraph["id"], edited, provider, threading.Event(),
                             lambda _: None, lambda *_: None, paragraph["text"])
    assert len(tools.revision_history(lib.folder(identity))) == 1


def test_glossary_draft_may_suggest_a_source_that_another_domain_has_and_revisions_send_matching_terms(library):
    from papeer.core.reading_tools import draft_glossary
    from papeer.core.terminology import save_paper_domains
    lib, identity = library
    with lib.connection() as db:
        db.execute("UPDATE pages SET text=? WHERE paper_id=?", ("The cell grows. Control is used.", identity))
    save_global_glossary(lib.root, [{"source": "cell", "target": "セル", "domain": "電池"}, {"source": "control", "target": "制御"}])
    save_paper_domains(lib.root, identity, [], None, "user", ["電池"])
    sent = []

    class Provider:
        def generate(self, instruction, data, schema):
            sent.append(json.loads(data))
            return json.dumps({"terms": [candidate("cell", "細胞"), candidate("control", "操作")]})

    result = draft_glossary(lib, identity, Provider(), threading.Event(), lambda _: None, [])
    assert pairs(result["terms"]) == [{"source": "cell", "target": "細胞"}]
    assert sent[0]["existing_terms"] == [{"source": "control", "target": "制御"}]
    # An unsaved term of an unchosen domain is not known either.
    result = draft_glossary(lib, identity, Provider(), threading.Event(), lambda _: None,
                            [{"source": "cell", "target": "セル", "domain": "電池"}])
    assert pairs(result["terms"]) == [{"source": "cell", "target": "細胞"}]

    class Revision:
        def generate(self, instruction, data, schema):
            sent.append(json.loads(data))
            return json.dumps({"text": "訳"})

    save_paper_domains(lib.root, identity, [], "電池", "user", ["電池"])
    assert draft_glossary(lib, identity, Provider(), threading.Event(), lambda _: None,
                          [{"source": "cell", "target": "セル", "domain": "電池"}])["terms"] == []
    save_paper_domains(lib.root, identity, [], None, "user", ["電池"])
    draft_revision(lib, identity, {"source": "Control it.", "text": "x"}, "直して", Revision(), threading.Event())
    assert sent[-1]["glossary"] == [{"source": "control", "target": "制御"}]


def test_registering_with_the_general_domain_as_new_domain_adds_no_domain_key(library):
    from papeer.core.terminology import add_glossary_term, save_paper_domains
    lib, identity = library
    save_paper_domains(lib.root, identity, [], "共通", "user", [])
    assert add_glossary_term(lib.root, identity, "gain", "利得") == "共通"
    assert global_glossary(lib.root) == [{"source": "gain", "target": "利得"}]
