import json

import pytest

from papeer.core.glossary.glossary_io import export_glossary, import_glossary


def test_export_import_roundtrip_and_existing_wins(tmp_path):
    terms = [{"source": "control", "target": "制御"}, {"source": "tracking error", "target": "追従誤差"}]
    path = tmp_path / "辞書.json"
    assert export_glossary(path, terms, tmp_path / "library") == 2
    assert import_glossary(path, [])["terms"] == terms
    existing = [{"source": "CONTROL", "target": "既存訳"}]
    result = import_glossary(path, existing)
    assert result["terms"] == existing + [terms[1]]
    assert result["added"] == [terms[1]]
    assert result["skipped"] == 1
    assert result["conflicts"] == [{"source": "control", "existing": "既存訳", "imported": "制御"}]
    assert existing == [{"source": "CONTROL", "target": "既存訳"}]


@pytest.mark.parametrize("value", [None, {}, {"format": "papeer-glossary", "version": 99, "terms": []},
    [{"source": 1, "target": "訳"}], [{"source": "a", "target": ""}],
    [{"source": "a", "target": "訳"}, {"source": "A", "target": "訳"}]])
def test_invalid_import_is_rejected(tmp_path, value):
    path = tmp_path / "bad.json"
    path.write_text(json.dumps(value), encoding="utf-8")
    with pytest.raises(ValueError):
        import_glossary(path, [])


def test_legacy_bom_and_empty_dictionary(tmp_path):
    path = tmp_path / "legacy.json"
    terms = [{"source": " term ", "target": " 訳 "}]
    path.write_text(json.dumps(terms), encoding="utf-8-sig")
    assert import_glossary(path, [])["terms"] == [{"source": "term", "target": "訳"}]
    export_glossary(path, [], tmp_path / "library")
    assert import_glossary(path, [])["terms"] == []


def test_failed_export_preserves_destination_and_large_import_rejected(tmp_path, monkeypatch):
    from papeer.core.glossary import glossary_io
    path = tmp_path / "dictionary.json"
    path.write_text("original", encoding="utf-8")
    with pytest.raises(ValueError):
        export_glossary(path, [{"source": "", "target": ""}], tmp_path / "library")
    assert path.read_text("utf-8") == "original"
    monkeypatch.setattr(glossary_io, "MAX_FILE_BYTES", 4)
    with pytest.raises(ValueError, match="10MB"):
        import_glossary(path, [])
    with pytest.raises(ValueError, match="10MB"):
        export_glossary(path, [], tmp_path / "library")
    assert path.read_text("utf-8") == "original"


def test_a_file_that_cannot_be_read_or_written_is_the_users_to_fix(tmp_path):
    from papeer.core.errors import Invalid

    terms = [{"source": "control", "target": "制御"}]
    with pytest.raises(Invalid):
        import_glossary(tmp_path / "missing.json", [])
    (tmp_path / "file").write_text("not a folder")
    with pytest.raises(Invalid):
        export_glossary(tmp_path / "file" / "glossary.json", terms, tmp_path / "library")


def test_version_2_roundtrip_keeps_domains_and_version_1_goes_to_the_general_dictionary(tmp_path):
    terms = [{"source": "cell", "target": "セル", "domain": "電池"}, {"source": "cell", "target": "細胞"}]
    path = tmp_path / "d.json"
    export_glossary(path, terms, tmp_path / "library")
    assert json.loads(path.read_text("utf-8"))["version"] == 2
    assert import_glossary(path, [])["terms"] == terms
    result = import_glossary(path, [{"source": "Cell", "target": "別", "domain": "電池"}])
    assert result["added"] == [terms[1]] and result["skipped"] == 1
    assert result["conflicts"] == [{"source": "cell", "domain": "電池", "existing": "別", "imported": "セル"}]
    old = {"format": "papeer-glossary", "version": 1, "terms": [{"source": "cell", "target": "セル", "domain": "電池"}]}
    path.write_text(json.dumps(old), "utf-8")
    assert import_glossary(path, [])["terms"] == [{"source": "cell", "target": "セル"}]
    path.write_text(json.dumps([{"source": "cell", "target": "セル"}]), "utf-8")
    assert import_glossary(path, [])["terms"] == [{"source": "cell", "target": "セル"}]
    path.write_text(json.dumps({**old, "version": 2, "terms": [{"source": "a", "target": "b", "domain": 3}]}), "utf-8")
    with pytest.raises(ValueError):
        import_glossary(path, [])
