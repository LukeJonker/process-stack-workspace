"""Persistence of derived state (json + npz).

Derived state is disposable: any corruption or version/dim mismatch should be
resolved by ``engine.rebuild()`` from the event log. Two files:

  state.json  — config snapshot, model (vocab/cooc/fitted_size/dim), alias maps,
                per-doc canonical tag sets, docs_since_refit, canon-embedding keys
  state.npz   — tag embeddings matrix + canonical-tag Ollama-embedding matrix
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Dict

import numpy as np

STATE_VERSION = 1
_JSON = "state.json"
_NPZ = "state.npz"


def state_exists(data_dir) -> bool:
    d = Path(data_dir)
    return (d / _JSON).exists() and (d / _NPZ).exists()


def save_state(engine, data_dir) -> None:
    d = Path(data_dir)
    d.mkdir(parents=True, exist_ok=True)

    canon_keys = list(engine.canon.canon_emb.keys())
    if canon_keys:
        canon_mat = np.vstack([engine.canon.canon_emb[k] for k in canon_keys])
    else:
        canon_mat = np.zeros((0, 0), dtype=np.float64)

    payload = {
        "version": STATE_VERSION,
        "config": engine.cfg.snapshot(),
        "docs_since_refit": engine.docs_since_refit,
        "model": engine.model.to_dict(),
        "canon": engine.canon.to_dict(),
        "docs": engine.docs.to_dict(),
        "canon_emb_keys": canon_keys,
    }
    tmp_json = d / (_JSON + ".tmp")
    with open(tmp_json, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    tmp_json.replace(d / _JSON)

    np.savez_compressed(d / _NPZ,
                        embeddings=engine.model.embeddings,
                        canon_emb=canon_mat)


def load_state(engine, data_dir) -> None:
    from .matrix import CorrelationModel
    from .documents import DocumentStore
    from .canonicalize import Canonicalizer

    d = Path(data_dir)
    with open(d / _JSON, "r", encoding="utf-8") as f:
        payload = json.load(f)

    embeddings = np.zeros((0, engine.cfg.dim), dtype=np.float64)
    canon_mat = np.zeros((0, 0), dtype=np.float64)
    npz_path = d / _NPZ
    if npz_path.exists():
        with np.load(npz_path) as z:
            if "embeddings" in z:
                embeddings = z["embeddings"]
            if "canon_emb" in z:
                canon_mat = z["canon_emb"]

    # model
    engine.model = CorrelationModel.from_dict(payload.get("model", {}), embeddings)
    # documents
    engine.docs = DocumentStore(engine.model)
    engine.docs.load_dict(payload.get("docs", {}))
    # canonicalizer (+ cached canonical embeddings)
    canon_keys = payload.get("canon_emb_keys", []) or []
    canon_emb: Dict[str, np.ndarray] = {}
    if len(canon_keys) and canon_mat.size and canon_mat.shape[0] == len(canon_keys):
        for i, k in enumerate(canon_keys):
            canon_emb[k] = canon_mat[i]
    engine.canon = Canonicalizer(engine.cfg, engine.ollama)
    engine.canon.load_dict(payload.get("canon", {}), canon_emb)

    engine.docs_since_refit = int(payload.get("docs_since_refit", 0))
    engine._titles = None

    # reconstruct per-doc flat contributions so re-tags can subtract cleanly
    engine._doc_items = {}
    for did, chans in engine.docs.docs.items():
        items = []
        for ch, tags in chans.items():
            for key, score in tags.items():
                idx = engine.model.index.get(key)
                if idx is not None:
                    items.append((idx, float(score)))
        engine._doc_items[did] = items
