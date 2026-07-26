"""Correlation model: shared channel-prefixed vocabulary, score-weighted
co-occurrence, PPMI, and truncated eigen-factorization into tag embeddings.

Vocabulary entries are channel-prefixed canonical keys, e.g. ``feeling:grief``,
``literal:funeral``. Co-occurrence is accumulated across channels within a
document (shared vocabulary); document vectors and similarity are computed
per channel (see documents.py).

Correlation pipeline (plan §1.5):
    score-weighted symmetric co-occurrence
      -> PPMI transform
      -> top-k eigendecomposition of the symmetric PPMI matrix, U * sqrt(S)
Tags added since the last refit get a provisional fold-in embedding
(co-occurrence-weighted average of the fitted tags they co-occur with).
"""
from __future__ import annotations

from typing import Dict, List, Sequence, Tuple

import numpy as np


class CorrelationModel:
    def __init__(self, dim: int = 64):
        self.dim = int(dim)
        self.vocab: List[str] = []                     # index -> "channel:tag"
        self.index: Dict[str, int] = {}                # "channel:tag" -> index
        self.fitted_size: int = 0                      # #vocab fitted at last refit
        # symmetric co-occurrence, dict-of-dicts: cooc[i][j] == cooc[j][i]
        self.cooc: Dict[int, Dict[int, float]] = {}
        # full V x dim embedding matrix (fitted rows + fold-in rows)
        self.embeddings: np.ndarray = np.zeros((0, self.dim), dtype=np.float64)

    # ---- vocabulary ----
    def ensure_tag(self, key: str) -> int:
        idx = self.index.get(key)
        if idx is None:
            idx = len(self.vocab)
            self.vocab.append(key)
            self.index[key] = idx
        return idx

    def has(self, key: str) -> bool:
        return key in self.index

    @property
    def size(self) -> int:
        return len(self.vocab)

    @property
    def unfitted_count(self) -> int:
        return len(self.vocab) - self.fitted_size

    # ---- co-occurrence accumulation ----
    def _bump(self, i: int, j: int, w: float) -> None:
        if i == j or w == 0.0:
            return
        for a, b in ((i, j), (j, i)):
            row = self.cooc.setdefault(a, {})
            nv = row.get(b, 0.0) + w
            if abs(nv) < 1e-12:              # subtraction cancelled the edge
                row.pop(b, None)
            else:
                row[b] = nv

    def add_document(self, items: Sequence[Tuple[int, float]], sign: float = 1.0) -> None:
        """Accumulate score-weighted co-occurrence for one document.

        ``items`` is the document's canonical tags as (vocab_index, score)
        across all channels. Every unordered pair increments by score_i*score_j.
        Pass ``sign=-1.0`` to subtract a document's contribution (used when a
        document is re-tagged, so incremental ingestion stays equal to a full
        rebuild).
        """
        n = len(items)
        for a in range(n):
            ia, sa = items[a]
            for b in range(a + 1, n):
                ib, sb = items[b]
                self._bump(ia, ib, sign * sa * sb)

    def remove_document(self, items: Sequence[Tuple[int, float]]) -> None:
        self.add_document(items, sign=-1.0)

    def neighbors(self, idx: int) -> Dict[int, float]:
        return self.cooc.get(idx, {})

    # ---- PPMI ----
    def _dense_cooc(self) -> np.ndarray:
        v = len(self.vocab)
        m = np.zeros((v, v), dtype=np.float64)
        for i, row in self.cooc.items():
            for j, w in row.items():
                m[i, j] = w
        return m

    def ppmi_matrix(self) -> np.ndarray:
        """Positive PMI of the symmetric co-occurrence matrix (diagonal 0)."""
        m = self._dense_cooc()
        total = m.sum()
        if total <= 0:
            return m
        row = m.sum(axis=1)
        with np.errstate(divide="ignore", invalid="ignore"):
            denom = np.outer(row, row)
            ratio = np.where(denom > 0, m * total / denom, 0.0)
            pmi = np.where(ratio > 0, np.log(ratio), 0.0)
        ppmi = np.maximum(pmi, 0.0)
        np.fill_diagonal(ppmi, 0.0)
        return ppmi

    # ---- factorization ----
    def refit(self) -> None:
        """Recompute tag embeddings from the top-k eigendecomposition of PPMI.

        eigh on the symmetric PPMI matrix; keep the ``dim`` largest
        eigenvalues, clip negatives to 0 before sqrt, zero-pad if vocab < dim.
        Trues up every embedding and marks the whole vocab as fitted.
        """
        v = len(self.vocab)
        if v == 0:
            self.embeddings = np.zeros((0, self.dim), dtype=np.float64)
            self.fitted_size = 0
            return
        p = self.ppmi_matrix()
        vals, vecs = np.linalg.eigh(p)            # ascending eigenvalues
        order = np.argsort(vals)[::-1]            # largest first
        k = min(self.dim, v)
        top = order[:k]
        s = np.clip(vals[top], 0.0, None)         # eigh on non-PSD -> clip
        u = vecs[:, top]
        emb = u * np.sqrt(s)[None, :]             # V x k
        if k < self.dim:
            emb = np.hstack([emb, np.zeros((v, self.dim - k), dtype=np.float64)])
        self.embeddings = emb
        self.fitted_size = v

    def _foldin_vector(self, idx: int) -> np.ndarray:
        """Co-occurrence-weighted average of fitted neighbours' embeddings."""
        acc = np.zeros(self.dim, dtype=np.float64)
        wsum = 0.0
        for n, w in self.cooc.get(idx, {}).items():
            if n < self.fitted_size and n < len(self.embeddings):
                acc += w * self.embeddings[n]
                wsum += w
        if wsum > 0:
            return acc / wsum
        return acc

    def refresh_foldins(self) -> None:
        """Ensure embeddings has a row for every vocab entry; fill unfitted
        rows (index >= fitted_size) with provisional fold-in vectors."""
        v = len(self.vocab)
        cur = len(self.embeddings)
        if cur < v:
            pad = np.zeros((v - cur, self.dim), dtype=np.float64)
            self.embeddings = np.vstack([self.embeddings, pad]) if cur else pad
        for idx in range(self.fitted_size, v):
            self.embeddings[idx] = self._foldin_vector(idx)

    def embedding(self, idx: int) -> np.ndarray:
        if 0 <= idx < len(self.embeddings):
            return self.embeddings[idx]
        return np.zeros(self.dim, dtype=np.float64)

    def cosine(self, i: int, j: int) -> float:
        a, b = self.embedding(i), self.embedding(j)
        na, nb = np.linalg.norm(a), np.linalg.norm(b)
        if na == 0 or nb == 0:
            return 0.0
        return float(np.dot(a, b) / (na * nb))

    def correlate(self, idx: int, k: int = 15,
                  same_channel: bool = False) -> List[Tuple[str, float]]:
        """Top-k tags most correlated with ``vocab[idx]`` by embedding cosine."""
        if not (0 <= idx < len(self.vocab)):
            return []
        base = self.embedding(idx)
        nb = np.linalg.norm(base)
        if nb == 0:
            return []
        chan = self.vocab[idx].split(":", 1)[0]
        out: List[Tuple[str, float]] = []
        for j, key in enumerate(self.vocab):
            if j == idx:
                continue
            if same_channel and not key.startswith(chan + ":"):
                continue
            e = self.embedding(j)
            ne = np.linalg.norm(e)
            if ne == 0:
                continue
            out.append((key, float(np.dot(base, e) / (nb * ne))))
        out.sort(key=lambda t: t[1], reverse=True)
        return out[:k]

    # ---- serialization ----
    def to_dict(self) -> dict:
        return {
            "dim": self.dim,
            "vocab": list(self.vocab),
            "fitted_size": self.fitted_size,
            "cooc": {str(i): {str(j): w for j, w in row.items()}
                     for i, row in self.cooc.items()},
        }

    @classmethod
    def from_dict(cls, d: dict, embeddings: np.ndarray | None = None) -> "CorrelationModel":
        m = cls(dim=int(d.get("dim", 64)))
        m.vocab = list(d.get("vocab", []))
        m.index = {k: i for i, k in enumerate(m.vocab)}
        m.fitted_size = int(d.get("fitted_size", 0))
        cooc: Dict[int, Dict[int, float]] = {}
        for i, row in d.get("cooc", {}).items():
            cooc[int(i)] = {int(j): float(w) for j, w in row.items()}
        m.cooc = cooc
        if embeddings is not None and len(embeddings):
            m.embeddings = np.asarray(embeddings, dtype=np.float64)
        else:
            m.embeddings = np.zeros((0, m.dim), dtype=np.float64)
        m.refresh_foldins()
        return m
