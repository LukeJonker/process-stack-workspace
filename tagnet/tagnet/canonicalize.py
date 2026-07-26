"""Canonicalization: map raw LLM tags to a canonical per-channel vocabulary.

Canonicalization is a *view*, not a mutation — raw tags stay in the event log,
so changing the threshold and rebuilding re-canonicalizes the whole corpus.

A raw tag is normalized (lowercase, strip punctuation, collapse whitespace),
then merged into an existing canonical tag in the same channel when their
Ollama embeddings have cosine >= the channel threshold; otherwise it becomes a
new canonical tag. When the embedding endpoint is unavailable, canonicalization
degrades to exact-string matching (logged once).
"""
from __future__ import annotations

import re
import sys
from typing import Dict, List, Optional

import numpy as np

from .config import CHANNELS, Config
from .ollama import OllamaClient

_WS = re.compile(r"\s+")
_PUNCT = re.compile(r"[^\w\s-]", re.UNICODE)


def normalize_tag(s: str) -> str:
    s = str(s).lower().strip()
    s = s.replace("_", " ")
    s = _PUNCT.sub("", s)        # drop punctuation, keep word chars / space / hyphen
    s = _WS.sub(" ", s).strip()
    return s


def _singularize(w: str) -> str:
    """Very light, conservative singularizer for regular English plurals, so
    'distributions' and 'distribution' share a match key. Only touches regular
    plural endings; irregular words are left alone (no false merges)."""
    if len(w) <= 3:
        return w
    if w.endswith("ies"):
        return w[:-3] + "y"                     # categories -> category
    if w.endswith(("ses", "xes", "zes", "ches", "shes")):
        return w[:-2]                           # boxes -> box, classes -> class
    if w.endswith("s") and not w.endswith("ss"):
        return w[:-1]                           # distributions -> distribution
    return w


def match_key(norm: str) -> str:
    """A morphology-insensitive key for a normalized tag: singularize each word.
    Two tags with the same match key (e.g. singular/plural) merge to one
    canonical tag even without embeddings."""
    return " ".join(_singularize(w) for w in norm.split())


class Canonicalizer:
    def __init__(self, cfg: Config, ollama: Optional[OllamaClient]):
        self.cfg = cfg
        self.ollama = ollama
        self.alias: Dict[str, Dict[str, str]] = {ch: {} for ch in CHANNELS}
        self.canon: Dict[str, List[str]] = {ch: [] for ch in CHANNELS}   # canonical tags (no prefix)
        self.mkeys: Dict[str, Dict[str, str]] = {ch: {} for ch in CHANNELS}  # match_key -> canonical
        self.canon_emb: Dict[str, np.ndarray] = {}                        # "channel:tag" -> unit vec
        self._embed_cache: Dict[str, Optional[np.ndarray]] = {}
        self._warned = False

    # ---- embedding helper (unit-normalized) ----
    def _embed(self, text: str) -> Optional[np.ndarray]:
        if text in self._embed_cache:
            return self._embed_cache[text]
        vec: Optional[np.ndarray] = None
        v = self.ollama.embed(text) if self.ollama else None
        if v is not None:
            a = np.asarray(v, dtype=np.float64)
            n = np.linalg.norm(a)
            if n > 0:
                vec = a / n
        self._embed_cache[text] = vec
        return vec

    def _warn_once(self) -> None:
        if not self._warned:
            self._warned = True
            sys.stderr.write("[tagnet] embedding endpoint unavailable; falling back "
                             "to exact-string canonicalization\n")

    # ---- core ----
    def canonical_key(self, channel: str, raw: str) -> Optional[str]:
        if channel not in self.alias:
            return None
        norm = normalize_tag(raw)
        if not norm:
            return None
        # already a canonical tag, or a known alias
        if norm in self.canon[channel]:
            return f"{channel}:{norm}"
        if norm in self.alias[channel]:
            return f"{channel}:{self.alias[channel][norm]}"

        # morphological merge (singular/plural etc.) — deterministic, no embeddings needed
        mk = match_key(norm)
        hit = self.mkeys[channel].get(mk)
        if hit is not None:
            self.alias[channel][norm] = hit
            return f"{channel}:{hit}"

        emb = self._embed(norm)
        if emb is not None and self.canon[channel]:
            best, best_cos = None, -1.0
            for c in self.canon[channel]:
                ce = self.canon_emb.get(f"{channel}:{c}")
                if ce is None:
                    continue
                cos = float(np.dot(emb, ce))
                if cos > best_cos:
                    best, best_cos = c, cos
            if best is not None and best_cos >= self.cfg.threshold_for(channel):
                self.alias[channel][norm] = best
                return f"{channel}:{best}"
        elif emb is None:
            self._warn_once()

        # new canonical tag
        self.canon[channel].append(norm)
        self.alias[channel][norm] = norm
        self.mkeys[channel][mk] = norm
        if emb is not None:
            self.canon_emb[f"{channel}:{norm}"] = emb
        return f"{channel}:{norm}"

    def canonicalize_doc(self, raw_tags: Dict[str, list]) -> Dict[str, Dict[str, float]]:
        """Map one document's raw per-channel tags to canonical {channel:{key:score}}.

        Duplicate canonical tags within a channel take the max score.
        """
        out: Dict[str, Dict[str, float]] = {ch: {} for ch in CHANNELS}
        for ch in CHANNELS:
            for item in raw_tags.get(ch, []) or []:
                if isinstance(item, dict):
                    raw, score = item.get("tag"), item.get("score", 1.0)
                else:
                    raw, score = item, 1.0
                if not raw:
                    continue
                key = self.canonical_key(ch, raw)
                if key is None:
                    continue
                score = float(score)
                out[ch][key] = max(out[ch].get(key, 0.0), score)
        return {ch: tags for ch, tags in out.items() if tags}

    def alias_map(self, channel: Optional[str] = None) -> dict:
        if channel:
            return dict(self.alias.get(channel, {}))
        return {ch: dict(self.alias[ch]) for ch in CHANNELS}

    # ---- serialization ----
    def to_dict(self) -> dict:
        return {
            "alias": {ch: dict(self.alias[ch]) for ch in CHANNELS},
            "canon": {ch: list(self.canon[ch]) for ch in CHANNELS},
        }

    def load_dict(self, d: dict, canon_emb: Optional[Dict[str, np.ndarray]] = None) -> None:
        al = d.get("alias", {}) or {}
        cn = d.get("canon", {}) or {}
        for ch in CHANNELS:
            self.alias[ch] = dict(al.get(ch, {}))
            self.canon[ch] = list(cn.get(ch, []))
            self.mkeys[ch] = {match_key(c): c for c in self.canon[ch]}
        if canon_emb:
            self.canon_emb = dict(canon_emb)
