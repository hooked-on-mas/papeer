"""Research keeps its evidence; PDF import and summary have independent outcomes."""
import io
import json
import re
import shutil
import socket
import threading

import pymupdf as fitz
import pytest

from _summary_responses import clean_summary_response
from papeer.core import reference_pdf, scholarly_lookup, web_research
from papeer.core.citations import citation_graph, extract_references
from papeer.core.config import Settings
from papeer.core.storage import Library
from papeer.providers import Cancelled, ProviderBackend, ProviderSpec
from papeer.providers.codex import CodexProvider
from papeer.providers.claude_code import ClaudeCodeProvider
from papeer.providers.openai_compat import OpenAICompatProvider


def pdf(path, text):
    with fitz.open() as document:
        page = document.new_page()
        page.insert_textbox((40, 40, 550, 700), text, fontsize=12)
        document.save(path)
    return path


def evidence(**updates):
    return {"title": "Robust control of systems", "doi": "10.1234/abc", "arxiv_id": "",
            "first_author": "A. Smith", "publication_year": "2020", "venue": "Control Journal", "abstract": "",
            "summary": "抄録で検証条件を確認しました [Web 1]。", "basis": "abstract",
            "sources": [{"title": "Publisher", "url": "https://publisher.example/paper"}],
            "pdfs": [{"title": "Author manuscript", "url": "https://repository.example/paper.pdf",
                      "version": "著者最終稿"}], **updates}


def summary_answer(data):
    try:
        request = json.loads(data)
    except ValueError:
        request = None
    if isinstance(request, dict) and "source_pages" in request and "article" in request:
        answer = json.loads(clean_summary_response(data))
        for point in answer.get("coverage", []):
            source = next(unit for unit in request["source_pages"] if unit["page"] == point["page"])
            point.update(evidence_id=source["evidence_spans"][0]["id"], evidence="")
        return json.dumps(answer)
    citations = list(dict.fromkeys(re.findall(r"\[[a-f0-9]{32}:p\d+\]", data)))
    return "PDFの本文に基づく回答です。" + (" " + " ".join(citations) if citations else "")


class ResearchProvider(ProviderBackend):
    spec = ProviderSpec("test", "Test", "Test", "cli", web_search=True)

    def __init__(self, cancel=None):
        super().__init__(Settings(provider="codex"), cancel)
        self.normal = []
        self.web = []
        self.result = evidence()
        self.summary_failure = None

    def _generate(self, instruction, data, schema):
        self.normal.append((instruction, data))
        if self.summary_failure:
            if isinstance(self.summary_failure, Cancelled):
                self.cancel.set()
            raise self.summary_failure
        return summary_answer(data)

    def search_web(self, instruction, data, schema=None):
        self.web.append((instruction, json.loads(data)))
        return json.dumps(self.result, ensure_ascii=False)


@pytest.fixture(autouse=True)
def no_live_bibliographic_requests(monkeypatch):
    monkeypatch.setattr(scholarly_lookup, "_request", lambda url, cancel: {})


@pytest.fixture
def library(tmp_path, monkeypatch):
    monkeypatch.setattr("papeer.core.ocr.import_reads", lambda: False)
    lib = Library(tmp_path / "library")
    source, _ = lib.import_pdf(pdf(tmp_path / "source.pdf", 'The source research\n\nReferences\n[1] A. Smith, "Robust control of systems", 2020. doi:10.1234/abc.'))
    entry = extract_references(lib.document(source))[0]
    candidate = pdf(tmp_path / "verified-reference.pdf", "Robust control of systems\nA. Smith\nOriginal text")
    monkeypatch.setattr(reference_pdf, "download_pdf", lambda url, path, cancel, progress, **kwargs: shutil.copyfile(candidate, path))
    return lib, source, entry


def test_codex_web_is_per_request_and_local_tools_stay_disabled(monkeypatch):
    commands = []
    prompts = []
    monkeypatch.setattr(CodexProvider, "command", lambda self: ["codex"])
    monkeypatch.setattr("papeer.providers.codex.no_mcp_overrides", lambda: ["-c", "mcp_servers.test.enabled=false"])

    def execute(**kwargs):
        commands.append(kwargs["command"])
        prompts.append(kwargs["prompt_bytes"].decode("utf-8"))
        return "answer", b""

    monkeypatch.setattr("papeer.providers.codex.run_cli_process", execute)
    provider = CodexProvider(Settings(provider="codex"))
    provider.generate("summarize", "document")
    provider.search_web("research", "document")
    provider.generate("summarize", "document")
    assert ['web_search="live"' in command for command in commands] == [False, True, False]
    assert ["Do not invoke tools" in prompt for prompt in prompts] == [True, False, True]
    assert "Use web search and read public web pages" in prompts[1]
    for command in commands:
        for option in ("--ephemeral", "read-only", "features.shell_tool=false", "features.unified_exec=false", "mcp_servers.test.enabled=false"):
            assert option in command


def test_claude_search_only_exposes_web_tools_and_reads_structured_result(monkeypatch):
    commands = []
    prompts = []
    monkeypatch.setattr(ClaudeCodeProvider, "command", lambda self: ["claude"])
    def execute(**kwargs):
        commands.append(kwargs["command"])
        prompts.append(kwargs["prompt_bytes"].decode("utf-8"))
        result = {"type": "result", "is_error": False, "result": "unstructured explanation",
                  "usage": {"input_tokens": 10, "output_tokens": 5}}
        if "--json-schema" in kwargs["command"]:
            result["structured_output"] = evidence()
            del result["result"]
        return json.dumps(result), ""
    monkeypatch.setattr("papeer.providers.claude_code.run_cli_process", execute)
    provider = ClaudeCodeProvider(Settings(provider="claude"))
    provider.generate("summarize", "document")
    assert json.loads(provider.search_web("research", "document", web_research._RECORD_SCHEMA)) == evidence()
    provider.generate("summarize", "document")
    assert [c[c.index("--tools") + 1] for c in commands] == ["", "WebSearch,WebFetch", ""]
    assert ["Do not invoke tools" in prompt for prompt in prompts] == [True, False, True]
    assert "Use web search and read public web pages" in prompts[1]
    search = commands[1]
    assert search[search.index("--allowedTools") + 1] == "WebSearch,WebFetch"
    assert search[search.index("--permission-mode") + 1] == "dontAsk"
    for command in commands:
        assert "--dangerously-skip-permissions" not in command
        assert "--strict-mcp-config" in command
        assert json.loads(command[command.index("--mcp-config") + 1]) == {"mcpServers": {}}
        assert "--disable-slash-commands" in command and "--no-session-persistence" in command
    assert provider.usage.output_tokens == 15


def test_api_local_model_remains_unsupported():
    provider = OpenAICompatProvider(Settings(provider="api"))
    assert not provider.spec.web_search
    with pytest.raises(ValueError, match="対応していません"):
        provider.search_web("research", "data")


def test_reference_research_is_persisted_and_refresh_keeps_imported_pdf(library, tmp_path):
    lib, source, entry = library
    provider = ResearchProvider()
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    assert record["basis"] == "abstract"
    assert "[Web 1](https://publisher.example/paper)" in record["summary"]
    assert provider.web[0][1]["raw"] == entry["raw"]
    target, _ = lib.import_pdf(pdf(tmp_path / "target.pdf", "A different PDF with original text."))
    record.update(paper_id=target, version="著者最終稿")
    web_research.save_record(lib, source, record)
    provider.result = evidence(summary="再確認 [Web 1]。", pdfs=[])
    refreshed = web_research.research_saved(lib, source, record["key"], provider)
    assert refreshed["paper_id"] == target and refreshed["version"] == "著者最終稿"
    assert refreshed["pdfs"] == []
    assert citation_graph(lib)["references"][0]["target"] == target
    lib.delete_paper(target)
    assert web_research.get_record(lib, source, record["key"])["paper_id"] is None


@pytest.mark.parametrize("value,error", [
    (evidence(doi="10.1234/other"), "別の文献"),
    (evidence(summary="出典 [Web 2]"), "出典番号"),
    (evidence(sources=[{"title": "Bad", "url": "file:///secret"}]), "出典"),
])
def test_research_rejects_wrong_identity_and_invalid_numbering(library, value, error):
    lib, source, _ = library
    provider = ResearchProvider()
    provider.result = value
    with pytest.raises(ValueError, match=error):
        web_research.research_reference(lib, source, f"{source}:0", provider)
    if value["doi"] != "10.1234/abc":
        record = web_research.records(lib, source)[0]
        assert record["doi"] == "10.1234/abc" and record["last_failure"]["returned_doi"] == value["doi"]
        assert not record["summary"] and not record["sources"] and not record["pdfs"]
    else:
        assert web_research.records(lib, source) == []
    provider.result = evidence(basis="unresolved", summary="文献を特定できません。", sources=[])
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    assert record["pdfs"] == [] and record["last_failure"] is None


@pytest.mark.parametrize("field,expected,returned", [
    ("doi", "10.1234/abc", "10.1234/other"),
    ("arxiv_id", "2308.11478", "2401.12345"),
])
def test_identity_failure_retains_original_identity_and_survives_reopening(library, monkeypatch, field, expected, returned):
    lib, source, entry = library
    entry = {**entry, field: expected}
    provider = ResearchProvider()
    provider.result = evidence(**{field: returned}, title="An unrelated result", abstract="Wrong abstract")
    monkeypatch.setattr(web_research, "_check_pdf_candidates", lambda *args: pytest.fail("Rejected PDFs must not be downloaded"))
    key = web_research.reference_key(entry["raw"])
    with pytest.raises(web_research.ResearchIdentityMismatch) as caught:
        web_research._research(lib, source, entry, key, provider)
    assert entry["title"] in str(caught.value) and expected in str(caught.value) and returned in str(caught.value)
    record = web_research.get_record(Library(lib.root), source, key)
    assert record[field] == expected and record["title"] == entry["title"]
    assert not record["sources"] and not record["pdfs"] and not record["summary"] and not record["abstract"]
    failure = record["last_failure"]
    assert failure[f"expected_{field}"] == expected and failure[f"returned_{field}"] == returned
    assert failure["returned_title"] == "An unrelated result" and failure["checked_at"]
    assert failure["sources"] == evidence()["sources"]


def test_failed_retry_preserves_confirmed_record_and_success_clears_failure(library, tmp_path):
    lib, source, _ = library
    provider = ResearchProvider()
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    target, _ = lib.import_pdf(pdf(tmp_path / "target.pdf", "A different registered PDF."))
    record.update(paper_id=target, version="著者最終稿")
    web_research.save_record(lib, source, record)
    provider.result = evidence(doi="10.1234/other", title="Wrong result")
    with pytest.raises(web_research.ResearchIdentityMismatch):
        web_research.research_saved(lib, source, record["key"], provider)
    saved = web_research.get_record(lib, source, record["key"])
    assert saved["last_failure"]["returned_doi"] == "10.1234/other"
    assert {k: v for k, v in saved.items() if k != "last_failure"} == {k: v for k, v in record.items() if k != "last_failure"}
    provider.result = evidence(summary="再確認 [Web 1]。")
    refreshed = web_research.research_saved(lib, source, record["key"], provider)
    assert refreshed["last_failure"] is None and refreshed["paper_id"] == target
    assert refreshed["version"] == "著者最終稿" and "再確認" in refreshed["summary"]


def test_retry_uses_previous_verified_identifier_when_reference_lacks_one(library):
    lib, source, entry = library
    provider = ResearchProvider()
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    provider.result = evidence(doi="10.1234/other")
    with pytest.raises(web_research.ResearchIdentityMismatch):
        web_research._research(lib, source, {**entry, "doi": ""}, record["key"], provider)
    assert provider.web[-1][1]["doi"] == record["doi"]
    assert web_research.get_record(lib, source, record["key"])["doi"] == record["doi"]


def test_complete_databases_do_not_use_llm_and_save_metadata(library, monkeypatch):
    lib, source, _ = library
    found = {**evidence(), "abstract": "A verified abstract.", "warnings": []}
    monkeypatch.setattr(scholarly_lookup, "lookup", lambda entry, cancel: found)
    provider = ResearchProvider()
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    assert not provider.web and not provider.normal
    assert record["first_author"] == "A. Smith" and record["publication_year"] == "2020"
    assert record["abstract"] == "A verified abstract." and record["pdfs"]


def test_existing_retrieval_logs_are_separated_from_paper_content(library):
    lib, source, _ = library
    record = web_research.normalized_record(evidence(), "Reference", "legacy")
    record["summary"] = ("書誌情報を確認しました。 [Web 1](https://publisher.example/paper)\n\n"
        "PDF候補は確認できませんでした：HTTP 403\n[確認できなかったPDF候補のURL](https://repository.example/paper.pdf)\n\n"
        "LLMで補完した情報：\n\n目的はロバスト入力整形器の設計です。 [Web 2](https://author.example/paper.pdf)\n\n"
        "Semantic Scholarの情報を取得できませんでした：利用制限中")
    # Simulate a record saved by the previous version, bypassing the new writer.
    with lib.connection() as db:
        db.execute("INSERT INTO reference_research(source,key,data) VALUES(?,?,?)",
                   (source, "legacy", json.dumps(record, ensure_ascii=False)))
    result = web_research.get_record(lib, source, "legacy")
    assert result["summary"] == "目的はロバスト入力整形器の設計です。 [Web 2](https://author.example/paper.pdf)"
    assert len(result["diagnostics"]) == 2
    assert "https://repository.example/paper.pdf" in result["diagnostics"][0]
    assert web_research.presentation_record(result) == result


def test_retrieval_warning_never_becomes_a_paper_summary(library, monkeypatch):
    lib, source, _ = library
    found = {**evidence(), "abstract": "Database abstract", "warnings": ["Semantic Scholarの情報を取得できませんでした：429"]}
    monkeypatch.setattr(scholarly_lookup, "lookup", lambda entry, cancel: found)
    result = web_research.research_reference(lib, source, f"{source}:0", ResearchProvider())
    assert result["summary"] == ""
    assert result["abstract"] == "Database abstract"
    assert result["diagnostics"] == found["warnings"]


def test_llm_only_supplements_missing_fields_and_keeps_database_values(library, monkeypatch):
    lib, source, _ = library
    found = {**evidence(), "abstract": "Database abstract", "venue": "", "pdfs": [], "warnings": []}
    monkeypatch.setattr(scholarly_lookup, "lookup", lambda entry, cancel: found)
    provider = ResearchProvider()
    provider.result = evidence(first_author="Different author", abstract="LLM abstract")
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    assert provider.web[0][1]["missing_fields"] == ["venue", "pdfs"]
    assert record["abstract"] == "Database abstract" and record["first_author"] == "A. Smith"
    assert record["venue"] == "Control Journal" and record["pdfs"]
    assert "LLMで補完" not in record["summary"]
    assert "[Web 2](https://publisher.example/paper)" in record["summary"]


def test_database_evidence_survives_llm_failure_or_conflicting_doi(library, monkeypatch):
    lib, source, _ = library
    found = {**evidence(), "abstract": "Database abstract", "pdfs": [], "warnings": []}
    monkeypatch.setattr(scholarly_lookup, "lookup", lambda entry, cancel: found)
    provider = ResearchProvider()
    provider.result = evidence(doi="10.1234/other")
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    assert record["doi"] == "10.1234/abc" and record["sources"] == found["sources"]
    assert record["pdfs"] == [] and "補完は完了できませんでした" in "\n".join(record["diagnostics"])
    assert record["last_failure"]["expected_doi"] == "10.1234/abc"
    assert record["last_failure"]["returned_doi"] == "10.1234/other" and not record["summary"]


def test_database_title_mismatch_is_recorded_without_adopting_supplement(library, monkeypatch):
    lib, source, _ = library
    found = {**evidence(), "abstract": "Database abstract", "pdfs": [], "warnings": []}
    monkeypatch.setattr(scholarly_lookup, "lookup", lambda entry, cancel: found)
    provider = ResearchProvider()
    provider.result = evidence(title="An unrelated result")
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    assert record["title"] == found["title"] and record["abstract"] == found["abstract"]
    assert record["last_failure"]["returned_title"] == "An unrelated result"
    assert "タイトル" in record["last_failure"]["message"] and not record["pdfs"] and not record["summary"]


def test_rejected_supplement_keeps_previous_confirmed_content(library, monkeypatch):
    lib, source, _ = library
    provider = ResearchProvider()
    previous = web_research.research_reference(lib, source, f"{source}:0", provider)
    previous["abstract"] = "Previously checked abstract"
    web_research.save_record(lib, source, previous)
    found = {**evidence(), "sources": [{"title": "Semantic Scholar", "url": "https://semanticscholar.org/paper/checked"}],
             "abstract": "", "venue": "", "pdfs": [], "warnings": []}
    monkeypatch.setattr(scholarly_lookup, "lookup", lambda entry, cancel: found)
    provider.result = evidence(doi="10.1234/other", abstract="Unrelated abstract")
    record = web_research.research_saved(lib, source, previous["key"], provider)
    for field in ("abstract", "summary", "pdfs", "basis", "venue"):
        assert record[field] == previous[field]
    assert record["sources"] == [*previous["sources"], *found["sources"]]
    assert record["last_failure"]["returned_doi"] == "10.1234/other"


def test_unresolved_llm_values_do_not_fill_missing_database_information(library, monkeypatch):
    lib, source, _ = library
    found = {**evidence(), "abstract": "", "venue": "", "pdfs": [], "warnings": []}
    monkeypatch.setattr(scholarly_lookup, "lookup", lambda entry, cancel: found)
    provider = ResearchProvider()
    provider.result = evidence(basis="unresolved", abstract="Unsupported abstract", venue="Unverified venue", sources=[])
    record = web_research.research_reference(lib, source, f"{source}:0", provider)
    assert not record["abstract"] and not record["venue"]
    assert record["sources"] == found["sources"]


@pytest.mark.parametrize("failure", ["404", "wrong-paper"])
def test_research_filters_unavailable_or_wrong_pdf_and_keeps_sources_and_url(library, tmp_path, monkeypatch, failure):
    lib, source, _ = library
    unrelated = pdf(tmp_path / "unrelated.pdf", "A different technical report\nOther authors\nUnrelated text")

    def download(url, path, cancel, progress, **kwargs):
        assert kwargs == {"max_bytes": 15 * 1024 * 1024, "timeout_seconds": 30}
        if failure == "404":
            raise ValueError("HTTP 404")
        shutil.copyfile(unrelated, path)

    monkeypatch.setattr(reference_pdf, "download_pdf", download)
    record = web_research.research_reference(lib, source, f"{source}:0", ResearchProvider())
    assert record["pdfs"] == [] and record["sources"] == evidence()["sources"]
    assert record["basis"] == "abstract" and "PDF候補は確認できませんでした" in "\n".join(record["diagnostics"])
    assert "https://repository.example/paper.pdf" in "\n".join(record["diagnostics"])


@pytest.mark.parametrize("addresses", [["127.0.0.1"], ["192.168.1.1"], ["169.254.169.254"], ["::1"], ["1.1.1.1", "10.0.0.1"]])
def test_pdf_dns_rejects_non_public_addresses(monkeypatch, addresses):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in addresses])
    with pytest.raises(ValueError, match="公開インターネット"):
        reference_pdf.public_addresses("test", 443)


def test_pdf_download_checks_redirects_actual_content_size_and_cancel(tmp_path, monkeypatch):
    content = pdf(tmp_path / "valid.pdf", "A publicly available paper.").read_bytes()
    response = io.BytesIO(content)
    response.status = 200
    response.getheader = lambda key: None
    calls = []

    class Connection:
        def __init__(self, host, address, port):
            calls.append((host, address, port))
        def request(self, *args, **kwargs): pass
        def getresponse(self): return response
        def close(self): pass

    def addresses(host, port):
        if host == "localhost":
            raise ValueError("公開インターネット")
        return ["1.1.1.1"]

    monkeypatch.setattr(reference_pdf, "_PinnedHTTPS", Connection)
    monkeypatch.setattr(reference_pdf, "public_addresses", addresses)
    target = tmp_path / "downloaded.pdf"
    url = "https://publisher.example/paper.pdf"
    assert reference_pdf.download_pdf(url, target, threading.Event(), lambda _: None) == url
    assert target.read_bytes() == content
    assert calls == [("publisher.example", "1.1.1.1", 443)]
    response.status = 302
    response.getheader = lambda key: "https://localhost/secret" if key == "Location" else None
    with pytest.raises(ValueError, match="公開インターネット"):
        reference_pdf.download_pdf(url, target, threading.Event(), lambda _: None)
    response = io.BytesIO(b"<html>login required</html>")
    response.status = 200
    response.getheader = lambda _: None
    with pytest.raises(ValueError, match="PDFではありません"):
        reference_pdf.download_pdf(url, target, threading.Event(), lambda _: None)
    response.getheader = lambda _: str(reference_pdf.MAX_PDF_BYTES + 1)
    with pytest.raises(ValueError, match="100MB"):
        reference_pdf.download_pdf(url, target, threading.Event(), lambda _: None)
    cancel = threading.Event(); cancel.set()
    with pytest.raises(Cancelled):
        reference_pdf.download_pdf(url, target, cancel, lambda _: None)


def test_cancelled_identity_failure_does_not_persist_a_rejection(library, monkeypatch):
    lib, source, _ = library
    provider = ResearchProvider()
    def rejected(*args):
        provider.cancel.set()
        raise web_research.ResearchIdentityMismatch({"title": "Reference", "doi": "10.1234/abc"}, evidence(doi="10.1234/other"))
    monkeypatch.setattr(web_research, "_research_verified", rejected)
    with pytest.raises(Cancelled):
        web_research.research_reference(lib, source, f"{source}:0", provider)
    assert not web_research.records(lib, source)
