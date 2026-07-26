import pytest

from tagnet.config import Config
from tagnet.engine import Engine
from tests.fixtures.synthetic_docs import synthetic_docs


def build_engine(tmp_path):
    eng = Engine(tmp_path, Config(dim=32), offline=True)
    for doc_id, title, raw in synthetic_docs():
        eng.add_raw(doc_id, raw, title=title)
    eng.refit()
    return eng


def test_similarity_symmetric(tmp_path):
    eng = build_engine(tmp_path)
    a, b = "grief_journal_1", "mourning_journal_1"
    assert eng.similarity(a, b) == pytest.approx(eng.similarity(b, a), abs=1e-9)


def test_self_similarity_is_one(tmp_path):
    eng = build_engine(tmp_path)
    assert eng.similarity("grief_journal_1", "grief_journal_1") == pytest.approx(1.0)


def test_grief_mourning_bridge(tmp_path):
    # Disjoint feeling tags (grief vs mourning) but shared bereavement context
    # must score well above an unrelated programming note.
    eng = build_engine(tmp_path)
    near = eng.similarity("grief_journal_1", "mourning_journal_1")
    far = eng.similarity("grief_journal_1", "py_notes_1")
    assert near > far
    # and the nearest neighbour of a grief doc is in the bereavement cluster
    top = eng.query("grief_journal_1", k=1)[0]["doc_id"]
    assert top.startswith(("grief", "mourning"))


def test_feeling_only_still_bridges(tmp_path):
    # Even weighting feeling alone, mourning should rank above curiosity for a
    # grief doc — the bridge is learned from shared context co-occurrence.
    eng = build_engine(tmp_path)
    w = {"literal": 0.0, "abstract": 0.0, "feeling": 1.0}
    near = eng.similarity("grief_journal_1", "mourning_journal_1", w)
    far = eng.similarity("grief_journal_1", "py_notes_1", w)
    assert near > far


def test_missing_channel_is_skipped(tmp_path):
    eng = build_engine(tmp_path)
    # py_notes_3 has no feeling channel; feeling-only similarity to it is 0
    # (channel missing from one side -> skipped -> no weight mass).
    w = {"literal": 0.0, "abstract": 0.0, "feeling": 1.0}
    assert eng.similarity("grief_journal_1", "py_notes_3", w) == 0.0


def test_zero_weights_everywhere_is_zero(tmp_path):
    eng = build_engine(tmp_path)
    w = {"literal": 0.0, "abstract": 0.0, "feeling": 0.0}
    assert eng.similarity("grief_journal_1", "mourning_journal_1", w) == 0.0


def test_explain_returns_context_pairs(tmp_path):
    eng = build_engine(tmp_path)
    pairs = eng.explain("grief_journal_1", "mourning_journal_1", k=5)
    assert pairs and all("contribution" in p for p in pairs)
    assert pairs == sorted(pairs, key=lambda p: p["contribution"], reverse=True)


def test_tag_bank_and_search(tmp_path):
    eng = build_engine(tmp_path)
    bank = eng.tag_bank()
    keys = {t["key"] for t in bank}
    assert "literal:funeral" in keys
    hits = eng.search(["literal:funeral"])
    ids = {h["doc_id"] for h in hits}
    assert "grief_journal_1" in ids and "py_notes_1" not in ids
