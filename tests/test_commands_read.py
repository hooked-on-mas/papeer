"""The CLI's reading commands and search (papeer/commands, /api/commands/*) over a seeded local library."""
import base64
import hashlib
import json

import pymupdf
import pytest

from _native_owner_api import AUTH, TOKEN, owner_api
from papeer.commands.reading import translated_pages
from papeer.commands.search import snippet
from papeer.infra import paths


def uid(start, number=1):
    return f"{start}-0000-4000-8000-{number:012d}"


LIBRARY = uid("00000000")
PDF, OTHER_PDF = uid("aaaaaaaa"), "aaaaaaaa-1111-4000-8000-000000000001"
NOTE, SUMMARY, NOTEBOOK, ATTACHMENT = uid("bbbbbbbb"), uid("cccccccc"), uid("dddddddd"), uid("eeeeeeee")
DELETED, TEMPLATE = uid("ffffffff"), uid("99999999")
ML, TRANSFORMERS = uid("11111111"), uid("22222222")
ORIGINAL_PDF, TRANSLATED_PDF, IMAGE, FILE = (uid("77777777", number) for number in range(1, 5))
REVISION = uid("33333333")
SIZE = {"widthPt": 612, "heightPt": 792}
STAMP = {"label": "", "createdAt": None}


def pdf(texts, font="helv"):
    with pymupdf.open() as document:
        for text in texts:
            document.new_page(width=612, height=792).insert_text((72, 100), text, fontsize=14, fontname=font)
        return document.tobytes()


ORIGINAL = pdf(["Attention is all you need", "The transformer architecture", "References"])
TRANSLATED = pdf(["注意こそすべて", "変換器の構造"], font="japan")
PNG = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 2, 2), False).tobytes("png")


def page(number, background, annotations=()):
    return {"id": number, "backgroundRevision": REVISION, "lifecycleVersion": REVISION,
            "annotationVersion": REVISION, **SIZE, "background": background, "annotations": list(annotations)}


def pdf_page(number, resource, data, source, annotations=()):
    return page(number, {"kind": "pdf", "resourceId": resource, "sourceRevision": hashlib.sha256(data).hexdigest(),
                         "pdfPage": source}, annotations)


def ink(number, geometry):
    return {"kind": "ink", "id": uid("44444444", number), "geometry": geometry,
            "style": {"color": "#123456", "widthPt": 2, "opacity": 1, "highlighter": False},
            "transform": {"x": 0, "y": 0, "rotationRad": 0, "scaleX": 1, "scaleY": 1}}


def document():
    sticky = {"kind": "sticky", "id": uid("44444444", 1), "text": "重要な定義", "quote": "self-attention layer",
              "anchor": {"x": 10, "y": 10}, "color": None, "metadata": STAMP}
    highlight = {"kind": "highlight", "id": uid("44444444", 2), "backgroundRevision": REVISION,
                 "range": {"kind": "unindexed"}, "quote": "architecture", "text": "あとで読む",
                 "anchor": {"x": 10, "y": 20}, "color": "#facc15", "metadata": STAMP,
                 "quads": [[{"x": 1, "y": 1}, {"x": 9, "y": 1}, {"x": 9, "y": 9}, {"x": 1, "y": 9}]]}
    pen = ink(3, {"kind": "path", "points": [{"x": 1, "y": 1}, {"x": 2, "y": 2}]})
    box = ink(4, {"kind": "text", "widthPt": 100, "heightPt": 20, "text": "枠の文字", "fontSizePt": 12,
                  "fontFamily": "sans-serif"})
    translated_sticky = {**sticky, "id": uid("44444444", 5), "text": "訳の付箋", "quote": ""}
    originals = [uid("55555555", number) for number in (1, 2, 3)]
    translations = [uid("66666666", number) for number in (1, 2)]
    pages = [pdf_page(originals[0], ORIGINAL_PDF, ORIGINAL, 1),
             pdf_page(originals[1], ORIGINAL_PDF, ORIGINAL, 2, [sticky, highlight, pen, box]),
             pdf_page(originals[2], ORIGINAL_PDF, ORIGINAL, 3)]
    reference = lambda number: {"pageId": number, "backgroundRevision": REVISION}
    return {"kind": "document", "id": PDF, "version": REVISION, "pages": pages, "deletedPages": [],
            "translation": {"revision": REVISION,
                            "pages": [pdf_page(translations[0], TRANSLATED_PDF, TRANSLATED, 1, [translated_sticky]),
                                      pdf_page(translations[1], TRANSLATED_PDF, TRANSLATED, 2)],
                            "bindings": [{"original": reference(original), "candidates": [reference(translated)]}
                                         for original, translated in zip(originals, translations)]}}


def markdown(number, content, images=()):
    return {"kind": "markdown", "id": number, "version": REVISION, "content": content, "appendIds": [],
            "imageResources": list(images)}


def item(number, kind, title, position, *, folder=None, owner=None, tags=(), read=False, resource=None, **metadata):
    value = {"id": number, "kind": kind, "title": title, "ownerId": owner, "folderId": folder, "position": position,
             "tags": list(tags), "read": read, "metadata": metadata}
    return value if resource is None else {**value, "resourceId": resource}


def seed(repository):
    for resource, data, media in ((ORIGINAL_PDF, ORIGINAL, "application/pdf"),
                                  (TRANSLATED_PDF, TRANSLATED, "application/pdf"), (IMAGE, PNG, "image/png"),
                                  (FILE, b"data", "text/plain")):
        repository.store_resource(resource, hashlib.sha256(data).hexdigest(), media, data)
    image = {"resourceId": IMAGE, "sha256": hashlib.sha256(PNG).hexdigest()}
    repository.initialize(document())
    repository.initialize({"kind": "document", "id": OTHER_PDF, "version": REVISION, "deletedPages": [],
                           "pages": [pdf_page(uid("55555555", 9), ORIGINAL_PDF, ORIGINAL, 1)]})
    repository.initialize(markdown(NOTE, f"# 読書メモ\n\nTransformerの図\n\n![図](papeer://resource/{IMAGE})", [image]))
    repository.initialize(markdown(SUMMARY, "この論文は注意機構だけで翻訳する。"))
    repository.initialize(markdown(TEMPLATE, "ひな形 transformer"))
    repository.initialize(markdown(DELETED, "消した transformer"))
    repository.initialize({"kind": "document", "id": NOTEBOOK, "version": REVISION, "deletedPages": [],
                           "pages": [page(uid("88888888"), {"kind": "paper",
                                                            "spec": {"template": "blank", "color": "white"}},
                                          [ink(9, {"kind": "rect", "widthPt": 5, "heightPt": 5})])]})
    repository.initialize({
        "kind": "library", "id": repository.scope["libraryId"], "version": REVISION,
        "folders": [{"id": ML, "title": "ML", "parentId": None, "position": 0},
                    {"id": TRANSFORMERS, "title": "Transformers", "parentId": ML, "position": 0}],
        "links": [{"pdfId": PDF, "noteId": NOTE}],
        "deletions": [{"id": uid("12121212"), "itemIds": [DELETED], "active": True,
                       "observed": [{"targetId": DELETED, "heads": [REVISION]}]}],
        "items": [item(PDF, "pdf", "Attention Is All You Need", 0, tags=["NLP"], read=True, resource=ORIGINAL_PDF,
                       author="Vaswani", year="2017"),
                  item(OTHER_PDF, "pdf", "Another paper", 0, folder=TRANSFORMERS, resource=ORIGINAL_PDF),
                  item(NOTE, "markdown", "読書メモ", 1),
                  item(SUMMARY, "markdown", "要約", 2, owner=PDF, **{"papeer.summary": "v1"}),
                  item(NOTEBOOK, "notebook", "手書き", 0, folder=ML),
                  item(ATTACHMENT, "attachment", "data.txt", 3, owner=PDF, resource=FILE),
                  item(TEMPLATE, "markdown", "ひな形", 4, **{"papeer.note-template": "v1"}),
                  item(DELETED, "markdown", "消したノート", 5)]})


@pytest.fixture
def api(tmp_path, monkeypatch):
    with owner_api(tmp_path, monkeypatch, LIBRARY, "commands-epoch", seed=seed) as api:
        yield api


def command(api, route, expect=200, **body):
    response = api.client.post("/api/commands/" + route, json=body, headers=AUTH)
    assert response.status_code == expect, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def data(api, route, **body):
    answer = command(api, route, **body)
    assert answer["sync"] == {"state": "none", "pending": 0} and answer["warnings"] == [], answer
    return answer["data"]


def test_library_list_status_ls_and_folders(api):
    [library] = data(api, "library/list")
    assert library == {"id": LIBRARY, "title": library["title"], "storage": "local", "default": True}
    status = data(api, "status")
    assert status["jobs"] == [] and status["sidecar"]["version"]
    assert status["libraries"] == [{"id": LIBRARY, "title": library["title"], "storage": "local", "items": 6,
                                    "pendingUploads": 0, "conflicts": 0}]

    rows = data(api, "ls")  # The root: no owned, deleted or template items.
    assert [row["id"] for row in rows] == [PDF, NOTE]
    assert rows[0] == {"id": PDF, "kind": "pdf", "title": "Attention Is All You Need",
                       "folder": {"id": None, "path": ""}, "ownerId": None, "tags": ["NLP"], "read": True,
                       "bibliography": {"author": "Vaswani", "year": "2017", "venue": None, "doi": None, "arxiv_id": None},
                       "pageCount": 3, "translatedPages": 2, "summaryId": SUMMARY}
    assert rows[1]["pageCount"] is None
    assert [row["id"] for row in data(api, "ls", folder="ML")] == [NOTEBOOK]
    assert [row["id"] for row in data(api, "ls", folder="ML", all=True)] == [NOTEBOOK, OTHER_PDF]
    assert data(api, "ls", folder=TRANSFORMERS[:8])[0]["folder"] == {"id": TRANSFORMERS, "path": "ML/Transformers"}
    assert [row["id"] for row in data(api, "ls", all=True, kind="pdf")] == [PDF, OTHER_PDF]
    assert [row["id"] for row in data(api, "ls", owner=PDF)] == [SUMMARY, ATTACHMENT]
    assert data(api, "folders") == [{"id": ML, "path": "ML", "parentId": None, "items": 1},
                                    {"id": TRANSFORMERS, "path": "ML/Transformers", "parentId": ML, "items": 1}]


def test_ls_by_tag_looks_below_the_folder_and_at_what_a_paper_owns(api):
    def ids(**options):
        return [row["id"] for row in data(api, "ls", **options)]

    command(api, "tag/edit", mode="add", ids=[OTHER_PDF, SUMMARY], tags=["NLP", "古典"])
    assert ids(tags=["NLP"]) == [PDF, SUMMARY, OTHER_PDF]
    assert ids(tags=["NLP", "古典"]) == [SUMMARY, OTHER_PDF]
    assert ids(tags=["NLP"], kind="pdf") == [PDF, OTHER_PDF]
    assert ids(tags=["NLP"], folder="ML") == [OTHER_PDF]
    assert ids(tags=["nlp"]) == []
    assert ids(untagged=True) == [NOTE, NOTEBOOK]  # Not the untagged attachment a paper owns.
    assert ids(untagged=True, folder="ML") == [NOTEBOOK]
    assert command(api, "ls", 400, tags=["NLP"], untagged=True)["code"] == "usage"
    assert data(api, "tag/list") == [{"tag": "NLP", "items": 3}, {"tag": "古典", "items": 2}]


def test_show_and_text_of_both_sides(api):
    shown = data(api, "show", id=PDF[:10])
    assert shown["bibliography"] == {"author": "Vaswani", "year": "2017", "venue": None, "doi": None, "arxiv_id": None}
    assert [(child["id"], child["kind"], child["summary"]) for child in shown["children"]] == [
        (SUMMARY, "markdown", True), (ATTACHMENT, "attachment", False)]
    assert shown["links"] == [{"id": NOTE, "kind": "markdown", "title": "読書メモ"}]
    assert shown["annotationCounts"] == {"sticky": 2, "highlight": 1, "pen": 1, "text": 1}
    assert shown["translatedPageNumbers"] == [1, 2]

    pages = data(api, "text", id=PDF, pages="2-3")["pages"]
    assert [value["page"] for value in pages] == [2, 3]
    assert "The transformer architecture" in pages[0]["text"] and "References" in pages[1]["text"]
    cached = list((paths.cache_directory() / "text").glob("*.json"))
    assert [path.stem for path in cached] == [hashlib.sha256(ORIGINAL).hexdigest()]
    assert data(api, "text", id=PDF, pages="2-3")["pages"] == pages  # From the cache.

    translated = data(api, "text", id=PDF, side="translation")["pages"]
    assert "注意こそすべて" in translated[0]["text"] and translated[2] == {"page": 3, "text": None}
    assert data(api, "text", id=NOTEBOOK)["pages"] == [{"page": 1, "text": ""}]


def test_a_stale_or_shared_binding_is_no_translation():
    value = document()
    assert len(translated_pages(value)) == 2
    value["pages"][0]["backgroundRevision"] = uid("34343434")  # The original changed since it was translated.
    bindings = value["translation"]["bindings"]
    bindings.append({"original": {"pageId": uid("55555555", 3), "backgroundRevision": REVISION},
                     "candidates": bindings[1]["candidates"]})  # One translated page for two originals.
    assert translated_pages(value) == {}


def test_annotations(api):
    rows = data(api, "annotations", id=PDF)
    assert [(row["kind"], row["side"], row["page"]) for row in rows] == [
        ("sticky", "original", 2), ("highlight", "original", 2), ("pen", "original", 2), ("text", "original", 2),
        ("sticky", "translation", 1)]
    assert rows[1] == {"id": uid("44444444", 2), "kind": "highlight", "side": "original", "page": 2,
                       "text": "あとで読む", "quote": "architecture", "color": "#facc15"}
    assert rows[2]["text"] is rows[2]["quote"] is rows[2]["color"] is None
    assert rows[3]["text"] == "枠の文字"
    assert [row["kind"] for row in data(api, "annotations", id=PDF, pages="1")] == ["sticky"]
    assert [row["page"] for row in data(api, "annotations", id=NOTEBOOK, kind="rect")] == [1]


def test_note_show_and_summary(api):
    note = data(api, "note/show", id=NOTE)
    assert note["version"] == REVISION and note["content"].startswith("# 読書メモ")
    [image] = note["images"]
    assert image["mediaType"] == "image/png" and "dataBase64" not in image
    assert image["uri"] == f"papeer://resource/{IMAGE}?sha256={hashlib.sha256(PNG).hexdigest()}"
    assert base64.b64decode(data(api, "note/show", id=NOTE, imageData=True)["images"][0]["dataBase64"]) == PNG
    handwritten = data(api, "note/show", id=NOTEBOOK)
    assert handwritten["content"] is None and handwritten["pageCount"] == 1
    assert handwritten["annotationCounts"] == {"rect": 1}
    assert data(api, "summary", id=PDF)["id"] == SUMMARY
    assert command(api, "summary", 404, id=OTHER_PDF)["code"] == "not-found"


def test_search(api):
    def places(query, **options):
        return [(row["id"], row["where"], row["page"]) for row in data(api, "search", query=query, **options)]

    # Deleted items and templates hold "transformer" too.
    assert places("transformer") == [(NOTE, "markdown", None), (OTHER_PDF, "folder", None)]
    assert places("transformer", fulltext=True) == [(PDF, "pdf", 2), (NOTE, "markdown", None),
                                                    (OTHER_PDF, "folder", None)]
    assert places("ＡＴＴＥＮＴＩＯＮ　need") == [(PDF, "title", None)]  # NFKC, lower case, every word.
    assert places("nlp") == [(PDF, "tag", None)]
    assert places("vaswani 2017") == [(PDF, "bibliography", None)]
    assert places("あとで読む") == [(PDF, "annotation", 2)]
    assert places("変換器", fulltext=True) == [(PDF, "pdf", 2)]
    # Words spread over the title and a note of the same page: the first place of each kind.
    assert places("need 定義") == [(PDF, "title", None), (PDF, "annotation", 2)]
    assert places("need 変換器") == []  # Without fulltext the translated text is not read.
    assert places("transformer", kind="markdown") == [(NOTE, "markdown", None)]
    limited = command(api, "search", query="transformer", limit=1)
    assert len(limited["data"]) == 1 and limited["warnings"]
    [row] = data(api, "search", query="定義")
    assert row == {"id": PDF, "kind": "pdf", "title": "Attention Is All You Need", "where": "annotation", "page": 2,
                   "snippet": "…-attention layer 重要な定義"}
    assert snippet("a" * 40 + "\nＮＥＥＤＬＥ " + "b" * 40, ["needle"]) == f"…{'a' * 19} ＮＥＥＤＬＥ {'b' * 19}…"


def test_ids_libraries_and_usage_errors(api):
    ambiguous = command(api, "show", 400, id="aaaaaaaa")
    assert ambiguous["code"] == "ambiguous-id" and ambiguous["details"] == {"matches": [PDF, OTHER_PDF]}
    assert command(api, "show", 404, id="aaaa")["code"] == "not-found"  # A start needs 8 characters.
    assert command(api, "show", 404, id=DELETED)["code"] == "not-found"
    for route, body in (("note/show", {"id": PDF}), ("text", {"id": NOTE}), ("summary", {"id": NOTE}),
                        ("ls", {"kind": "movie"}), ("ls", {"owner": PDF, "folder": "ML"}), ("search", {"query": " "}),
                        ("text", {"id": PDF, "pages": "9"}), ("text", {"id": PDF, "side": "both"}),
                        ("annotations", {"id": PDF, "kind": "star"})):
        assert command(api, route, 400, **body)["code"] == "usage", (route, body)
    title = data(api, "library/list")[0]["title"]
    for name in (LIBRARY, LIBRARY[:8], title):
        assert data(api, "ls", library=name)
    assert command(api, "ls", 404, library="no such library")["code"] == "not-found"


def test_the_commands_need_the_token_and_write_nothing(api):
    assert api.client.post("/api/commands/ls", json={}).status_code == 401
    wrong = {"Authorization": "Bearer " + TOKEN + "x"}
    assert api.client.post("/api/commands/library/list", json={}, headers=wrong).status_code == 401
    before = api.rows()
    for route, body in (("status", {}), ("show", {"id": PDF}), ("text", {"id": PDF}),
                        ("search", {"query": "a", "fulltext": True})):
        command(api, route, **body)
    assert api.rows() == before
    assert "/api/commands/ls" not in json.dumps(api.client.app.openapi())
