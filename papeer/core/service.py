from __future__ import annotations

import hashlib
import json
import re
import threading
from typing import Callable

from papeer.core.fileio import atomic_write_bytes, atomic_write_json, atomic_write_text
from papeer.pdf.pdf_engine import PDF_LOCK, batches
import pymupdf as fitz
from papeer.providers import ProviderBackend, check_cancel
from papeer.core.paths import PaperFiles
from papeer.core.engine_paper import EnginePaper
from papeer.core.summary.figures import (SUMMARY_IMAGE_VERSION, render_summary_figure, summary_caption_labels,
                                        summary_figures)
from papeer.core.summary.source import summary_source_text
from papeer.core import prompts
from papeer.core.translation_run import TranslationRun
from papeer.core.summary.scope import page_ranges, validate_summary_pages
from papeer.core.summary.review import normalize_citation_code, reference_issues
from papeer.core.summary.quality import finalize_article


_PLACEHOLDER_CITATION = re.compile(
    r"\[(?:document[ _-]?id|paper[ _-]?id|document|paper|id)\s*:\s*(p?\.?\s*\d+(?:\s*[,、]\s*p?\.?\s*\d+)*)\]", re.I)


def link_citations(answer: str, allowed: dict[str, int]) -> str:
    """Only turn validated document/page identifiers into navigable internal links.

    The prompts show the marker as [documentid:pN], and the AI sometimes writes that placeholder
    word instead of the identifier it was given. With a single document in scope the placeholder
    is unambiguous, so it is read as that document; with several it is left as written.

    A marker naming an HTML document ([ownerid:html:documentid]) stays unconfirmed: its
    identifier is never read as a page number.
    """
    if len(allowed) == 1:
        only = next(iter(allowed))
        answer = _PLACEHOLDER_CITATION.sub(lambda m: f"[{only}:{m.group(1)}]", answer)

    def replace(match):
        content = match.group(1)
        parts = content.split(',')
        links = []
        current_id = None
        for part in parts:
            part = part.strip()
            m = re.match(r'([0-9a-f]{32}):(.*)', part)
            if m:
                current_id = m.group(1)
                page_str = m.group(2)
            else:
                page_str = part
            if not current_id:
                continue
            if re.match(r'html\b', page_str.strip(), re.I):
                links.append(f"[参照未確認: 資料 {current_id[:8]}]")
                continue
            pages = re.findall(r'\d+', page_str)
            for p in pages:
                page = int(p)
                if current_id in allowed and 1 <= page <= allowed[current_id]:
                    links.append(f"[p.{page}](papeer://{current_id}/{page})")
                else:
                    links.append(f"[参照未確認: {current_id[:8]} p.{page}]")
        if links:
            # The frontend renders each link as a label, so no surrounding brackets.
            return " ".join(links)
        return f"[{content}]"
    return re.sub(r"\[([0-9a-f]{32}:[^\[\]]+)\]", replace, answer)


def stored_translations(cache: dict) -> dict[str, str]:
    """Every translation in a translation-cache.json, whatever key it was made with, by unit id.

    PaperService.translate writes each translation once, with its completed page or at the top
    for an unfinished page; caches of earlier versions held all of them at the top as well. For
    tools and tests: translating checks each page's key, search and the reader each page's source
    (cached_translations).
    """
    current = cache.get("translation_version")
    values: dict[str, str] = {}
    # Pages of an earlier key first, so that the current key's text of a paragraph wins.
    for entry in sorted((cache.get("completed_pages") or {}).values(), key=lambda entry: entry.get("version") == current):
        values.update(entry.get("translations") or {})
    values.update(cache.get("translations") or {})
    return values


class PaperService:
    def __init__(self, library: EnginePaper, provider: ProviderBackend, cancel: threading.Event,
                 progress: Callable[[str], None] = lambda _: None,
                 page_ready: Callable[[str, int], None] = lambda *_: None):
        self.library, self.provider = library, provider
        self.cancel, self.progress = cancel, progress
        self.page_ready = page_ready

    def usage(self) -> dict | None:
        """Tokens this job has used so far, when the provider can tell."""
        report = getattr(self.provider, "usage_report", None)
        return report() if report else None

    def translate(self, paper_id: str, pages: set[int] | None = None,
                  replacements: dict[str, str] | None = None) -> dict:
        """Translate the pages `pages` of the paper (all when None) and return the report (TranslationRun)."""
        return TranslationRun(self.library, self.provider, self.cancel, paper_id, pages, replacements,
                              progress=self.progress, page_ready=self.page_ready, usage=self.usage).run()

    def article(self, paper_id: str, pages: set[int] | None = None) -> str:
        folder = self.library.folder(paper_id)
        files = PaperFiles(folder)
        document = self.library.document(paper_id)
        validate_summary_pages(document, pages)
        selected = set(range(1, document["page_count"] + 1)) if pages is None else pages
        partial = len(selected) < document["page_count"]
        scope = (f"サマリー対象：PDF p.{page_ranges(selected)}（全{document['page_count']}ページ中{len(selected)}ページ）。"
                 "選択範囲だけを要約しています。") if partial else ""

        # Text-only generation receives only crops bound to source captions.
        figures_by_page = {}
        figure_images = {}
        source_texts = {}
        caption_pages = []
        cached_pages = {page["number"]: page["text"] for page in document["pages"]}
        with PDF_LOCK, fitz.open(files.original_pdf) as pdf:
            for number in sorted(selected):
                check_cancel(self.cancel)
                page = pdf[number - 1]
                page.set_rotation(0)
                figures = summary_figures(page, document.get("blocks", []), number,
                                          following_page=pdf[number] if number + 1 in selected else None)
                labels = summary_caption_labels(page)
                if labels:
                    caption_pages.append({"page": number, "labels": labels})
                source_texts[number] = summary_source_text(page, cached_pages[number], document.get("blocks", []),
                                                          number, figures)
                for figure in figures:
                    figure_images[f"{figure['id']}.png"] = render_summary_figure(page, figure)
                    figures_by_page.setdefault(number, []).append(figure)
        if caption_pages and not figure_images:
            raise ValueError("原文に図表キャプションがありますが、図表画像を抽出できませんでした。"
                             "画像なしのサマリーとして保存せず、PDFの図表領域を確認してください。")
        # Keep newly rendered figures in memory until quality acceptance. A rejected
        # generation must not overwrite the images used by the previous article.

        page_units = []
        images = []
        for page in document["pages"]:
            if page["number"] not in selected:
                continue
            page_text = source_texts[page["number"]]
            for offset in range(0, max(1, len(page_text)), 10000):
                page_units.append({"id": f"p{page['number']}-{offset}", "page": page["number"],
                                   "text": page_text[offset:offset + 10000]})
            if page["number"] in figures_by_page:
                for figure in figures_by_page[page["number"]]:
                    image = f"![{figure['kind']} p.{page['number']}](media/{figure['id']}.png)"
                    caption = f" — {figure['caption']}" if figure["caption"] else ""
                    images.append(f"- {image} [{paper_id}:p{page['number']}]{caption}")
                    # Keep each image and its evidence together across chunk boundaries.
                    page_units.append({"id": figure["id"], "page": page["number"],
                                       "text": f"{image}{caption}"})
        chunks = list(batches(page_units, limit=18000, size=lambda chunk: sum(len(x["text"]) + 100 for x in chunk)))
        notes = []
        for index, chunk in enumerate(chunks):
            check_cancel(self.cancel)
            self.progress(f"サマリーの資料を整理 {index + 1}/{len(chunks)}")
            data = "\n\n".join(f"[{paper_id}:p{x['page']}]\n{x['text']}" for x in chunk)
            if partial:
                data = scope + "\n\n" + data
            note = self.provider.generate(prompts.expand(prompts.load("summary_notes")), data)
            notes.append(note)
        check_cancel(self.cancel)
        self.progress("日本語のサマリー記事を作成しています…")
        # The notes stage may still drop images, so the article stage also gets the full list.
        catalog = "\n\n## Available images\n" + "\n".join(images) if images else ""
        instruction = prompts.expand(prompts.load("summary_article"))
        if partial:
            instruction += ("\nSummarize only the selected pages. This is a partial-document summary; "
                            "do not claim to cover the whole paper or fill in sections absent from the evidence.")
        article = self.provider.generate(instruction, (scope + "\n\n" if partial else "") + "\n\n".join(notes) + catalog)
        def link(text: str) -> str:
            return normalize_citation_code(link_citations(text, {paper_id: document["page_count"]}))

        assets = {f"media/{name}" for name in figure_images}
        def validate(text: str) -> list[str]:
            return reference_issues(text, paper_id, selected, assets, files.media, pending_assets=assets)

        article = link(article)
        issues = validate(article)
        if issues:
            check_cancel(self.cancel)
            self.progress("サマリーの画像・引用・書式を修正しています…")
            article = link(self.provider.generate(
                "Repair only the listed reference/format errors and internal-process commentary in this Japanese summary. Return the complete Markdown. "
                "Remove remarks about supplied notes, input chunks and extraction. Do not treat their boundaries as missing paper content. "
                "Use only available images and page markers; do not invent paths, omit main results or change factual claims.",
                json.dumps({"article": article, "issues": issues, "available_images": images,
                            "paper_id": paper_id, "allowed_pages": sorted(selected)}, ensure_ascii=False)))
            issues = validate(article)
            if issues:
                raise ValueError("サマリーの画像・引用を確認できませんでした: " + "; ".join(issues))
        if partial:
            article = f"> {scope}\n\n{article}"
        article, review = finalize_article(article, paper_id, [x for x in page_units if re.fullmatch(r"p\d+-\d+", x["id"])],
                                          self.provider, self.cancel, self.progress, link,
                                          validate)
        issues = validate(article)
        if issues:
            raise ValueError("内容レビュー後の画像・引用を確認できませんでした: " + "; ".join(issues))
        check_cancel(self.cancel)
        files.media.mkdir(exist_ok=True)
        for name, data in figure_images.items():
            atomic_write_bytes(files.media / name, data)
        review["available_images"] = sorted(assets)
        review["image_extraction_version"] = SUMMARY_IMAGE_VERSION
        review["image_catalog"] = [
            {"path": f"media/{figure['id']}.png", "page": number, "kind": figure["kind"],
             "caption": figure["caption"], "rotation": figure.get("rotation", 0),
             "caption_page": figure.get("caption_page", number),
             "bbox": [figure["rect"].x0, figure["rect"].y0,
                                                      figure["rect"].x1, figure["rect"].y1]}
            for number, figures in figures_by_page.items() for figure in figures]
        review["image_coverage"] = "complete"
        review["source_caption_pages"] = caption_pages
        review["reference_checks"] = "passed"
        # The report identifies its exact article, including when an interrupted write leaves an older report.
        review["article_sha256"] = hashlib.sha256(article.encode("utf-8")).hexdigest()
        atomic_write_json(files.article_review, review)
        atomic_write_text(files.article_md, article)
        for image in files.summary_images():
            if image.name not in figure_images:
                try:
                    image.unlink(missing_ok=True)
                except OSError:  # Locked on Windows (viewer, scan): the next successful run removes it.
                    pass
        usage_path = files.article_usage
        if usage := self.usage():
            atomic_write_json(usage_path, usage)
        else:
            usage_path.unlink(missing_ok=True)
        return article
