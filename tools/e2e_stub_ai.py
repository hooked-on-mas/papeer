"""The stand-in AI for the end-to-end tests (frontend/e2e, `just e2e`).

An OpenAI-compatible server on 127.0.0.1 that answers like the one in tools/smoke_sidecar.py
(stub_answer), so the tests translate through the real sidecar without calling a real AI and
without anything leaving the PC. It also answers the glossary draft (用語抽出) with a few words
of the source, the choice of a paper's domain dictionaries (nothing chosen) and the split of a
dictionary (no groups), and has two routes for the tests themselves:

- POST /_e2e/delay {"seconds": 1.5}: wait that long before each chat answer (to catch a job while it runs)
- GET /_e2e/requests: how many chat requests came in, by kind ({"translation": 3, "glossary": 1, "domains": 0, "other": 0})

Run with `python tools/e2e_stub_ai.py`; it prints "PORT <n>" once it listens on a free port.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import sys
import threading
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.append(str(ROOT))

from tools.smoke_sidecar import stub_answer  # noqa: E402

# papeer.ai.glossary.automatic_terminology sends {"source": ..., "existing_terms": [...]} for the glossary draft.
GLOSSARY_MARKER = '"existing_terms"'
GLOSSARY_TERMS = 6
# A dictionary domain request sends {"paper": ..., "available_domains": [...]} to choose a paper's domain
# dictionaries and {"domain": ..., "terms": [...], "existing_domains": [...]} to split one.
SELECT_MARKER = '"available_domains"'
SPLIT_MARKER = '"existing_domains"'
# papeer.ai.service marks the evidence of a summary [documentid:pN] (the notes and the article requests).
SUMMARY_MARKER = re.compile(r"\[[0-9a-f]{32}:p\d+\]")


def glossary_answer(data: str) -> str:
    """A glossary draft of the first long words of the source, each with a made-up translation."""
    source = str(json.loads(data).get("source", ""))
    words: list[str] = []
    for word in re.findall(r"[A-Za-z][A-Za-z-]{6,}", source):
        if word.lower() not in {w.lower() for w in words}:
            words.append(word)
        if len(words) >= GLOSSARY_TERMS:
            break
    return json.dumps({"terms": [{"source": w, "target": f"訳語{i + 1}"} for i, w in enumerate(words)]},
                      ensure_ascii=False)


def domains_answer(data: str) -> str:
    """Nothing chosen and no new domain for a selection; no groups (nothing moves) for a split."""
    if SELECT_MARKER in data:
        return json.dumps({"domains": [], "new_domain": None, "allowed_terms": []})
    return json.dumps({"domains": []})


def review_answer(data: str) -> str:
    """A summary review (papeer.ai.summary.review) that accepts the article as it is."""
    request = json.loads(data)
    if request.get("phase") != "acceptance_audit":
        return '{"edits": []}'
    unit = next(unit for unit in request["source_pages"] if unit["page"] in request["review_pages"])
    return json.dumps({"edits": [], "checked_pages": request["review_pages"], "coverage": [{
        "kind": "result", "page": unit["page"], "evidence_id": "", "evidence": unit["text"][:100],
        "article_excerpt": request["article"][:100]}]}, ensure_ascii=False)


def summary_answer(data: str) -> str:
    """The evidence back as the article, each image used once (a repeated one fails the checks)."""
    seen: set[str] = set()

    def once(match: re.Match[str]) -> str:
        if match[1] in seen:
            return ""
        seen.add(match[1])
        return match[0]

    return "# サマリー\n\n" + re.sub(r"!\[[^\]]*\]\((media/[^)]+)\)", once, data)


def answer(messages: list[dict[str, Any]]) -> tuple[str, str]:
    """(kind, content) for a chat request: kind is "glossary", "domains", "translation" or "other"."""
    instruction, data = str(messages[0]["content"]), str(messages[-1]["content"])
    if SELECT_MARKER in data or SPLIT_MARKER in data:
        return "domains", domains_answer(data)
    if GLOSSARY_MARKER in data:
        if "Choose consistent Japanese renderings" in instruction:
            return "other", json.dumps({"domain": "制御理論", "terms": []})
        return "glossary", glossary_answer(data)
    if '"source_pages"' in data and '"article"' in data:
        return "other", review_answer(data)
    if "Return JSON only, matching this schema" not in instruction and SUMMARY_MARKER.search(data):
        return "other", summary_answer(data)
    kind = "translation" if '"blocks"' in data or '"texts"' in data else "other"
    return kind, stub_answer(instruction, data)


class StubState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.delay = 0.0
        self.counts = {"translation": 0, "glossary": 0, "domains": 0, "other": 0}


def make_handler(state: StubState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def _send_json(self, value: Any, status: int = 200) -> None:
            body = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802 (BaseHTTPRequestHandler's naming)
            if self.path.endswith("/models"):
                self._send_json({"data": [{"id": "papeer-e2e-stub"}]})
            elif self.path == "/_e2e/requests":
                with state.lock:
                    self._send_json(dict(state.counts))
            else:
                self.send_error(404)

        def do_POST(self) -> None:  # noqa: N802
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            if self.path == "/_e2e/delay":
                with state.lock:
                    state.delay = max(0.0, float(json.loads(body or b"{}").get("seconds", 0)))
                self._send_json({"delay": state.delay})
                return
            if not self.path.endswith("/chat/completions"):
                self.send_error(404)
                return
            try:
                kind, content = answer(json.loads(body)["messages"])
            except (ValueError, KeyError, IndexError, TypeError) as exc:
                self.send_error(400, str(exc))
                return
            with state.lock:
                state.counts[kind] += 1
                delay = state.delay
            time.sleep(delay)
            try:
                self._send_json({"choices": [{"message": {"role": "assistant", "content": content},
                                              "finish_reason": "stop"}],
                                 "usage": {"prompt_tokens": 1, "completion_tokens": 1}})
            except OSError:
                pass  # The sidecar gave up on the request (a cancelled job): nothing to answer.

        def log_message(self, format: str, *args: Any) -> None:
            pass

    return Handler


def main() -> int:
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(StubState()))
    print(f"PORT {server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
