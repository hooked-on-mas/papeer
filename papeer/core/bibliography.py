"""Paper labels and typed identifiers of the old library. Extraction is papeer.pdf.bibliography."""
from papeer.pdf.bibliography import (_DOI_PREFIX, clean_arxiv_id, clean_doi, clean_venue, extract_bibliography,
                                     extract_identifiers, first_author)

__all__ = ["clean_arxiv_id", "clean_doi", "clean_venue", "extract_bibliography", "extract_identifiers",
           "first_author", "paper_display_name", "typed_doi"]


def typed_doi(value: str) -> str:
    """A DOI the user typed or pasted, bare ("" for none); ValueError when clean_doi would cut it short.

    Unlike a DOI read from the text, whose end is a guess, a typed one must be whole: a space, <>, {} or
    a quote inside it (old SICI DOIs have <>) would leave part of it out, so it is refused, not saved.
    """
    bare = _DOI_PREFIX.sub("", value.strip())
    if not bare:
        return ""
    doi = clean_doi(bare)
    if not doi:
        raise ValueError("DOIは「10.」で始まる形式（例：10.1000/xyz123）で入力してください。")
    if not bare.startswith(doi) or bare[len(doi):].strip(".,;:)]'\""):
        raise ValueError("DOIに空白・<>・{}・引用符が含まれているため保存できません。DOIだけを入力してください。")
    return doi


def paper_display_name(paper: dict) -> str:
    author = (paper.get("first_author") or "").strip()
    year = (paper.get("publication_year") or "").strip()
    prefix = " ".join(part for part in (author, f"({year})" if year else "") if part)
    title = paper.get("title") or paper.get("original_name") or ""
    return f"{prefix} {title}" if prefix else title
