"""Synthetic tagged documents for offline tests.

Two intended clusters that share *context* across a feeling split:

  bereavement cluster — funeral/cemetery/loss context, with the feeling split
    across "grief" (docs) and "mourning" (docs). Disjoint feeling tags but
    shared literal context: the "grief vs mourning bridge" property.

  programming cluster — python/algorithm/debugging context, feeling "curiosity"
    or none.

Each entry is (doc_id, title, raw_tags) where raw_tags is the un-canonicalized
LLM shape: {channel: [{"tag","score"}, ...]}.
"""
from __future__ import annotations


def _t(*pairs):
    return [{"tag": t, "score": s} for t, s in pairs]


def synthetic_docs():
    return [
        # ── bereavement, "grief" side ──
        ("grief_journal_1", "The funeral", {
            "literal": _t(("funeral", 1.0), ("cemetery", 0.8), ("loss", 0.7)),
            "abstract": _t(("memory", 0.6), ("family", 0.5)),
            "feeling": _t(("grief", 1.0), ("sorrow", 0.7)),
        }),
        ("grief_journal_2", "Empty chair", {
            "literal": _t(("funeral", 0.9), ("loss", 0.9), ("home", 0.5)),
            "abstract": _t(("memory", 0.7), ("absence", 0.6)),
            "feeling": _t(("grief", 0.9), ("loneliness", 0.6)),
        }),
        # ── bereavement, "mourning" side (disjoint feeling word, shared context) ──
        ("mourning_journal_1", "Black clothes", {
            "literal": _t(("funeral", 1.0), ("cemetery", 0.9), ("ceremony", 0.6)),
            "abstract": _t(("memory", 0.6), ("family", 0.6)),
            "feeling": _t(("mourning", 1.0), ("sadness", 0.7)),
        }),
        ("mourning_journal_2", "A year later", {
            "literal": _t(("cemetery", 0.9), ("loss", 0.8), ("anniversary", 0.6)),
            "abstract": _t(("memory", 0.8), ("absence", 0.6)),
            "feeling": _t(("mourning", 0.9), ("longing", 0.6)),
        }),
        # ── programming cluster ──
        ("py_notes_1", "Sorting notes", {
            "literal": _t(("python", 1.0), ("algorithm", 0.9), ("sorting", 0.8)),
            "abstract": _t(("efficiency", 0.7), ("complexity", 0.6)),
            "feeling": _t(("curiosity", 0.6)),
        }),
        ("py_notes_2", "Debug log", {
            "literal": _t(("python", 0.9), ("debugging", 0.9), ("algorithm", 0.6)),
            "abstract": _t(("complexity", 0.6), ("problem solving", 0.7)),
            "feeling": _t(("curiosity", 0.5), ("frustration", 0.5)),
        }),
        ("py_notes_3", "Big-O reference", {
            "literal": _t(("algorithm", 1.0), ("complexity", 0.9), ("sorting", 0.6)),
            "abstract": _t(("efficiency", 0.8)),
            "feeling": [],   # neutral reference note — no feeling channel
        }),
    ]
