import numpy as np

from tagnet.config import Config
from tagnet.engine import Engine
from tests.fixtures.synthetic_docs import synthetic_docs


def _all_pairs_sims(eng):
    ids = sorted(eng.docs.docs.keys())
    return {(a, b): eng.similarity(a, b)
            for i, a in enumerate(ids) for b in ids[i + 1:]}


def test_incremental_matches_rebuild(tmp_path):
    eng = Engine(tmp_path, Config(dim=32), offline=True)
    for doc_id, title, raw in synthetic_docs():
        eng.add_raw(doc_id, raw, title=title)
    eng.refit()                      # bring incremental state to a fitted point
    before = _all_pairs_sims(eng)
    cooc_before = eng.model.to_dict()["cooc"]

    eng.rebuild(save=True)           # rebuild derived state from the log alone
    after = _all_pairs_sims(eng)
    cooc_after = eng.model.to_dict()["cooc"]

    assert cooc_before == cooc_after
    for key, val in before.items():
        assert abs(val - after[key]) < 1e-9


def test_tombstone_removes_doc(tmp_path):
    eng = Engine(tmp_path, Config(dim=16), offline=True)
    for doc_id, title, raw in synthetic_docs():
        eng.add_raw(doc_id, raw, title=title)
    eng.remove("py_notes_3")
    assert not eng.has_doc("py_notes_3")

    eng2 = Engine(tmp_path, Config(dim=16), offline=True)
    eng2.rebuild(save=False)
    assert not eng2.has_doc("py_notes_3")            # tombstone survives rebuild
    assert eng2.has_doc("grief_journal_1")


def test_retag_does_not_double_count(tmp_path):
    # Re-tagging a doc with identical tags must leave co-occurrence unchanged
    # (subtract-old-then-add-new), matching a rebuild.
    eng = Engine(tmp_path, Config(dim=16), offline=True)
    docs = synthetic_docs()
    for doc_id, title, raw in docs:
        eng.add_raw(doc_id, raw, title=title)
    cooc1 = eng.model.to_dict()["cooc"]
    # re-tag one doc with the same tags
    did, title, raw = docs[0]
    eng.add_raw(did, raw, title=title)
    cooc2 = eng.model.to_dict()["cooc"]
    assert cooc1 == cooc2


def test_state_roundtrip(tmp_path):
    eng = Engine(tmp_path, Config(dim=32), offline=True)
    for doc_id, title, raw in synthetic_docs():
        eng.add_raw(doc_id, raw, title=title)
    eng.refit(); eng.save()
    sims = _all_pairs_sims(eng)

    eng2 = Engine(tmp_path, Config(dim=32), offline=True).load()  # loads state.*
    sims2 = _all_pairs_sims(eng2)
    for key, val in sims.items():
        assert abs(val - sims2[key]) < 1e-9
