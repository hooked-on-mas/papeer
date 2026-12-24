"""The rules the CLI shares with the window, against the fixture frontend/tests/libraryCommandFixtures.test.ts
makes from the TypeScript code: which items a delete takes, how a folder is removed, what tags and bibliography
become, and how an AI translation or summary is registered."""
import json
from pathlib import Path

import pytest

from papeer.commands import ai_results, item_edits
from papeer.commands.errors import CommandError
from papeer.commands.library_ops import delete_changes, delete_targets, folder_removal
from papeer.store.model import apply_batch

FIXTURE = json.loads((Path(__file__).parents[1] / "fixtures" / "library-commands.json").read_text("utf-8"))
DELETION = FIXTURE["deletion"]


@pytest.mark.parametrize("case", DELETION["cases"], ids=lambda case: "+".join(key[-2:] for key in case["ids"]))
def test_delete_targets_and_changes(case):
    library = DELETION["library"]
    targets = delete_targets(library, case["ids"])
    assert targets == case["targets"]
    heads = {key: [DELETION["head"]] for key in targets}
    assert delete_changes(library, targets, DELETION["deletionId"], heads) == case["changes"]


@pytest.mark.parametrize("case", DELETION["folderRemoval"], ids=lambda case: case["folderId"][-2:])
def test_folder_removal(case):
    assert folder_removal(DELETION["library"], case["folderId"]) == case["changes"]


def or_none(make):
    try:
        return make()
    except CommandError:
        return None


def test_tags_and_bibliography():
    edits = FIXTURE["itemEdits"]
    for case in edits["tags"]:
        mode = case["mode"]
        assert or_none(lambda: item_edits.edited_tags(
            edits["current"], mode, item_edits.checked_tags(case["tags"], removing=mode == "remove"))) == case["expected"], case
    for case in edits["bibliography"]:
        assert or_none(lambda: item_edits.bibliography_value(case["field"], case["value"])) == case["expected"], case


@pytest.mark.parametrize("case", FIXTURE["translation"], ids=lambda case: case["name"])
def test_translation_registration(case):
    document = case["document"]
    mapping = ai_results.translation_mapping(document["pages"], case["resourceId"], case["translated"], case["count"])
    assert mapping == case["mapping"]
    lost = ai_results.lost_translation_pages(document, mapping)
    assert lost == case["lostPages"]
    assert bool(lost or ai_results.translation_annotations(document)) == case["needsConfirmation"]

    version = "99999999-0000-4000-8000-000000000001"
    expected = case["registered"]
    change = ai_results.translation_change(document, mapping, "99999999-0000-4000-8000-000000000002", "f" * 64,
                                           expected["pages"], version)
    translation = change["translation"]
    assert [{"widthPt": page["widthPt"], "heightPt": page["heightPt"], "pdfPage": page["background"]["pdfPage"],
             "annotations": len(page["annotations"])} for page in translation["pages"]] == expected["pages"]
    ids = [page["id"] for page in translation["pages"]]
    assert [{"original": binding["original"], "page": ids.index(binding["candidates"][0]["pageId"])}
            for binding in translation["bindings"]] == expected["bindings"]
    # The edit model takes the change on the document it was made from.
    applied = apply_batch(document, {"kind": "document", "id": version, "libraryId": document["id"],
                                     "targetId": document["id"], "parents": [document["version"]], "changes": [change]})
    assert applied["translation"]["revision"] == version


def test_summary_rewrite():
    summary = FIXTURE["summary"]
    assert ai_results.summary_image_names(summary["article"]) == summary["imageNames"]
    content = ai_results.rewrite_summary(summary["article"], paper_key=summary["paperKey"], images=summary["images"],
                                         citation=lambda number: summary["citations"].get(str(number)))
    assert content == summary["expected"]
