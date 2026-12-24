"""The CLI's writing commands (papeer/commands, /api/commands/*) over the seeded local library of
test_commands_read."""
import hashlib

import pymupdf
import pytest

from _native_owner_api import TOKEN
from papeer.commands import title as pdf_title
from papeer.commands.markdown import citation_link, image_references
from sidecar.host import commands_host
from test_commands_read import (ATTACHMENT, DELETED, IMAGE, ML, NOTE, NOTEBOOK, ORIGINAL, OTHER_PDF, PDF, PNG, REVISION,
                                SUMMARY, TEMPLATE, TRANSFORMERS, api, command, uid)

__all__ = ["api"]  # The seeded-library fixture.


def data(api, route, **body):
    return command(api, route, **body)["data"]


def refused(api, route, expect, code, **body):
    answer = command(api, route, expect=expect, **body)
    assert answer["code"] == code, answer
    return answer


def items(api, **body):
    return {row["title"]: row for row in data(api, "ls", all=True, **body)}


def paper(path, title):
    with pymupdf.open() as document:
        page = document.new_page(width=612, height=792)
        page.insert_text((72, 90), title, fontsize=20)
        for line in range(8):
            page.insert_text((72, 140 + 14 * line), "Body text of the paper, long enough to be the body size.", fontsize=10)
        path.write_bytes(document.tobytes())
    return str(path)


def test_add_imports_each_content_once(api, tmp_path):
    first = paper(tmp_path / "a.pdf", "A Study of Careful Imports")
    copy = tmp_path / "copy.pdf"
    copy.write_bytes((tmp_path / "a.pdf").read_bytes())
    (tmp_path / "seeded.pdf").write_bytes(ORIGINAL)  # Already in the library (two items hold it).

    added = data(api, "add", paths=[first, str(copy), str(tmp_path / "seeded.pdf")], folder="ML/Inbox")
    assert [(row["title"], row["status"]) for row in added[:2]] == [
        ("A Study of Careful Imports", "added"), ("A Study of Careful Imports", "exists")]
    assert added[1]["id"] == added[0]["id"]
    assert added[2]["status"] == "exists" and added[2]["id"] in (PDF, OTHER_PDF)
    shown = data(api, "show", id=added[0]["id"])
    assert (shown["folder"]["path"], shown["pageCount"]) == ("ML/Inbox", 1)
    assert data(api, "text", id=added[0]["id"])["pages"][0]["text"].startswith("A Study of Careful Imports")

    named = paper(tmp_path / "b.pdf", "Another Heading Entirely")
    assert data(api, "add", paths=[named], title=" 付けた題名 ")[0]["title"] == "付けた題名"


def test_add_checks_every_file_before_adding_any(api, tmp_path):
    good = paper(tmp_path / "a.pdf", "A Study of Careful Imports")
    bad = tmp_path / "bad.pdf"
    bad.write_bytes(b"not a pdf")
    before = items(api)
    refused(api, "add", 400, "usage", paths=[good, str(bad)], folder="New")
    refused(api, "add", 404, "not-found", paths=[good, str(tmp_path / "missing.pdf")])
    refused(api, "add", 400, "usage", paths=["relative.pdf"])
    refused(api, "add", 400, "usage", paths=[good, good], title="二つ")
    assert items(api) == before
    assert "New" not in [folder["path"] for folder in data(api, "folders")]


def test_note_create_edit_and_append_with_images(api, tmp_path):
    (tmp_path / "images").mkdir()
    (tmp_path / "images" / "fig.png").write_bytes(PNG)
    source = tmp_path / "memo.md"
    source.write_bytes("# メモ\r\n\r\n![図](images/fig.png)\r\n\r\n`![code](missing.png)` ![web](https://example.com/a.png)\r\n"
                       .encode("utf-8-sig"))

    created = data(api, "note/create", title="新しいメモ", file=str(source), owner=PDF)
    shown = data(api, "note/show", id=created["id"])
    assert shown["version"] == created["version"]
    [image] = shown["images"]
    assert image["sha256"] == hashlib.sha256(PNG).hexdigest() and image["mediaType"] == "image/png"
    assert shown["content"] == (f"# メモ\n\n![図]({image['uri']})\n\n"
                                "`![code](missing.png)` ![web](https://example.com/a.png)\n")
    assert data(api, "show", id=created["id"])["ownerId"] == PDF

    edited = data(api, "note/edit", id=created["id"], expectVersion=created["version"], content="書き直し")
    assert edited["version"] != created["version"]
    stale = refused(api, "note/edit", 409, "conflict", id=created["id"], expectVersion=created["version"], content="古い")
    assert stale["details"]["currentVersions"] == [edited["version"]]
    same = data(api, "note/edit", id=created["id"], expectVersion=edited["version"], content="書き直し")
    assert same == edited
    for blank in ("", " \r\n\t\n", "\ufeff"):  # What a failed earlier stage of a pipe sends.
        refused(api, "note/edit", 400, "usage", id=created["id"], expectVersion=edited["version"], content=blank)
    empty = tmp_path / "empty.md"
    empty.write_bytes(b"")
    refused(api, "note/edit", 400, "usage", id=created["id"], expectVersion=edited["version"], file=str(empty))
    assert data(api, "note/show", id=created["id"])["version"] == edited["version"]
    cleared = data(api, "note/edit", id=created["id"], expectVersion=edited["version"], content="", allowEmpty=True)
    assert data(api, "note/show", id=created["id"])["content"] == ""
    edited = data(api, "note/edit", id=created["id"], expectVersion=cleared["version"], content="書き直し")

    appended = data(api, "note/append", id=created["id"], content="![図][f]\n\n[f]: images/fig.png",
                    baseDir=str(tmp_path))
    shown = data(api, "note/show", id=created["id"])
    assert shown["version"] == appended["version"] and len(shown["images"]) == 1
    assert shown["content"] == f"書き直し\n\n![図][f]\n\n[f]: {shown['images'][0]['uri']}"

    refused(api, "note/append", 404, "not-found", id=created["id"], content="![](none.png)", baseDir=str(tmp_path))
    refused(api, "note/append", 400, "usage", id=created["id"], content="  ")
    refused(api, "note/create", 400, "usage", title="両方", content="x", owner=PDF, folder="ML")
    refused(api, "note/create", 404, "not-found", title="先頭だけ", content="x", owner=PDF[:8])
    refused(api, "note/create", 400, "usage", title="どちらもない")


def test_a_write_leaves_the_record_the_windows_undo_reads(api):
    """Without it the window cannot undo a CLI change, and that change also ends the user's own Undo stack."""
    def record(before, after):
        return {"operationId": after, "beforeVersion": before, "afterVersion": after, "undoRequested": False}

    def read(target=None):
        with commands_host.reading("Bearer " + TOKEN, None) as (_, repository):
            found = repository.read(target or repository.scope["libraryId"])
        [head] = found["heads"]
        return head, found["history"]

    before, _ = read()
    created = data(api, "note/create", title="メモ", content="one")  # publish_built
    published, history = read()
    assert record(before, published) in history
    data(api, "rename", id=created["id"], title="改名")  # commit_built, on the library's list
    renamed, history = read()
    assert record(published, renamed) in history
    appended = data(api, "note/append", id=created["id"], content="two")  # commit_built, on a note
    assert read(created["id"]) == (appended["version"], [record(created["version"], appended["version"])])


def test_citation_links_and_image_references():
    target = {"libraryId": uid("00000000"), "documentId": PDF, "pageId": uid("55555555"),
              "backgroundRevision": REVISION, "surface": "original"}
    uri = (f"papeer://citation/{target['libraryId']}/{PDF}/{target['pageId']}"
           f"?backgroundRevision={REVISION}&surface=original")
    assert citation_link(target, "p.1 [2] *a*") == f"[p.1 [2] &#42;a&#42;]({uri})"
    assert citation_link(target, "# x\ny") == f"[&#35; x y]({uri})"
    reference = f"papeer://resource/{IMAGE}?sha256={'a' * 64}"
    assert image_references(f"![a](<{reference}> \"t\")") == [{"resourceId": IMAGE, "sha256": "a" * 64}]
    assert image_references(f"```\n![a]({reference})\n```") == []


def test_rename_and_move(api):
    assert data(api, "rename", id=PDF, title=" 新しい題名 ") == {"id": PDF, "title": "新しい題名"}
    assert data(api, "rename", id=ML, title="機械学習")["title"] == "機械学習"
    assert data(api, "show", id=PDF)["title"] == "新しい題名"
    # A folder by its path, as the folder commands take it.
    assert data(api, "rename", id="機械学習/Transformers", title="TF") == {"id": TRANSFORMERS, "title": "TF"}
    assert data(api, "rename", id="/機械学習/TF/", title="Transformers")["id"] == TRANSFORMERS
    refused(api, "rename", 404, "not-found", id="ない/フォルダー", title="x")
    refused(api, "rename", 400, "usage", id=PDF, title="  ")
    refused(api, "rename", 404, "not-found", id=DELETED, title="x")
    refused(api, "rename", 400, "usage", id=TEMPLATE, title="読書メモ")  # A rule of the list itself.

    assert data(api, "mv", ids=[PDF, NOTE], to="機械学習/Transformers") == {"moved": [PDF, NOTE]}
    assert data(api, "show", id=NOTE)["folder"]["id"] == TRANSFORMERS
    assert data(api, "mv", ids=[PDF], to=TRANSFORMERS) == {"moved": []}
    assert data(api, "mv", ids=[PDF], to="/") == {"moved": [PDF]}
    refused(api, "mv", 400, "usage", ids=[SUMMARY], to="/")
    refused(api, "mv", 400, "usage", ids=[TEMPLATE], to="機械学習")
    refused(api, "mv", 404, "not-found", ids=[PDF], to="ない")


def test_tags(api):
    changed = data(api, "tag/edit", mode="add", ids=[PDF, NOTE, PDF], tags=[" 強化学習 ", "NLP"])
    assert changed == {
        "changes": [{"id": PDF, "title": "Attention Is All You Need", "before": {"tags": ["NLP"]}, "after": {"tags": ["NLP", "強化学習"]}},
                    {"id": NOTE, "title": "読書メモ", "before": {"tags": []}, "after": {"tags": ["強化学習", "NLP"]}}],
        "revert": [{"id": PDF, "tags": ["NLP"]}, {"id": NOTE, "tags": []}]}
    assert data(api, "tag/edit", mode="add", ids=[PDF], tags=["NLP"]) == {"changes": [], "revert": []}
    data(api, "tag/edit", mode="set", ids=[OTHER_PDF], tags=["RL"])
    data(api, "tag/edit", mode="remove", ids=[NOTE, OTHER_PDF], tags=["NLP"])
    assert {title: row["tags"] for title, row in items(api).items() if row["tags"]} == {
        "Attention Is All You Need": ["NLP", "強化学習"], "読書メモ": ["強化学習"], "Another paper": ["RL"]}

    # Renaming to a tag in use makes them one, on every item.
    assert len(data(api, "tag/rename", old="強化学習", new="RL", dryRun=True)["changes"]) == 2
    assert data(api, "show", id=NOTE)["tags"] == ["強化学習"]
    data(api, "tag/edit", mode="add", ids=[NOTE], tags=["RL"])
    data(api, "tag/rename", old="強化学習", new="RL")
    assert data(api, "tag/list") == [{"tag": "RL", "items": 3}, {"tag": "NLP", "items": 1}]
    assert data(api, "show", id=NOTE)["tags"] == ["RL"]
    refused(api, "tag/rename", 404, "not-found", old="強化学習", new="RL")

    for body in ({"ids": [TEMPLATE], "tags": ["x"]}, {"ids": [PDF], "tags": [" "]}, {"ids": [PDF], "tags": []}):
        refused(api, "tag/edit", 400, "usage", mode="add", **body)
    refused(api, "tag/edit", 404, "not-found", mode="add", ids=[PDF, DELETED], tags=["x"])
    refused(api, "tag/edit", 404, "not-found", mode="add", ids=[PDF[:8]], tags=["x"])
    assert "x" not in [row["tag"] for row in data(api, "tag/list")]


def test_bibliography(api):
    changed = data(api, "biblio/set", id=PDF, values={"year": "", "doi": "https://doi.org/10.1000/xyz123.", "author": "Vaswani"})
    assert changed["changes"] == [{
        "id": PDF, "title": "Attention Is All You Need", "before": {"bibliography": {"year": "2017", "doi": None}},
        "after": {"bibliography": {"year": None, "doi": "10.1000/xyz123"}}}]
    expected = {"author": "Vaswani", "year": None, "venue": None, "doi": "10.1000/xyz123", "arxiv_id": None}
    assert data(api, "show", id=PDF)["bibliography"] == expected
    refused(api, "biblio/set", 400, "usage", id=PDF, values={"year": "17"})
    refused(api, "biblio/set", 400, "usage", id=NOTE, values={"year": "2017"})  # Only a PDF has one.
    refused(api, "biblio/set", 400, "usage", id=PDF, values={})
    refused(api, "biblio/set", 400, "usage", id=PDF, values={"papeer.summary": "v1"})
    assert data(api, "show", id=PDF)["bibliography"] == expected


def test_apply_saves_every_change_at_once_and_its_revert_undoes_it(api):
    def head():
        with commands_host.reading("Bearer " + TOKEN, None) as (_, repository):
            return repository.read(repository.scope["libraryId"])["heads"]

    before, start = items(api), head()
    entries = [{"id": PDF, "addTags": ["RL"], "removeTags": ["NLP"], "folder": "ML/Transformers",
                "bibliography": {"venue": "NeurIPS", "year": None}},
               {"id": OTHER_PDF, "tags": ["RL"], "folder": "/"}, {"id": NOTE, "folder": TRANSFORMERS},
               {"id": NOTEBOOK, "tags": []}]
    planned = data(api, "apply", entries=entries, dryRun=True)
    assert head() == start and items(api) == before
    applied = data(api, "apply", entries=entries)
    assert applied == planned
    assert [row["id"] for row in applied["changes"]] == [PDF, OTHER_PDF, NOTE]  # The notebook has no tags already.
    assert applied["changes"][0]["before"] == {
        "tags": ["NLP"], "bibliography": {"year": "2017", "venue": None}, "folder": {"id": None, "path": ""}}
    assert applied["changes"][0]["after"] == {
        "tags": ["RL"], "bibliography": {"year": None, "venue": "NeurIPS"}, "folder": {"id": TRANSFORMERS, "path": "ML/Transformers"}}
    # In the folder, in the order given, after what is there.
    assert [row["id"] for row in data(api, "ls", folder="ML/Transformers")] == [PDF, NOTE]
    assert data(api, "show", id=PDF)["bibliography"]["author"] == "Vaswani"
    assert data(api, "show", id=PDF)["summaryId"] == SUMMARY

    data(api, "apply", entries=applied["revert"])
    assert items(api) == before
    assert data(api, "apply", entries=applied["revert"]) == {"changes": [], "revert": []}


def test_apply_reports_every_mistake_and_saves_nothing(api):
    before = items(api)
    answer = refused(api, "apply", 400, "usage", entries=[
        {"id": PDF, "addTags": ["RL"]}, {"id": PDF, "addTags": ["again"]}, {"id": NOTE, "bibliography": {"year": "2017"}},
        {"id": DELETED, "tags": ["x"]}, {"id": OTHER_PDF, "tag": "x"}, {"id": OTHER_PDF, "tags": ["x"], "addTags": ["y"]},
        {"id": SUMMARY, "folder": "/"}, {"id": NOTEBOOK, "folder": "ない"}, {"id": OTHER_PDF}, "x", {"tags": ["x"]},
        {"id": OTHER_PDF, "tags": "x"}, {"id": OTHER_PDF, "folder": " "}])
    assert [(error["entry"], error["code"]) for error in answer["details"]["errors"]] == [
        (2, "usage"), (3, "usage"), (4, "not-found"), (5, "usage"), (6, "usage"), (7, "usage"), (8, "not-found"),
        (9, "usage"), (10, "usage"), (11, "usage"), (12, "usage"), (13, "usage")]
    assert answer["details"]["errors"][1]["id"] == NOTE and "2 件目" in answer["detail"]
    refused(api, "apply", 404, "not-found", entries=[{"id": NOTEBOOK, "folder": "ない"}])
    refused(api, "apply", 400, "usage", entries=[])
    assert items(api) == before


def test_folders(api):
    made = data(api, "folder/create", path="ML/Vision/Detection")
    assert made["path"] == "ML/Vision/Detection"
    assert data(api, "folder/create", path="ML/Vision/Detection") == made
    refused(api, "folder/create", 400, "usage", path="ML//x")
    refused(api, "folder/move", 400, "usage", id=ML, parent="ML/Vision")

    assert data(api, "folder/move", id=made["id"], parent="/", dryRun=True)["path"] == "Detection"
    assert "Detection" not in [folder["path"] for folder in data(api, "folders")]
    assert data(api, "folder/move", id=made["id"], parent="/")["path"] == "Detection"

    preview = data(api, "folder/delete", id=ML, dryRun=True)
    assert preview["folders"][0]["id"] == TRANSFORMERS
    assert ML in [folder["id"] for folder in data(api, "folders")]
    data(api, "folder/delete", id=ML)
    paths = {folder["id"]: folder["path"] for folder in data(api, "folders")}
    assert ML not in paths and paths[TRANSFORMERS] == "Transformers"
    assert items(api)["手書き"]["folder"]["path"] == ""


def test_delete_takes_what_is_owned_and_restore_brings_it_back(api):
    before = items(api)
    preview = data(api, "delete", ids=[PDF], dryRun=True)
    assert preview["deletionId"] is None
    assert [row["id"] for row in preview["items"]] == [PDF, SUMMARY, ATTACHMENT]
    assert items(api) == before
    refused(api, "delete", 404, "not-found", ids=[PDF[:8]])

    deleted = data(api, "delete", ids=[PDF])
    assert [row["id"] for row in deleted["items"]] == [PDF, SUMMARY, ATTACHMENT]
    assert "Attention Is All You Need" not in items(api)
    assert data(api, "show", id=NOTE)["links"] == []
    refused(api, "delete", 404, "not-found", ids=[PDF])

    assert data(api, "restore", deletionId=deleted["deletionId"]) == {"restored": [PDF, SUMMARY, ATTACHMENT]}
    assert items(api).keys() == before.keys()
    refused(api, "restore", 404, "not-found", deletionId=deleted["deletionId"])


def test_a_large_delete_needs_force(api):
    made = [data(api, "note/create", title=f"多数{number}", content="x")["id"] for number in range(21)]
    answer = refused(api, "delete", 400, "usage", ids=made)
    assert len(answer["details"]["items"]) == 21
    assert len(data(api, "delete", ids=made, force=True)["items"]) == 21


def test_writes_refuse_a_target_with_two_versions(api):
    with commands_host.writing("Bearer " + TOKEN, None) as (_, repository):
        for target, batch in (
                (repository.scope["libraryId"], {"kind": "library", "changes": []}),
                (NOTE, {"kind": "markdown", "content": "別の版", "imageResources": []})):
            [head], [state] = repository.read_current([target])[target]
            for number in (1, 2):
                value = {**batch, "id": uid("abababab", number + (0 if batch["kind"] == "library" else 2)),
                         "libraryId": repository.scope["libraryId"], "targetId": target, "parents": [head]}
                if value["kind"] == "library":
                    value["changes"] = [{"type": "put-folder", "folder": {
                        "id": uid("cdcdcdcd", number), "title": f"版{number}", "parentId": None, "position": 9}}]
                assert repository.commit(value)["status"] == "durable"
    for route, body in (("rename", {"id": PDF, "title": "x"}), ("folder/create", {"path": "x"}),
                        ("delete", {"ids": [PDF]}), ("note/create", {"title": "x", "content": "x"}),
                        ("note/append", {"id": NOTE, "content": "x"})):
        refused(api, route, 409, "conflict-unresolved", **body)


@pytest.mark.parametrize("metadata,name,expected", [
    ("A Careful Study of Things", "x.pdf", "A Careful Study of Things"),
    ("Microsoft Word - draft", "x.pdf", None),
    ("paper.tex", "x.pdf", None),
    ("untitled", "x.pdf", None),
    ("arXiv:2101.00001", "x.pdf", None),
    ("深層学習による画像認識", "x.pdf", "深層学習による画像認識"),
    ("same name here", "same name here.pdf", None),
])
def test_pdf_title_from_metadata(metadata, name, expected):
    assert pdf_title.from_metadata(metadata, name) == expected


def test_pdf_title_from_the_large_type_of_page_1():
    lines = [("Journal of Examples", 13.0, 40), ("A Very Long Title of a Paper that", 20.0, 100),
             ("Spans Two Lines*", 20.0, 124), ("Author Name", 12.0, 160)] + [("body " * 12, 10.0, 200 + 12 * n) for n in range(20)]
    assert pdf_title.from_lines(lines) == "A Very Long Title of a Paper that Spans Two Lines"
    assert pdf_title.from_lines([("body " * 12, 10.0, 200)]) is None
