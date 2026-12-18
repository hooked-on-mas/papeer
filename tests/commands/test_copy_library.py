"""Tests for `maint copy-library` (`papeer/commands/copy.py`) and `/api/commands/maint/copy-library`
(docs/restructure-cli.md §5.3).
"""
from contextlib import ExitStack
import hashlib
import json
import sqlite3
import threading
import time
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from _native_owner_api import AUTH, TOKEN, owner_api
from papeer.ai.backends import Cancelled
from papeer.commands import copy as copy_cmd
from papeer.commands import markdown as markdown_cmd
from papeer.commands.catalog import Catalog
from papeer.commands.errors import CommandError
from papeer.infra import paths
from papeer.store import resource_files
from papeer.store.model import canonical_json
from sidecar.host import commands_host
from sidecar.host.canonical_host import authority
from test_commands_read import (
    ATTACHMENT,
    DELETED,
    IMAGE,
    LIBRARY as SOURCE_LIB,
    ML,
    NOTE,
    OTHER_PDF,
    PDF,
    PNG,
    REVISION,
    SUMMARY,
    TRANSFORMERS,
    item,
    markdown,
    seed as seed_source_library,
    uid,
)

TARGET_LIB = uid("90000000")
TARGET_REV = uid("91000000")
BEARER = "Bearer " + TOKEN
DEFAULT_TITLE = "Source Library"
TARGET_TITLE = "Target Library"


def _titles(storage):
    with sqlite3.connect(storage) as db:
        for library, title in ((SOURCE_LIB, DEFAULT_TITLE), (TARGET_LIB, TARGET_TITLE)):
            row = db.execute("SELECT identity,payload FROM canonical_profiles WHERE library=?", (library,)).fetchone()
            db.execute("UPDATE canonical_profiles SET payload=? WHERE identity=?",
                       (canonical_json({**json.loads(row[1]), "title": title}), row[0]))


def _add_target(api):
    from copy import deepcopy
    from _native_owner_api import F
    from papeer.store.edits.datasets import checkpoint_hash
    account, epoch = api.scope["accountId"], "tgt-epoch"
    scope = {"accountId": account, "libraryId": TARGET_LIB, "epoch": epoch}
    identity = {"accountId": account, "libraryId": TARGET_LIB}
    profile = deepcopy(F["profile"]); profile["identity"] = identity; profile["origin"]["installedScope"] = scope
    checkpoint = {"version": 1, "libraryId": TARGET_LIB, "roots": [{"kind": "library", "id": TARGET_LIB, "version": TARGET_REV,
                  "items": [], "folders": [], "links": [], "deletions": []}], "edits": []}
    manifest_id, request_id = str(uuid4()), str(uuid4())
    manifest = {"version": 1, "id": manifest_id, "scope": scope, "checkpointSha256": checkpoint_hash(checkpoint), "resources": []}
    control = {"version": 1, "id": request_id, "identity": identity, "epochs": [epoch], "active": manifest,
               "transition": {"id": request_id, "mode": "initialize", "source": None, "phase": "activated",
                              "publication": {"manifest": manifest, "checkpoint": checkpoint, "checkpointObjectId": str(uuid4())}}}
    key = canonical_json([account, TARGET_LIB])
    with api.connection() as db:
        db.execute("INSERT INTO canonical_profiles VALUES (?,?,?,?,?)", (key, account, TARGET_LIB, None, canonical_json(profile)))
        db.execute("INSERT INTO edit_dataset_controls VALUES (?,?,?,?,?,?)", (key, canonical_json(control), epoch, None, 0, canonical_json([epoch])))
        db.execute("INSERT INTO edit_datasets VALUES (?,?,?)", (canonical_json([account, TARGET_LIB, epoch]), manifest_id, canonical_json(manifest)))
    api.core(scope).initialize({
        "kind": "library", "id": TARGET_LIB, "version": TARGET_REV,
        "items": [], "folders": [], "links": [], "deletions": [],
    })
    return scope


@pytest.fixture
def env(tmp_path, monkeypatch):
    with ExitStack() as stack:
        api = stack.enter_context(owner_api(tmp_path, monkeypatch, SOURCE_LIB, "src-epoch", seed=seed_source_library))
        tgt_scope = _add_target(api)
        _titles(api.path)
        monkeypatch.setattr(commands_host, "authority", authority)
        # Keep both a citation URI and an image resource in NOTE so full copy checks both.
        citation = f"papeer://citation/{SOURCE_LIB}/{PDF}/{uid('55555555', 1)}?backgroundRevision={REVISION}&surface=original"
        image_uri = f"papeer://resource/{IMAGE}?sha256={hashlib.sha256(PNG).hexdigest()}"
        with commands_host.writing(BEARER, SOURCE_LIB) as (_, repo):
            version = repo.read_current([NOTE])[NOTE][0][0]
            markdown_cmd.edit(repo, NOTE, f"# 読書メモ\n\n[参照]({citation})\n\n![図]({image_uri})",
                              expect_version=version)
        yield {"client": api.client, "storage": api.path, "src_scope": api.scope, "tgt_scope": tgt_scope, "stack": stack}


def _open_repos(env):
    stack = env["stack"]
    _, src = stack.enter_context(commands_host.writing(BEARER, SOURCE_LIB))
    _, tgt = stack.enter_context(commands_host.writing(BEARER, TARGET_LIB))
    return src, tgt



def _resources_dir() -> list[str]:
    files, _ = resource_files.ResourceFiles(paths.library_directory()).scan()
    return sorted(files.keys())


def test_copy_library_full_fidelity_citation_rewrite_and_no_duplicate_files(env):
    src_repo, tgt_repo = _open_repos(env)
    before_files = _resources_dir()
    progress_msgs: list[str] = []

    result = copy_cmd.copy_library(src_repo, tgt_repo, progress=progress_msgs.append)
    assert result == {
        "folders": 2,
        "items": 7,  # excludes DELETED, includes PDF, OTHER_PDF, NOTE, SUMMARY, NOTEBOOK, ATTACHMENT, TEMPLATE
        "links": 1,
        "copied": {"folders": 2, "items": 7, "links": 1},
        "skipped": {"folders": 0, "items": 0, "links": 0},
        "verified": True,
        "pcVersionDocuments": [],
    }
    assert any("0/" in msg for msg in progress_msgs)
    assert _resources_dir() == before_files  # Plain SHA-256 files reused without duplicating bytes on disk.

    tgt_catalog = Catalog.load(tgt_repo)
    _, tgt_states = tgt_repo.read_current([TARGET_LIB])[TARGET_LIB]
    assert DELETED not in tgt_catalog.items
    assert tgt_states[0]["deletions"] == []
    assert tgt_catalog.folders[TRANSFORMERS]["parentId"] == ML
    assert tgt_catalog.items[PDF]["tags"] == ["NLP"]
    assert tgt_catalog.items[PDF]["read"] is True
    assert tgt_catalog.items[SUMMARY]["ownerId"] == PDF
    assert tgt_catalog.items[ATTACHMENT]["ownerId"] == PDF
    assert tgt_states[0]["links"] == [{"pdfId": PDF, "noteId": NOTE}]

    # Citation URIs in Markdown are rewritten from SOURCE_LIB to TARGET_LIB; images, annotations & translation kept.
    note_snap = tgt_repo.read_current([NOTE])[NOTE][1][0]
    assert f"papeer://citation/{TARGET_LIB}/" in note_snap["content"]
    assert f"papeer://citation/{SOURCE_LIB}/" not in note_snap["content"]
    assert note_snap["imageResources"] == [{"resourceId": IMAGE, "sha256": hashlib.sha256(PNG).hexdigest()}]

    pdf_snap = tgt_repo.read_current([PDF])[PDF][1][0]
    assert len(pdf_snap["translation"]["pages"]) == 2
    assert len(pdf_snap["pages"][1]["annotations"]) == 4

    # Idempotent re-run skips everything and still verifies cleanly.
    again = copy_cmd.copy_library(src_repo, tgt_repo)
    assert again["copied"] == {"folders": 0, "items": 0, "links": 0}
    assert again["skipped"] == {"folders": 2, "items": 7, "links": 1}
    assert again["verified"] is True


def test_copy_library_unions_multi_head_source_preferring_pc_head_and_surviving_deletions(env):
    src_repo, tgt_repo = _open_repos(env)
    # Create a split on SOURCE_LIB's root:
    # - Peer-imported branch deletes OTHER_PDF, renames PDF to "Peer Title", adds peer_folder + peer_note.
    # - PC-local branch renames PDF to "PC Title", keeps OTHER_PDF live, adds pc_folder.
    base_heads, base_states = src_repo.read_current([SOURCE_LIB])[SOURCE_LIB]
    base_version = base_heads[0]
    base_items = {it["id"]: it for it in base_states[0]["items"]}

    pc_folder_id = uid("11111111", 90)
    peer_folder_id = uid("11111111", 91)
    peer_note_id = uid("bbbbbbbb", 92)
    peer_note_ver = uid("33333333", 92)
    pc_batch_id = uid("77770001")
    peer_batch_id = uid("77770002")

    # Local PC branch commit (receipt has importedBy == []).
    src_repo.commit_built(SOURCE_LIB, lambda _c: {
        "kind": "library", "id": pc_batch_id, "libraryId": SOURCE_LIB, "targetId": SOURCE_LIB,
        "parents": [base_version],
        "changes": [
            {"type": "put-folder", "folder": {"id": pc_folder_id, "title": "PCFolder", "parentId": None, "position": 9}},
            {"type": "put-item", "item": {**base_items[PDF], "title": "PC Title"}},
        ],
    })

    # Imported branch: create peer folder, publish peer_note, then rename/delete on top.
    peer_folder_batch_id = uid("77770004")
    peer_pub_batch_id = uid("77770003")
    src_repo.commit_built(SOURCE_LIB, lambda _c: {
        "kind": "library", "id": peer_folder_batch_id, "libraryId": SOURCE_LIB, "targetId": SOURCE_LIB,
        "parents": [base_version],
        "changes": [{"type": "put-folder", "folder": {"id": peer_folder_id, "title": "PeerFolder", "parentId": None, "position": 10}}],
    })
    peer_item = item(peer_note_id, "markdown", "Peer Note", 9, folder=peer_folder_id)
    peer_pub = {
        "libraryBatch": {
            "kind": "library", "id": peer_pub_batch_id, "libraryId": SOURCE_LIB, "targetId": SOURCE_LIB,
            "parents": [peer_folder_batch_id],
            "changes": [{"type": "put-item", "item": peer_item}],
        },
        "content": markdown(peer_note_id, "From iPad"),
    }
    peer_branch_batch = {
        "kind": "library", "id": peer_batch_id, "libraryId": SOURCE_LIB, "targetId": SOURCE_LIB,
        "parents": [peer_pub_batch_id],
        "changes": [
            {"type": "put-item", "item": {**base_items[PDF], "title": "Peer Title"}},
            {"type": "put-deletion", "deletion": {
                "id": uid("12121299"), "itemIds": [OTHER_PDF], "active": True,
                "observed": [{"targetId": OTHER_PDF, "heads": [REVISION]}],
            }},
        ],
    }
    receipt = src_repo.publish_built(lambda _c: peer_pub)
    assert receipt is not None
    receipt = src_repo.commit_built(SOURCE_LIB, lambda _c: peer_branch_batch)
    # Explicitly tag importedBy so ranker treats peer_batch_id as imported.
    with sqlite3.connect(env["storage"]) as db:
        scope_ns = canonical_json([env["src_scope"]["accountId"], SOURCE_LIB, env["src_scope"]["epoch"]])
        row = db.execute("SELECT receipt FROM edit_batches WHERE scope=? AND id=?", (scope_ns, peer_batch_id)).fetchone()
        rec = json.loads(row[0])
        rec["importedBy"] = ["peer-ipad"]
        db.execute("UPDATE edit_batches SET receipt=? WHERE scope=? AND id=?", (canonical_json(rec), scope_ns, peer_batch_id))
        db.commit()

    assert receipt is not None
    result = copy_cmd.copy_library(src_repo, tgt_repo)
    assert result["verified"] is True

    tgt_catalog = Catalog.load(tgt_repo)
    assert tgt_catalog.items[PDF]["title"] == "PC Title"  # PC head beat imported head.
    assert OTHER_PDF in tgt_catalog.items  # Deleted in peer head, still live in PC head -> kept.
    assert peer_note_id in tgt_catalog.items  # Added on peer head -> included in union.
    assert pc_folder_id in tgt_catalog.folders and peer_folder_id in tgt_catalog.folders
    assert tgt_catalog.items[peer_note_id]["folderId"] == peer_folder_id
    assert peer_note_ver != REVISION  # Unused local variable sanity check only.


def test_copy_library_pc_head_beats_pull_only_peer_head_even_with_smaller_uuid(env):
    """Regression: after `sync --pull-only`, peer batches arrive with upload=='accepted', importedBy==[].
    PC-owned heads (pending or already synced) must still outrank `--pull-only` heads regardless of UUID order.
    """
    src_repo, tgt_repo = _open_repos(env)
    base_heads, base_states = src_repo.read_current([SOURCE_LIB])[SOURCE_LIB]
    base_version = base_heads[0]
    base_items = {it["id"]: it for it in base_states[0]["items"]}

    # Deliberately give peer batch a lexicographically smaller UUID ('0000...') than PC batch ('ffff...').
    peer_batch_id = "00000001-0000-4000-8000-000000000001"
    pc_batch_id = "ffffff01-0000-4000-8000-000000000001"

    src_repo.commit_built(SOURCE_LIB, lambda _c: {
        "kind": "library", "id": pc_batch_id, "libraryId": SOURCE_LIB, "targetId": SOURCE_LIB,
        "parents": [base_version],
        "changes": [{"type": "put-item", "item": {**base_items[PDF], "title": "PC Winner"}}],
    })
    src_repo.commit_built(SOURCE_LIB, lambda _c: {
        "kind": "library", "id": peer_batch_id, "libraryId": SOURCE_LIB, "targetId": SOURCE_LIB,
        "parents": [base_version],
        "changes": [{"type": "put-item", "item": {**base_items[PDF], "title": "Pulled iPad"}}],
    })
    with sqlite3.connect(env["storage"]) as db:
        scope_ns = canonical_json([env["src_scope"]["accountId"], SOURCE_LIB, env["src_scope"]["epoch"]])
        # Simulate `--pull-only` receipt on peer branch: upload='accepted', importedBy=[]
        row = db.execute("SELECT receipt FROM edit_batches WHERE scope=? AND id=?", (scope_ns, peer_batch_id)).fetchone()
        rec = {**json.loads(row[0]), "upload": "accepted", "importedBy": []}
        db.execute("UPDATE edit_batches SET receipt=? WHERE scope=? AND id=?", (canonical_json(rec), scope_ns, peer_batch_id))
        db.commit()

    result = copy_cmd.copy_library(src_repo, tgt_repo)
    assert result["verified"] is True
    assert Catalog.load(tgt_repo).items[PDF]["title"] == "PC Winner"


def test_copy_library_refuses_conflicts_same_library_and_mismatches_before_writing(env):
    src_repo, tgt_repo = _open_repos(env)

    # 1. Same library refused.
    with pytest.raises(CommandError) as exc:
        copy_cmd.plan_copy(src_repo, src_repo)
    assert exc.value.code == "usage"

    # 2. Source item with 2 heads -> conflict-unresolved BEFORE writing anything to target.
    base_ver = src_repo.read_current([NOTE])[NOTE][0][0]
    src_repo.commit_built(NOTE, lambda _c: {
        "kind": "markdown", "id": uid("66660001"), "libraryId": SOURCE_LIB, "targetId": NOTE,
        "parents": [base_ver], "content": "Branch A", "imageResources": [],
    })
    src_repo.commit_built(NOTE, lambda _c: {
        "kind": "markdown", "id": uid("66660002"), "libraryId": SOURCE_LIB, "targetId": NOTE,
        "parents": [base_ver], "content": "Branch B", "imageResources": [],
    })
    with pytest.raises(CommandError) as exc:
        copy_cmd.copy_library(src_repo, tgt_repo)
    assert exc.value.code == "conflict-unresolved"
    assert [doc["id"] for doc in exc.value.details["documents"]] == [NOTE]
    assert Catalog.load(tgt_repo).items == {}  # Nothing written to target.

    # Resolve source item conflict so we can test target mismatch.
    heads, _ = src_repo.read_current([NOTE])[NOTE]
    res_id = uid("66660003")
    src_repo.commit_built(NOTE, lambda c: {
        "kind": "resolution", "id": res_id, "libraryId": SOURCE_LIB, "targetId": NOTE,
        "parents": sorted(heads), "snapshot": {**markdown(NOTE, "Merged"), "version": res_id},
    })

    # Pre-seed target with conflicting folder id before copy -> conflict with details.mismatches.
    tgt_repo.commit_built(TARGET_LIB, lambda c: {
        "kind": "library", "id": str(uuid4()), "libraryId": TARGET_LIB, "targetId": TARGET_LIB,
        "parents": c(TARGET_LIB)[0],
        "changes": [{"type": "put-folder", "folder": {"id": ML, "title": "Different", "parentId": None, "position": 0}}],
    })
    # 4. Target mismatch -> conflict with details.mismatches BEFORE writing.
    with pytest.raises(CommandError) as exc:
        copy_cmd.copy_library(src_repo, tgt_repo)
    assert exc.value.code == "conflict"
    assert any(m["kind"] == "folder" and m["id"] == ML for m in exc.value.details["mismatches"])

    # 5. Target library root with 2 heads -> conflict-unresolved.
    other_folder = uid("11111111", 88)
    tgt_repo.commit_built(TARGET_LIB, lambda _c: {
        "kind": "library", "id": str(uuid4()), "libraryId": TARGET_LIB, "targetId": TARGET_LIB,
        "parents": [TARGET_REV],
        "changes": [{"type": "put-folder", "folder": {"id": other_folder, "title": "Branch B", "parentId": None, "position": 1}}],
    })
    with pytest.raises(CommandError) as exc:
        copy_cmd.plan_copy(src_repo, tgt_repo)
    assert exc.value.code == "conflict-unresolved"

    # 6. Item present in target only in an active deletion -> conflict (`deleted-in-target`), not skipped.
    tgt_heads, _ = tgt_repo.read_current([TARGET_LIB])[TARGET_LIB]
    tgt_res_id = uid("66660009")
    tgt_repo.commit_built(TARGET_LIB, lambda _c: {
        "kind": "resolution", "id": tgt_res_id, "libraryId": TARGET_LIB, "targetId": TARGET_LIB,
        "parents": sorted(tgt_heads),
        "snapshot": {"kind": "library", "id": TARGET_LIB, "version": tgt_res_id,
                     "items": [], "folders": [], "links": [], "deletions": []},
    })
    src_summary = Catalog.load(src_repo).items[SUMMARY]
    src_summary_snap = src_repo.read_current([SUMMARY])[SUMMARY][1][0]
    tgt_repo.publish_built(lambda c: {
        "libraryBatch": {"kind": "library", "id": str(uuid4()), "libraryId": TARGET_LIB, "targetId": TARGET_LIB,
                         "parents": c(TARGET_LIB)[0],
                         "changes": [{"type": "put-item", "item": {**src_summary, "ownerId": None}}]},
        "content": src_summary_snap,
    })
    tgt_repo.commit_built(TARGET_LIB, lambda c: {
        "kind": "library", "id": str(uuid4()), "libraryId": TARGET_LIB, "targetId": TARGET_LIB,
        "parents": c(TARGET_LIB)[0],
        "changes": [{"type": "put-deletion", "deletion": {
            "id": uid("12121288"), "itemIds": [SUMMARY], "active": True,
            "observed": [{"targetId": SUMMARY, "heads": [src_summary_snap["version"]]}],
        }}],
    })
    with pytest.raises(CommandError) as exc:
        copy_cmd.plan_copy(src_repo, tgt_repo)
    assert exc.value.code == "conflict"
    assert any(m["id"] == SUMMARY and m["reason"] == "deleted-in-target" for m in exc.value.details["mismatches"])


def test_copy_library_cancel_is_resumable_and_route_runs_background_job(env):
    src_repo, tgt_repo = _open_repos(env)
    plan = copy_cmd.plan_copy(src_repo, tgt_repo)
    cancel = threading.Event()
    calls = [0]

    def on_progress(_msg: str) -> None:
        calls[0] += 1
        if calls[0] >= 3:
            cancel.set()

    with pytest.raises(Cancelled):
        copy_cmd.execute_copy(src_repo, tgt_repo, plan, cancel=cancel, progress=on_progress)

    # Partial progress exists in target; re-running via the sidecar route skips copied parts and finishes.
    client: TestClient = env["client"]
    start = client.post("/api/commands/maint/copy-library",
                        json={"source": DEFAULT_TITLE, "target": TARGET_TITLE}, headers=AUTH)
    assert start.status_code == 200, start.text
    job_id = start.json()["data"]["jobId"]

    deadline = time.monotonic() + 10.0
    job = None
    while time.monotonic() < deadline:
        job = client.get(f"/api/jobs/{job_id}", headers=AUTH).json()
        if not job["running"]:
            break
        time.sleep(0.05)
    assert job is not None and job["status"] == "succeeded", job
    assert job["result"]["verified"] is True
    assert job["result"]["skipped"]["folders"] == 2
    assert job["result"]["skipped"]["items"] >= 1
    assert job["result"]["copied"]["items"] + job["result"]["skipped"]["items"] == 7


def test_copy_library_take_pc_version_copies_the_pc_head_and_stays_correct_on_rerun(env):
    src_repo, tgt_repo = _open_repos(env)
    base_ver = src_repo.read_current([NOTE])[NOTE][0][0]
    # The pulled iPad branch has the smaller ID, so only the ranking can make the PC branch win.
    peer_batch, pc_batch = "00000001-0000-4000-8000-000000000002", "ffffff01-0000-4000-8000-000000000002"
    for batch_id, text in ((peer_batch, "From iPad"), (pc_batch, "From PC")):
        src_repo.commit_built(NOTE, lambda _c, batch_id=batch_id, text=text: {
            "kind": "markdown", "id": batch_id, "libraryId": SOURCE_LIB, "targetId": NOTE,
            "parents": [base_ver], "content": text, "imageResources": [],
        })
    with sqlite3.connect(env["storage"]) as db:
        scope_ns = canonical_json([env["src_scope"]["accountId"], SOURCE_LIB, env["src_scope"]["epoch"]])
        row = db.execute("SELECT receipt FROM edit_batches WHERE scope=? AND id=?", (scope_ns, peer_batch)).fetchone()
        receipt = {**json.loads(row[0]), "upload": "accepted", "importedBy": []}
        db.execute("UPDATE edit_batches SET receipt=? WHERE scope=? AND id=?",
                   (canonical_json(receipt), scope_ns, peer_batch))
        db.commit()
    note_title = Catalog.load(src_repo).items[NOTE]["title"]

    with pytest.raises(CommandError) as exc:
        copy_cmd.copy_library(src_repo, tgt_repo)
    assert exc.value.code == "conflict-unresolved"
    assert note_title in str(exc.value) and NOTE in str(exc.value)
    assert "--take-pc-version" in exc.value.hint and "バックアップ" in exc.value.hint
    assert Catalog.load(tgt_repo).items == {}

    # Once the PC's version has been sent, nothing says which version is the PC's: still stopped.
    with sqlite3.connect(env["storage"]) as db:
        before = db.execute("SELECT receipt FROM edit_batches WHERE scope=? AND id=?", (scope_ns, pc_batch)).fetchone()[0]
        db.execute("UPDATE edit_batches SET receipt=? WHERE scope=? AND id=?",
                   (canonical_json({**json.loads(before), "upload": "accepted"}), scope_ns, pc_batch))
        db.commit()
    with pytest.raises(CommandError) as exc:
        copy_cmd.copy_library(src_repo, tgt_repo, take_pc_version=True)
    assert exc.value.code == "conflict-unresolved"
    with sqlite3.connect(env["storage"]) as db:
        db.execute("UPDATE edit_batches SET receipt=? WHERE scope=? AND id=?", (before, scope_ns, pc_batch))
        db.commit()

    # Stop in the middle, then finish through the route (the job's result keeps the list).
    cancel = threading.Event()
    calls = [0]

    def on_progress(_msg: str) -> None:
        calls[0] += 1
        if calls[0] >= 3:
            cancel.set()

    with pytest.raises(Cancelled):
        copy_cmd.copy_library(src_repo, tgt_repo, cancel=cancel, progress=on_progress, take_pc_version=True)
    client: TestClient = env["client"]
    start = client.post("/api/commands/maint/copy-library",
                        json={"source": DEFAULT_TITLE, "target": TARGET_TITLE, "takePcVersion": True}, headers=AUTH)
    assert start.status_code == 200, start.text
    job_url = f"/api/jobs/{start.json()['data']['jobId']}"
    deadline = time.monotonic() + 10.0
    while (job := client.get(job_url, headers=AUTH).json())["running"] and time.monotonic() < deadline:
        time.sleep(0.05)
    assert job["status"] == "succeeded", job
    assert job["result"]["pcVersionDocuments"] == [{"id": NOTE, "title": note_title}]
    assert tgt_repo.read_current([NOTE])[NOTE][1][0]["content"] == "From PC"

    again = copy_cmd.copy_library(src_repo, tgt_repo, take_pc_version=True)
    assert again["copied"] == {"folders": 0, "items": 0, "links": 0}
    assert again["pcVersionDocuments"] == [{"id": NOTE, "title": note_title}]
    assert len(src_repo.read_current([NOTE])[NOTE][0]) == 2  # The source keeps both versions.
    with pytest.raises(CommandError) as exc:  # Without the flag it still stops.
        copy_cmd.copy_library(src_repo, tgt_repo)
    assert exc.value.code == "conflict-unresolved"
