"""Semantic verification of review edits, and the single review pass before publication."""
from __future__ import annotations

import hashlib
import json
import threading
from typing import Callable

from papeer.ai import prompts
from papeer.ai.summary.evidence import evidence_schema, indexed_sources, resolve_evidence
from papeer.ai.summary.review import (CITATION, _context, _excerpt_span, _grounded_quote, _paragraph_pages,
                                       review_article)
from papeer.ai.backends import AnswerRejected, check_cancel, parse_json_answer
from papeer.ai.backends.common import matches_schema


VERDICT_SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["decisions"],
    "properties": {"decisions": {"type": "array", "items": {
        "type": "object", "additionalProperties": False,
        "required": ["index", "supported", "needs_change", "reason", "page", "evidence"],
        "properties": {"index": {"type": "integer"}, "supported": {"type": "boolean"},
            "needs_change": {"type": "boolean"},
            "evidence_id": {"type": "string"},
            "page": {"type": "integer"}, **{key: {"type": "string"} for key in ("reason", "evidence")}}}}}}


def verify_edits(article: str, edits: list[dict], sources: list[dict], provider,
                 cancel: threading.Event, *, allow_rejections: bool = False) -> list[dict]:
    """A second request judges semantic support, not merely existence of a quote."""
    if not edits:
        return []
    pages = {edit["page"] for edit in edits}
    for edit in edits:
        pages.update(int(page) for _, page in CITATION.findall(edit["original"] + edit["replacement"]))
        location = _excerpt_span(article, edit["original"], unique=False)
        if location:
            start = article.rfind("\n\n", 0, location[0])
            end = article.find("\n\n", location[1])
            paragraph = article[start + 2 if start >= 0 else 0:end if end >= 0 else len(article)]
            pages.update(int(page) for _, page in CITATION.findall(paragraph))
    context = indexed_sources(_context(sources, _paragraph_pages(article, pages)))
    request = {"phase": "verify_edits", "article": article, "edits": edits, "source_pages": context}
    def validate_verdicts(answer: dict) -> None:
        decisions = answer["decisions"]
        if (len(decisions) != len(edits) or {item["index"] for item in decisions} != set(range(len(edits)))):
            raise ValueError("修正案の意味検証に未確認・重複の項目があります。")
        for decision in decisions:
            decision["evidence"] = resolve_evidence(decision, context)
            source = "\n".join(unit["text"] for unit in context if unit["page"] == decision["page"])
            # Keep complete theorem conditions, never truncate supporting evidence.
            if len(decision["reason"]) > 600 or len(decision["evidence"]) > 1600:
                raise ValueError("修正案の意味検証が長すぎます。reasonは400字以内、evidenceは短い原文の引用にしてください。")
            if len(decision["evidence"].strip()) < 12 or not _grounded_quote(decision["evidence"], source):
                raise ValueError(f"意味検証項目{decision['index'] + 1}のPDF p.{decision['page']}の原文と引用が一致しません。"
                                 f"不一致の引用: {decision['evidence'][:120]}。"
                                 "当該ページから12〜300字程度の短い原文を、数式・記号・語句を改変せずコピーしてください。")

    # An invalid verifier quote belongs to the verifier, not to the editor: send
    # the diagnostic back to that same stage without rewriting a sound proposal.
    answer = _request(provider, prompts.builtin("_summary_verify"), request, VERDICT_SCHEMA, cancel,
                      validate=validate_verdicts)
    decisions = answer["decisions"]
    for decision in decisions:
        if not decision["supported"] and not allow_rejections:
            raise ValueError(f"修正案{decision['index'] + 1}は原文の条件・意味を保持していません: {decision['reason']}")
    return decisions


def _request(provider, instruction: str, request: dict, schema: dict, cancel: threading.Event, *,
             validate: Callable[[dict], None] | None = None) -> dict:
    # Retry schema/literal-evidence errors at their originating stage. A negative
    # semantic verdict is returned to the caller, never retried into an approval.
    for attempt in range(2):
        check_cancel(cancel)
        try:
            answer = parse_json_answer(provider.generate(instruction, json.dumps(request, ensure_ascii=False), evidence_schema(schema)), schema)
            if not matches_schema(answer, schema):
                raise ValueError("JSONが検証スキーマと一致しません。")
            if validate:
                validate(answer)
            return answer
        except (AnswerRejected, ValueError) as error:
            if attempt:
                raise ValueError("サマリーの自動検証の応答を確認できませんでした: " + str(error)) from error
            request = dict(request, previous_response_error=str(error),
                           response_format_hint="Return compact JSON only; escape each literal TeX backslash as two backslashes.")
    raise AssertionError("unreachable")


def finalize_article(article: str, paper_id: str, source_units: list[dict], provider,
                     cancel: threading.Event, progress: Callable[[str], None], link: Callable[[str], str],
                     validate: Callable[[str], list[str]]) -> tuple[str, dict]:
    """One review pass over the original pages; each proposed edit is checked by a second request.

    There is deliberately no repeat-until-clean audit: one review per source chunk keeps the
    cost proportional to the paper length. This is a quality check, not a proof of correctness.
    """
    def verifier(draft: str, edits: list[dict]) -> list[dict]:
        check_cancel(cancel)
        progress("修正案が原文の条件・意味を保持しているか検証しています…")
        return verify_edits(draft, edits, source_units, provider, cancel, allow_rejections=True)

    article, report = review_article(article, paper_id, source_units, provider, cancel, progress, link,
                                     verify=verifier, validate=validate)
    report.update(version=4, verify_prompt_sha256=hashlib.sha256(prompts.builtin("_summary_verify").encode()).hexdigest(),
                  source_sha256=hashlib.sha256(json.dumps(source_units, ensure_ascii=False, sort_keys=True).encode()).hexdigest())
    check_cancel(cancel)
    return article, report
