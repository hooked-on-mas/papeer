"""Copy a library's live state into another library (docs/restructure-cli.md §5.3).

Copies live folders, items (PDF, notebook, markdown, attachment), links, current snapshots
(annotations, translations, images), and resource files via Repository publications.
Deleted items, deletion records, and Undo history are omitted.
"""
from __future__ import annotations

from collections.abc import Callable
from copy import deepcopy
from typing import Any

from papeer.ai.backends import Cancelled
from papeer.commands.changes import library_batch, only_head, reader, refusals
from papeer.commands.errors import CommandError
from papeer.store.model import all_document_pages

_BATCH_CHUNK = 50


def _check_cancelled(cancel: Any) -> None:
    if cancel is not None and cancel.is_set():
        raise Cancelled()


def _report(progress: Callable[[str], None] | None, label: str, done: int, total: int) -> None:
    if progress is not None:
        progress(f"{label} ({done}/{total})")


def _head_rank(head: str, receipts_by_id: dict[str, dict[str, Any]], root_version: str) -> int:
    """Rank PC-owned heads ahead of peer-imported heads (including `--pull-only` arrivals).

    - 0: unsent PC-local commits (`upload == "pending"`).
    - 1: initial root snapshot.
    - 2: uploaded/acknowledged batches (`importedBy` non-empty).
    - 3: pulled unacknowledged batches (`upload == "accepted"` with empty `importedBy`, e.g. `sync --pull-only`).
    """
    receipt = receipts_by_id.get(head)
    if receipt is None:
        return 1 if head == root_version else 3
    if receipt.get("upload") == "pending":
        return 0
    return 2 if receipt.get("importedBy") else 3


def _rank_source_heads(source_repo: Any, source_id: str) -> list[tuple[str, dict[str, Any]]]:
    current = source_repo.read_current([source_id]).get(source_id)
    if current is None:
        raise CommandError("not-found", "複製元の資料一覧がこの PC にありません。")
    heads, states = current
    view = source_repo.read(source_id)
    receipts_by_id = {r["id"]: r for r in view["receipts"]}
    root_version = view["checkpoint"]["root"]["version"]
    pairs = list(zip(heads, states, strict=True))
    pairs.sort(key=lambda pair: (_head_rank(pair[0], receipts_by_id, root_version), pair[0]))
    return pairs


def _unsent_state(source_repo: Any, source_id: str) -> dict[str, Any] | None:
    """The only version this PC has not sent yet, or None. Any other version may be another device's:
    a receipt does not say which device wrote it."""
    receipts = {r["id"]: r for r in source_repo.read(source_id)["receipts"]}
    heads, states = source_repo.read_current([source_id])[source_id]
    unsent = [state for head, state in zip(heads, states, strict=True)
              if receipts.get(head, {}).get("upload") == "pending"]
    return unsent[0] if len(unsent) == 1 else None


def _active_deleted_ids(state: dict[str, Any]) -> set[str]:
    return {iid for rec in state.get("deletions", ()) if rec.get("active") for iid in rec.get("itemIds", ())}


def _merge_source_catalog(ranked_heads: list[tuple[str, dict[str, Any]]]) -> dict[str, dict[str, dict[str, Any]]]:
    folders: dict[str, dict[str, Any]] = {}
    items: dict[str, dict[str, Any]] = {}
    raw_links: dict[str, dict[str, Any]] = {}

    for _head, state in ranked_heads:
        for folder in state["folders"]:
            if folder["id"] not in folders:
                folders[folder["id"]] = deepcopy(folder)
        deleted = _active_deleted_ids(state)
        for item in state["items"]:
            if item["id"] not in deleted and item["id"] not in items:
                items[item["id"]] = deepcopy(item)
        for link in state["links"]:
            key = f"{link['pdfId']}:{link['noteId']}"
            if key not in raw_links:
                raw_links[key] = deepcopy(link)

    for folder in folders.values():
        parent_id = folder.get("parentId")
        if parent_id is not None and parent_id not in folders:
            folder["parentId"] = None

    for item in items.values():
        if item.get("folderId") is not None and item["folderId"] not in folders:
            item["folderId"] = None
        if item.get("ownerId") is not None and item["ownerId"] not in items:
            item["ownerId"] = None

    links = {
        key: link for key, link in raw_links.items()
        if link["pdfId"] in items and link["noteId"] in items
    }
    return {"folders": folders, "items": items, "links": links}


def _collect_item_resources(item: dict[str, Any], content: dict[str, Any] | None) -> list[str]:
    ids: list[str] = []
    if item.get("resourceId"):
        ids.append(item["resourceId"])
    if content is None:
        return ids
    if content["kind"] == "document":
        for page in all_document_pages(content):
            bg = page["background"]
            if bg["kind"] == "pdf":
                ids.append(bg["resourceId"])
    elif content["kind"] == "markdown":
        for image in content.get("imageResources", ()):
            ids.append(image["resourceId"])
    return sorted(set(ids))


def _rewrite_content(content: dict[str, Any], source_id: str, target_id: str) -> dict[str, Any]:
    copied = deepcopy(content)
    if copied["kind"] == "markdown":
        copied["content"] = copied["content"].replace(
            f"papeer://citation/{source_id}/",
            f"papeer://citation/{target_id}/",
        )
    return copied


def _topo_depth(record_id: str, records: dict[str, dict[str, Any]], parent_field: str) -> int:
    seen: set[str] = set()
    cur: str | None = record_id
    depth = 0
    while cur is not None and cur in records and cur not in seen:
        seen.add(cur)
        parent = records[cur].get(parent_field)
        if parent is None or parent not in records:
            break
        depth += 1
        cur = parent
    return depth


def _order_folders(folders: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        folders.values(),
        key=lambda f: (_topo_depth(f["id"], folders, "parentId"), f["position"], f["id"]),
    )


def _order_items(items: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        items.values(),
        key=lambda it: (_topo_depth(it["id"], items, "ownerId"), it["position"], it["id"]),
    )


def _check_source_contents(
    source_repo: Any,
    items: dict[str, dict[str, Any]],
    source_id: str,
    target_id: str,
    *,
    take_pc_version: bool,
) -> tuple[dict[str, dict[str, Any]], list[dict[str, str]]]:
    """(content to copy by item id, the documents whose PC-preferred version was taken out of several)."""
    non_attachment_ids = [iid for iid, item in items.items() if item["kind"] != "attachment"]
    current = source_repo.read_current(non_attachment_ids) if non_attachment_ids else {}
    conflicts: list[dict[str, Any]] = []
    missing: list[dict[str, Any]] = []
    contents: dict[str, dict[str, Any]] = {}
    taken: list[dict[str, str]] = []

    for iid in sorted(non_attachment_ids):
        item = items[iid]
        found = current.get(iid)
        if found is None:
            missing.append({"id": iid, "title": item["title"], "kind": item["kind"]})
            continue
        heads, states = found
        if len(heads) > 1:
            unsent = _unsent_state(source_repo, iid) if take_pc_version else None
            if unsent is None:
                conflicts.append({
                    "id": iid,
                    "title": item["title"],
                    "kind": item["kind"],
                    "currentVersions": list(heads),
                })
                continue
            states = [unsent]
            taken.append({"id": iid, "title": item["title"]})
        contents[iid] = _rewrite_content(states[0], source_id, target_id)

    if conflicts:
        listed = "".join(f"\n  - {doc['title']}（{doc['id']}）" for doc in conflicts)
        raise CommandError(
            "conflict-unresolved",
            f"複製元に複数の版がある資料が {len(conflicts)} 件あります（競合）。{listed}",
            hint="一覧を確かめてから --take-pc-version を付けて実行すると、PC で未送信の版が1つだけの資料はその版を写します。"
                 "それでも残る資料は、どれがどの端末の版か決められないので、複製元の版を選んでから実行します。"
                 "使わなかった版は複製元のライブラリに残ります（切り替え前に PC が受け取っていた版はバックアップにもあります）。",
            details={"documents": conflicts},
        )
    if missing:
        raise CommandError(
            "not-found",
            f"複製元に内容のない資料が {len(missing)} 件あります。",
            hint="複製元のライブラリを同期してから、もう一度実行してください。",
            details={"missing": missing},
        )
    return contents, taken


def _collect_all_resources(
    items: dict[str, dict[str, Any]],
    contents: dict[str, dict[str, Any]],
) -> list[str]:
    all_ids: set[str] = set()
    for iid, item in items.items():
        all_ids.update(_collect_item_resources(item, contents.get(iid)))
    return sorted(all_ids)


def _compare_target_and_resources(
    source_repo: Any,
    target_repo: Any,
    planned_folders: list[dict[str, Any]],
    planned_items: list[dict[str, Any]],
    planned_contents: dict[str, dict[str, Any]],
    planned_links: list[dict[str, Any]],
    all_resource_ids: list[str],
    target_state: dict[str, Any],
) -> dict[str, Any]:
    target_folders = {f["id"]: f for f in target_state["folders"]}
    target_items = {it["id"]: it for it in target_state["items"]}
    target_deleted = _active_deleted_ids(target_state)
    target_links = {f"{lk['pdfId']}:{lk['noteId']}": lk for lk in target_state["links"]}

    non_attachment_ids = [it["id"] for it in planned_items if it["kind"] != "attachment"]
    target_contents = target_repo.read_current(non_attachment_ids) if non_attachment_ids else {}

    source_hashes = source_repo.resource_hashes(all_resource_ids) if all_resource_ids else {}
    target_hashes = target_repo.resource_hashes(all_resource_ids) if all_resource_ids else {}

    mismatches: list[dict[str, Any]] = []
    missing_source_resources = [rid for rid in all_resource_ids if rid not in source_hashes]
    if missing_source_resources:
        raise CommandError(
            "not-found",
            f"複製元の資料ファイルが {len(missing_source_resources)} 件見つかりません。",
            hint="複製元で `maint verify` または同期を実行してください。",
            details={"missingResources": missing_source_resources},
        )

    for rid in all_resource_ids:
        if rid in target_hashes:
            if target_hashes[rid] != source_hashes[rid]:
                mismatches.append({"kind": "resource", "id": rid, "reason": "hash-mismatch"})
            else:
                src_meta = source_repo.resource_metadata(rid)
                tgt_meta = target_repo.resource_metadata(rid)
                if src_meta != tgt_meta:
                    mismatches.append({"kind": "resource", "id": rid, "reason": "metadata-mismatch"})

    missing_folders: list[dict[str, Any]] = []
    skip_folders: list[str] = []
    for folder in planned_folders:
        existing = target_folders.get(folder["id"])
        if existing is None:
            missing_folders.append(folder)
        elif existing != folder:
            mismatches.append({"kind": "folder", "id": folder["id"], "title": folder["title"], "reason": "different"})
        else:
            skip_folders.append(folder["id"])

    missing_items: list[dict[str, Any]] = []
    skip_items: list[str] = []
    for item in planned_items:
        iid = item["id"]
        existing = target_items.get(iid)
        content = planned_contents.get(iid)
        tgt_content_entry = target_contents.get(iid)
        if iid in target_deleted:
            mismatches.append({"kind": "item", "id": iid, "title": item["title"], "reason": "deleted-in-target"})
            continue
        if existing is None:
            if tgt_content_entry is not None:
                mismatches.append({"kind": "item", "id": iid, "title": item["title"], "reason": "content-already-exists"})
            else:
                missing_items.append(item)
            continue
        if existing != item:
            mismatches.append({"kind": "item", "id": iid, "title": item["title"], "reason": "item-different"})
            continue
        if item["kind"] != "attachment":
            if tgt_content_entry is None:
                mismatches.append({"kind": "item", "id": iid, "title": item["title"], "reason": "content-missing"})
                continue
            tgt_heads, tgt_states = tgt_content_entry
            if len(tgt_heads) > 1:
                mismatches.append({"kind": "item", "id": iid, "title": item["title"], "reason": "content-conflict"})
                continue
            if tgt_states[0] != content:
                mismatches.append({"kind": "item", "id": iid, "title": item["title"], "reason": "content-different"})
                continue
        skip_items.append(iid)

    missing_links: list[dict[str, Any]] = []
    skip_links: list[str] = []
    for link in planned_links:
        key = f"{link['pdfId']}:{link['noteId']}"
        existing = target_links.get(key)
        if existing is None:
            missing_links.append(link)
        elif existing != link:
            mismatches.append({"kind": "link", "id": key, "reason": "different"})
        else:
            skip_links.append(key)

    if mismatches:
        raise CommandError(
            "conflict",
            f"複製先に内容が異なる項目が {len(mismatches)} 件あります。",
            hint="新しい空の複製先ライブラリを指定するか、競合している項目を確認してください。",
            details={"mismatches": mismatches},
        )

    return {
        "missing_folders": missing_folders,
        "skip_folders": skip_folders,
        "missing_items": missing_items,
        "skip_items": skip_items,
        "missing_links": missing_links,
        "skip_links": skip_links,
        "source_hashes": source_hashes,
    }


def plan_copy(source_repo: Any, target_repo: Any, *, take_pc_version: bool = False) -> dict[str, Any]:
    """Validate source & target libraries and compute what needs to be copied (never writes)."""
    if source_repo.scope == target_repo.scope:
        raise CommandError("usage", "同じライブラリには複製できません。")

    target_id = target_repo.scope["libraryId"]
    _, target_state = only_head(reader(target_repo), target_id, "複製先の資料一覧")

    source_id = source_repo.scope["libraryId"]
    ranked_heads = _rank_source_heads(source_repo, source_id)
    merged = _merge_source_catalog(ranked_heads)

    planned_folders = _order_folders(merged["folders"])
    planned_items = _order_items(merged["items"])
    planned_links = [merged["links"][k] for k in sorted(merged["links"])]
    planned_contents, pc_version_documents = _check_source_contents(
        source_repo, merged["items"], source_id, target_id, take_pc_version=take_pc_version)
    all_resource_ids = _collect_all_resources(merged["items"], planned_contents)

    diff = _compare_target_and_resources(
        source_repo,
        target_repo,
        planned_folders,
        planned_items,
        planned_contents,
        planned_links,
        all_resource_ids,
        target_state,
    )
    return {
        "source_id": source_id,
        "target_id": target_id,
        "planned_folders": planned_folders,
        "planned_items": planned_items,
        "planned_contents": planned_contents,
        "planned_links": planned_links,
        "all_resource_ids": all_resource_ids,
        "pc_version_documents": pc_version_documents,
        **diff,
    }


def _copy_folders(
    target_repo: Any,
    target_id: str,
    missing_folders: list[dict[str, Any]],
    *,
    cancel: Any,
    progress: Callable[[str], None] | None,
    done: int,
    total: int,
) -> tuple[int, int]:
    copied = 0
    for start in range(0, len(missing_folders), _BATCH_CHUNK):
        _check_cancelled(cancel)
        chunk = missing_folders[start : start + _BATCH_CHUNK]
        written = [0]

        def build(
            current: Callable[[str], tuple],
            chunk: list[dict[str, Any]] = chunk,
            written: list[int] = written,
        ) -> dict[str, Any] | None:
            version, state = only_head(current, target_id, "複製先の資料一覧")
            existing = {f["id"]: f for f in state["folders"]}
            changes: list[dict[str, Any]] = []
            for folder in chunk:
                prev = existing.get(folder["id"])
                if prev is not None:
                    if prev != folder:
                        raise CommandError("conflict", f"複製先のフォルダー「{folder['title']}」の内容が一致しません。")
                    continue
                changes.append({"type": "put-folder", "folder": deepcopy(folder)})
            written[0] = len(changes)
            return library_batch(target_id, version, changes) if changes else None

        with refusals():
            receipt = target_repo.commit_built(target_id, build)
        if receipt is not None:
            copied += written[0]
        done += len(chunk)
        _report(progress, "フォルダーを複製しています", done, total)
    return copied, done


def _ensure_item_resources(
    source_repo: Any,
    target_repo: Any,
    item: dict[str, Any],
    content: dict[str, Any] | None,
) -> None:
    res_ids = _collect_item_resources(item, content)
    if not res_ids:
        return
    target_hashes = target_repo.resource_hashes(res_ids)
    for rid in res_ids:
        src_meta = source_repo.resource_metadata(rid)
        if src_meta is None:
            raise CommandError("not-found", f"複製元の資料ファイルが見つかりません（{rid}）。")
        if rid in target_hashes:
            if target_hashes[rid] != src_meta["sha256"]:
                raise CommandError("conflict", f"複製先の資料ファイル（{rid}）が別の内容です。")
            continue
        loaded = source_repo.read_resource(rid)
        if loaded is None:
            raise CommandError("not-found", f"複製元の資料ファイルが見つかりません（{rid}）。")
        meta = loaded["metadata"]
        with refusals():
            target_repo.store_resource(rid, meta["sha256"], meta["mediaType"], loaded["bytes"], expected=meta)


def _copy_items(
    source_repo: Any,
    target_repo: Any,
    target_id: str,
    missing_items: list[dict[str, Any]],
    planned_contents: dict[str, dict[str, Any]],
    *,
    cancel: Any,
    progress: Callable[[str], None] | None,
    done: int,
    total: int,
) -> tuple[int, int]:
    copied = 0
    for item in missing_items:
        _check_cancelled(cancel)
        content = planned_contents.get(item["id"])
        _ensure_item_resources(source_repo, target_repo, item, content)

        def build(
            current: Callable[[str], tuple],
            item: dict[str, Any] = item,
            content: dict[str, Any] | None = content,
        ) -> dict[str, Any] | None:
            version, state = only_head(current, target_id, "複製先の資料一覧")
            existing = {it["id"]: it for it in state["items"]}
            prev = existing.get(item["id"])
            if prev is not None:
                if prev != item:
                    raise CommandError("conflict", f"複製先の資料「{item['title']}」の内容が一致しません。")
                return None
            pub: dict[str, Any] = {
                "libraryBatch": library_batch(target_id, version, [{"type": "put-item", "item": deepcopy(item)}]),
            }
            if content is not None:
                pub["content"] = deepcopy(content)
            return pub

        with refusals():
            receipt = target_repo.publish_built(build)
        if receipt is not None:
            copied += 1
        done += 1
        _report(progress, f"資料を複製しています: {item['title']}", done, total)
    return copied, done


def _copy_links(
    target_repo: Any,
    target_id: str,
    missing_links: list[dict[str, Any]],
    *,
    cancel: Any,
    progress: Callable[[str], None] | None,
    done: int,
    total: int,
) -> tuple[int, int]:
    copied = 0
    for start in range(0, len(missing_links), _BATCH_CHUNK):
        _check_cancelled(cancel)
        chunk = missing_links[start : start + _BATCH_CHUNK]
        written = [0]

        def build(
            current: Callable[[str], tuple],
            chunk: list[dict[str, Any]] = chunk,
            written: list[int] = written,
        ) -> dict[str, Any] | None:
            version, state = only_head(current, target_id, "複製先の資料一覧")
            existing = {f"{lk['pdfId']}:{lk['noteId']}": lk for lk in state["links"]}
            changes: list[dict[str, Any]] = []
            for link in chunk:
                key = f"{link['pdfId']}:{link['noteId']}"
                prev = existing.get(key)
                if prev is not None:
                    if prev != link:
                        raise CommandError("conflict", f"複製先のリンク（{key}）が一致しません。")
                    continue
                changes.append({"type": "add-link", "link": deepcopy(link)})
            written[0] = len(changes)
            return library_batch(target_id, version, changes) if changes else None

        with refusals():
            receipt = target_repo.commit_built(target_id, build)
        if receipt is not None:
            copied += written[0]
        done += len(chunk)
        _report(progress, "リンクを複製しています", done, total)
    return copied, done


def _verify_copy(target_repo: Any, plan: dict[str, Any]) -> None:
    target_id = plan["target_id"]
    _, target_state = only_head(reader(target_repo), target_id, "複製先の資料一覧")

    target_folders = {f["id"]: f for f in target_state["folders"]}
    target_items = {it["id"]: it for it in target_state["items"]}
    target_deleted = _active_deleted_ids(target_state)
    target_links = {f"{lk['pdfId']}:{lk['noteId']}": lk for lk in target_state["links"]}

    errors: list[dict[str, Any]] = []
    for folder in plan["planned_folders"]:
        if target_folders.get(folder["id"]) != folder:
            errors.append({"kind": "folder", "id": folder["id"]})

    planned_contents = plan["planned_contents"]
    non_attachment_ids = [it["id"] for it in plan["planned_items"] if it["kind"] != "attachment"]
    target_contents = target_repo.read_current(non_attachment_ids) if non_attachment_ids else {}

    for item in plan["planned_items"]:
        iid = item["id"]
        if iid in target_deleted or target_items.get(iid) != item:
            errors.append({"kind": "item", "id": iid, "reason": "catalog-mismatch"})
            continue
        if item["kind"] != "attachment":
            found = target_contents.get(iid)
            if found is None or len(found[0]) != 1 or found[1][0] != planned_contents[iid]:
                errors.append({"kind": "item", "id": iid, "reason": "content-mismatch"})

    for link in plan["planned_links"]:
        key = f"{link['pdfId']}:{link['noteId']}"
        if target_links.get(key) != link:
            errors.append({"kind": "link", "id": key})

    all_resource_ids = plan["all_resource_ids"]
    if all_resource_ids:
        target_hashes = target_repo.resource_hashes(all_resource_ids)
        source_hashes = plan["source_hashes"]
        for rid in all_resource_ids:
            if target_hashes.get(rid) != source_hashes[rid]:
                errors.append({"kind": "resource", "id": rid, "reason": "hash-mismatch"})
                continue
            try:
                if target_repo.resource_path(rid) is None:
                    errors.append({"kind": "resource", "id": rid, "reason": "missing"})
            except Exception as exc:  # noqa: BLE001 - StorageIntegrityError / OSError reported cleanly
                errors.append({"kind": "resource", "id": rid, "reason": str(exc)})

    if errors:
        raise CommandError(
            "internal",
            f"複製後の検証で一致しない項目が {len(errors)} 件見つかりました。",
            details={"errors": errors[:50], "totalErrors": len(errors)},
        )


def execute_copy(
    source_repo: Any,
    target_repo: Any,
    plan: dict[str, Any],
    *,
    cancel: Any = None,
    progress: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Execute a pre-validated copy plan and verify the resulting target library."""
    total = len(plan["missing_folders"]) + len(plan["missing_items"]) + len(plan["missing_links"])
    done = 0
    target_id = plan["target_id"]
    _report(progress, "複製の準備ができました", done, total)

    copied_folders, done = _copy_folders(
        target_repo, target_id, plan["missing_folders"],
        cancel=cancel, progress=progress, done=done, total=total,
    )
    copied_items, done = _copy_items(
        source_repo, target_repo, target_id, plan["missing_items"], plan["planned_contents"],
        cancel=cancel, progress=progress, done=done, total=total,
    )
    copied_links, done = _copy_links(
        target_repo, target_id, plan["missing_links"],
        cancel=cancel, progress=progress, done=done, total=total,
    )

    _report(progress, "複製した内容を確かめています", done, total)
    _verify_copy(target_repo, plan)

    return {
        "folders": len(plan["planned_folders"]),
        "items": len(plan["planned_items"]),
        "links": len(plan["planned_links"]),
        "copied": {"folders": copied_folders, "items": copied_items, "links": copied_links},
        "skipped": {
            "folders": len(plan["skip_folders"]),
            "items": len(plan["skip_items"]),
            "links": len(plan["skip_links"]),
        },
        "verified": True,
        "pcVersionDocuments": plan["pc_version_documents"],
    }


def copy_library(
    source_repo: Any,
    target_repo: Any,
    *,
    cancel: Any = None,
    progress: Callable[[str], None] | None = None,
    take_pc_version: bool = False,
) -> dict[str, Any]:
    """Validate, copy missing live state from `source_repo` to `target_repo`, and verify.

    A document with several versions stops the copy, unless `take_pc_version`: then the version
    this PC has not sent is copied, if there is exactly one."""
    plan = plan_copy(source_repo, target_repo, take_pc_version=take_pc_version)
    return execute_copy(source_repo, target_repo, plan, cancel=cancel, progress=progress)
