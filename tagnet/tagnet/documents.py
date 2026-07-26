"""Document registry, document vectors, and channel-weighted similarity.

A document is stored as its canonical tag sets per channel:
    docs[doc_id][channel] = { "channel:tag": score, ... }

Per channel, a document vector is the score-weighted average of its member
tag embeddings (from the CorrelationModel), L2-normalized. Similarity between
two documents is the channel-weighted mean of per-channel cosines; channels
absent from either document are skipped and the remaining weight mass is
renormalized.
"""
from __future__ import annotations

from typing import Dict, List, Optional, Tuple

import numpy as np

from .config import CHANNELS
from .matrix import CorrelationModel


class DocumentStore:
    def __init__(self, model: CorrelationModel):
        self.model = model
        # doc_id -> {channel: {vocab_key: score}}
        self.docs: Dict[str, Dict[str, Dict[str, float]]] = {}
        self._vec_cache: Dict[Tuple[str, str], Optional[np.ndarray]] = {}

    # ---- registry ----
    def set_doc(self, doc_id: str, channel_tags: Dict[str, Dict[str, float]]) -> None:
        clean: Dict[str, Dict[str, float]] = {}
        for ch in CHANNELS:
            tags = channel_tags.get(ch) or {}
            if tags:
                clean[ch] = {k: float(v) for k, v in tags.items()}
        self.docs[doc_id] = clean
        self.clear_doc(doc_id)

    def remove_doc(self, doc_id: str) -> None:
        self.docs.pop(doc_id, None)
        self.clear_doc(doc_id)

    def doc_ids(self) -> List[str]:
        return list(self.docs.keys())

    def channels_of(self, doc_id: str) -> List[str]:
        return [ch for ch in CHANNELS if self.docs.get(doc_id, {}).get(ch)]

    # ---- caching ----
    def clear_cache(self) -> None:
        self._vec_cache.clear()

    def clear_doc(self, doc_id: str) -> None:
        for ch in CHANNELS:
            self._vec_cache.pop((doc_id, ch), None)

    # ---- vectors ----
    def doc_vector(self, doc_id: str, channel: str) -> Optional[np.ndarray]:
        key = (doc_id, channel)
        if key in self._vec_cache:
            return self._vec_cache[key]
        tags = self.docs.get(doc_id, {}).get(channel)
        vec: Optional[np.ndarray] = None
        if tags:
            acc = np.zeros(self.model.dim, dtype=np.float64)
            wsum = 0.0
            for tkey, score in tags.items():
                idx = self.model.index.get(tkey)
                if idx is None:
                    continue
                acc += score * self.model.embedding(idx)
                wsum += score
            if wsum > 0:
                norm = np.linalg.norm(acc)
                if norm > 0:
                    vec = acc / norm
        self._vec_cache[key] = vec
        return vec

    # ---- similarity ----
    def similarity(self, a: str, b: str,
                   weights: Optional[Dict[str, float]] = None) -> float:
        if a == b:
            # identical doc — defined as 1.0 when it has any vectorizable channel
            return 1.0 if any(self.doc_vector(a, ch) is not None for ch in CHANNELS) else 0.0
        w = weights or {ch: 1.0 for ch in CHANNELS}
        num = 0.0
        wmass = 0.0
        for ch in CHANNELS:
            cw = float(w.get(ch, 0.0))
            if cw <= 0:
                continue
            va = self.doc_vector(a, ch)
            vb = self.doc_vector(b, ch)
            if va is None or vb is None:
                continue
            num += cw * float(np.dot(va, vb))     # both already L2-normalized
            wmass += cw
        if wmass == 0:
            return 0.0
        return num / wmass

    def query(self, doc_id: str, k: int = 10,
              weights: Optional[Dict[str, float]] = None) -> List[Tuple[str, float]]:
        if doc_id not in self.docs:
            return []
        out: List[Tuple[str, float]] = []
        for other in self.docs:
            if other == doc_id:
                continue
            out.append((other, self.similarity(doc_id, other, weights)))
        out.sort(key=lambda t: t[1], reverse=True)
        return out[:k]

    def explain(self, a: str, b: str, k: int = 8,
                weights: Optional[Dict[str, float]] = None) -> List[dict]:
        """Top contributing tag pairs to sim(a, b).

        Contribution of a pair = score_a * score_b * cosine(tag embeddings),
        weighted by the (renormalized) channel weight.
        """
        w = weights or {ch: 1.0 for ch in CHANNELS}
        present = [ch for ch in CHANNELS
                   if self.doc_vector(a, ch) is not None
                   and self.doc_vector(b, ch) is not None and float(w.get(ch, 0.0)) > 0]
        wmass = sum(float(w.get(ch, 0.0)) for ch in present) or 1.0
        pairs: List[dict] = []
        for ch in present:
            cw = float(w.get(ch, 0.0)) / wmass
            ta = self.docs[a].get(ch, {})
            tb = self.docs[b].get(ch, {})
            for ka, sa in ta.items():
                ia = self.model.index.get(ka)
                if ia is None:
                    continue
                for kb, sb in tb.items():
                    ib = self.model.index.get(kb)
                    if ib is None:
                        continue
                    contrib = cw * sa * sb * self.model.cosine(ia, ib)
                    if contrib <= 0:
                        continue
                    pairs.append({
                        "channel": ch,
                        "tag_a": ka.split(":", 1)[1],
                        "tag_b": kb.split(":", 1)[1],
                        "contribution": contrib,
                    })
        pairs.sort(key=lambda p: p["contribution"], reverse=True)
        return pairs[:k]

    # ---- serialization ----
    def to_dict(self) -> dict:
        return {"docs": self.docs}

    def load_dict(self, d: dict) -> None:
        self.docs = {
            did: {ch: {k: float(v) for k, v in (tags or {}).items()}
                  for ch, tags in chans.items() if tags}
            for did, chans in (d.get("docs", {}) or {}).items()
        }
        self.clear_cache()
