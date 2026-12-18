"""The text of Markdown notes: images, citation links, note edit and note append (docs/restructure-cli.md §4.7).

The URIs and imageResources are those of frontend/src/features/notes/markdown/MarkdownEditSession.ts
(runtime/markdown/markdownImages.ts, markdownCitations.ts). The window parses the Markdown; here the
images are found with patterns, outside code blocks and code spans.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
import re
from urllib.parse import unquote

from papeer.commands.catalog import Catalog
from papeer.commands.changes import new_id, only_head, reader, refusals
from papeer.commands.errors import CommandError

IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
               ".webp": "image/webp", ".svg": "image/svg+xml", ".bmp": "image/bmp", ".avif": "image/avif"}
_UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_RESOURCE_URI = re.compile(rf"papeer://resource/({_UUID})\?sha256=([0-9a-f]{{64}})")
_CODE = re.compile(r"^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[^\S\n]*$|\Z)"
                   r"|(?<!`)(`+)(?!`)(?:(?!\n\n)[\s\S])*?(?<!`)\2(?!`)", re.MULTILINE)
_TEXT = r"(?:\\.|[^\\\[\]]|\[(?:\\.|[^\\\[\]])*\])*"  # alt text or label, brackets one level deep
_INLINE = re.compile(rf"!\[{_TEXT}\]\(\s*(<[^<>\n]*>|(?:\\.|[^\s()\\]|\((?:\\.|[^\s()\\])*\))+)")
_REFERENCE = re.compile(rf"!\[({_TEXT})\](?:\[({_TEXT})\])?(?![(\[])")
_DEFINITION = re.compile(rf"^ {{0,3}}\[({_TEXT})\]:[ \t]*\n?[ \t]*(<[^<>\n]*>|\S+)", re.MULTILINE)
_NUMERIC_REFERENCE = re.compile("(\\[\\d[\\d, \u2013\u2014-]*\\](?![(:\\[]))")
_INLINE_SYNTAX = re.compile(r"&(?=#?[a-z0-9]+;)|[`*{}\[\]_<|$~@]", re.IGNORECASE)


# --- text ---

def clean_text(text: str) -> str:
    return text.removeprefix("\ufeff").replace("\r\n", "\n").replace("\r", "\n")


def read_text(file: Path) -> str:
    try:
        return clean_text(file.read_bytes().decode("utf-8"))
    except FileNotFoundError:
        raise CommandError("not-found", f"ファイルがありません: {file}") from None
    except UnicodeDecodeError:
        raise CommandError("usage", f"UTF-8 のテキストではありません: {file}") from None
    except OSError as error:
        raise CommandError("usage", f"ファイルを読めません: {file}（{error.strerror}）") from None


def note_input(file: str | None, content: str | None, base_dir: str | None) -> tuple[str, Path | None]:
    """(text, folder its relative images are from) of --file, or of the text the CLI read from stdin."""
    if (file is None) == (content is None):
        raise CommandError("usage", "本文は --file か --stdin のどちらか一方で指定してください。")
    if file is None:
        return content or "", Path(base_dir) if base_dir else None
    path = Path(file)
    if not path.is_absolute():
        raise CommandError("usage", f"ファイルは絶対パスで指定してください: {file}")
    return read_text(path), path.parent


# --- images ---

def _image_destinations(content: str) -> list[tuple[int, int, str]]:
    """(start, end, url) of every image's destination, in a reference's case that of its definition."""
    masked = _CODE.sub(lambda match: re.sub(r"[^\n]", " ", match[0]), content)
    spans = [match.span(1) for match in _INLINE.finditer(masked)]
    normal = lambda label: " ".join(label.split()).casefold()  # noqa: E731
    used = {normal(match[2] or match[1]) for match in _REFERENCE.finditer(masked)}
    for match in _DEFINITION.finditer(masked):
        label = normal(match[1])
        if label in used:
            used.discard(label)  # The first definition of a label wins.
            spans.append(match.span(2))
    result = []
    for start, end in sorted(spans):
        url = content[start:end]
        result.append((start, end, url[1:-1] if url.startswith("<") and url.endswith(">") else url))
    return result


def image_references(content: str) -> list[dict[str, str]]:
    """The note's imageResources: the resource URIs its images use, sorted by resource id."""
    found: dict[str, str] = {}
    for _, _, url in _image_destinations(content):
        match = _RESOURCE_URI.fullmatch(url)
        if not match:
            if url.lower().startswith("papeer:"):
                raise CommandError("usage", f"画像の URI が正しくありません: {url}")
            continue
        if found.setdefault(match[1], match[2]) != match[2]:
            raise CommandError("usage", f"同じ画像が違う内容を指しています: {match[1]}")
    return [{"resourceId": resource_id, "sha256": sha256} for resource_id, sha256 in sorted(found.items())]


def _local_path(url: str) -> str | None:
    """The file an image URL names; None for other URLs (http, data, papeer, anchors). "C:\\..." is a file."""
    if not url or url.startswith(("#", "//")) or re.match(r"[A-Za-z][A-Za-z0-9+.-]+:", url):
        return None
    return unquote(url)


def with_images(repository, content: str, base_dir: Path | None) -> str:
    """`content` with its local images stored as resources and their URLs rewritten.

    Relative paths are from `base_dir` (the folder of --file, or where the CLI ran).
    """
    stored: dict[Path, str] = {}
    replacements = []
    for start, end, url in _image_destinations(content):
        name = _local_path(url)
        if name is None:
            continue
        path = Path(name)
        if not path.is_absolute():
            if base_dir is None:
                raise CommandError("usage", f"画像の場所が分かりません: {url}")
            path = base_dir / path
        if path not in stored:
            media_type = IMAGE_TYPES.get(path.suffix.lower())
            if media_type is None:
                raise CommandError("usage", f"画像の形式に対応していません: {url}")
            try:
                data = path.read_bytes()
            except OSError:
                raise CommandError("not-found", f"画像がありません: {path}") from None
            stored[path] = store_image(repository, data, media_type)["uri"]
        replacements.append((start, end, stored[path]))
    for start, end, uri in reversed(replacements):
        content = content[:start] + uri + content[end:]
    return content


def store_image(repository, data: bytes, media_type: str) -> dict[str, str]:
    """{resourceId, sha256, uri} of an image stored now."""
    resource_id, sha256 = new_id(), hashlib.sha256(data).hexdigest()
    with refusals():
        repository.store_resource(resource_id, sha256, media_type, data)
    return {"resourceId": resource_id, "sha256": sha256, "uri": f"papeer://resource/{resource_id}?sha256={sha256}"}


# --- citations ---

def _entity(value: str) -> str:
    return f"&#{ord(value)};"


def _escape(text: str) -> str:
    """Literal text that stays literal in Markdown; numeric references such as [12] are kept as written."""
    parts = _NUMERIC_REFERENCE.split(text)
    inline = "".join(part if index % 2 else _INLINE_SYNTAX.sub(lambda match: _entity(match[0]), part)
                     for index, part in enumerate(parts))
    inline = re.sub(r"^(\s*)([#>+=:-])", lambda match: match[1] + _entity(match[2]), inline)
    return re.sub(r"^(\s*[0-9]{1,9})([.)])", lambda match: match[1] + _entity(match[2]), inline)


def citation_link(target: dict, label: str) -> str:
    """markdownCitationLink: target is {libraryId, documentId, pageId, backgroundRevision, surface}."""
    uri = (f"papeer://citation/{target['libraryId']}/{target['documentId']}/{target['pageId']}"
           f"?backgroundRevision={target['backgroundRevision']}&surface={target['surface']}")
    return f"[{_escape(re.sub(r'[\r\n]+', ' ', label))}]({uri})"


# --- note edit and note append ---

def _note(repository, note_id: str) -> dict:
    catalog = Catalog.load(repository)
    item = catalog.item(note_id, prefix=False)
    if item["kind"] != "markdown":
        raise CommandError("usage", f"「{item['title']}」は Markdown のノートではありません。")
    return item


def _batch(repository, note_id: str, version: str, content: str) -> dict:
    return {"kind": "markdown", "id": new_id(), "libraryId": repository.scope["libraryId"], "targetId": note_id,
            "parents": [version], "content": content, "imageResources": image_references(content)}


def edit(repository, note_id: str, content: str, *, expect_version: str, base_dir: Path | None = None,
         allow_empty: bool = False) -> dict[str, str]:
    """Replace a note's text if it is still at `expect_version` (from note show): {id, version}.

    Blank text is refused unless `allow_empty`: it is what a failed earlier stage of a pipe sends.
    """
    if not allow_empty and not clean_text(content).strip():
        raise CommandError("usage", "本文が空です。ノートは変えていません。",
                           hint="本文を消してよければ --allow-empty を付けてください。")
    note = _note(repository, note_id)

    def expected(current) -> dict:
        version, state = only_head(current, note["id"], f"「{note['title']}」")
        if version != expect_version.strip().lower():
            raise CommandError("conflict", f"「{note['title']}」は読んだ後に変わっています。",
                               hint="note show で読み直してから、もう一度実行してください。",
                               details={"currentVersions": [version]})
        return state

    expected(reader(repository))  # Before storing any image.
    content = with_images(repository, clean_text(content), base_dir)
    result = {"id": note["id"], "version": ""}

    def build(current):
        state = expected(current)
        batch = _batch(repository, note["id"], state["version"], content)
        same = content == state["content"] and batch["imageResources"] == sorted(state["imageResources"], key=lambda x: x["resourceId"])
        result["version"] = state["version"] if same else batch["id"]
        return None if same else batch

    with refusals():
        repository.commit_built(note["id"], build)
    return result


def append(repository, note_id: str, content: str, *, base_dir: Path | None = None) -> dict[str, str]:
    """Add text at the end of a note, a blank line after what it has: {id, version}."""
    note = _note(repository, note_id)
    addition = with_images(repository, clean_text(content), base_dir)
    if not addition.strip():
        raise CommandError("usage", "追加する本文がありません。")
    result = {"id": note["id"], "version": ""}

    def build(current):
        version, state = only_head(current, note["id"], f"「{note['title']}」")
        existing = state["content"]
        text = f"{existing.rstrip(chr(10))}\n\n{addition}" if existing.strip() else addition
        batch = _batch(repository, note["id"], version, text)
        result["version"] = batch["id"]
        return batch

    with refusals():
        repository.commit_built(note["id"], build)
    return result
