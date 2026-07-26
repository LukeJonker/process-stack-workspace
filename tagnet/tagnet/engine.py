"""Engine: orchestrates log -> canonicalize -> co-occurrence/factorization ->
documents, plus the refit policy, rebuild, and the query surfaces the CLI and
the Electron bridge call.

Derived state (vocab, aliases, co-occurrence, embeddings, doc vectors) is a
materialized view; ``rebuild()`` reproduces all of it from the event log alone.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from .canonicalize import Canonicalizer
from .config import CHANNELS, Config, load_config
from .documents import DocumentStore
from .log import EventLog
from .matrix import CorrelationModel
from .ollama import OllamaClient
from .tagger import Tagger
from . import store as _store


class Engine:
    def __init__(self, data_dir: os.PathLike | str,
                 cfg: Optional[Config] = None, *, offline: bool = False):
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.cfg = cfg or load_config(self.data_dir)
        self.offline = offline
        self.ollama = None if offline else OllamaClient(self.cfg.ollama)

        self.log = EventLog(self.data_dir / "events.jsonl")
        self.model = CorrelationModel(dim=self.cfg.dim)
        self.canon = Canonicalizer(self.cfg, self.ollama)
        self.docs = DocumentStore(self.model)
        self._tagger: Optional[Tagger] = None

        self.docs_since_refit = 0
        # cache of each live doc's flat (index, score) contribution, so a
        # re-tag can subtract the old contribution before adding the new one.
        self._doc_items: Dict[str, List[Tuple[int, float]]] = {}
        self._titles: Optional[Dict[str, str]] = None   # doc_id -> title, lazy

    # ---- lazy tagger ----
    @property
    def tagger(self) -> Tagger:
        if self.ollama is None:
            raise RuntimeError("tagging requires Ollama (engine is offline)")
        if self._tagger is None:
            self._tagger = Tagger(self.cfg, self.ollama)
        return self._tagger

    # ---- load / save ----
    def load(self) -> "Engine":
        if _store.state_exists(self.data_dir):
            _store.load_state(self, self.data_dir)
        elif self.log.path.exists():
            self.rebuild(save=True)
        return self

    def save(self) -> None:
        _store.save_state(self, self.data_dir)

    # ---- ingestion ----
    def _flat_items(self, channel_tags: Dict[str, Dict[str, float]]) -> List[Tuple[int, float]]:
        items: List[Tuple[int, float]] = []
        for ch in CHANNELS:
            for key, score in (channel_tags.get(ch) or {}).items():
                items.append((self.model.ensure_tag(key), float(score)))
        return items

    def _ingest_tags(self, doc_id: str, channel_tags: Dict[str, Dict[str, float]],
                     *, count_doc: bool) -> None:
        # subtract a prior contribution if this doc was already ingested
        old = self._doc_items.pop(doc_id, None)
        if old is not None:
            self.model.remove_document(old)
        items = self._flat_items(channel_tags)
        self.model.add_document(items)
        self._doc_items[doc_id] = items
        self.docs.set_doc(doc_id, channel_tags)
        if count_doc:
            self.docs_since_refit += 1

    def _refit_due(self) -> bool:
        total = self.model.size
        if total == 0:
            return False
        if self.docs_since_refit >= self.cfg.refit_every_docs:
            return True
        if self.model.unfitted_count > self.cfg.refit_unfitted_frac * total:
            return True
        return False

    def refit(self) -> None:
        self.model.refit()
        self.docs_since_refit = 0
        self.docs.clear_cache()

    def _after_ingest(self) -> None:
        if self._refit_due():
            self.refit()
        else:
            self.model.refresh_foldins()
            self.docs.clear_cache()

    # ---- public ingest API ----
    def add_text(self, doc_id: str, text: str, *, meta: Optional[dict] = None,
                 title: Optional[str] = None) -> dict:
        """Tag ``text`` via Ollama, append to the log, ingest, and refit if due."""
        raw = self.tagger.tag(text)
        return self.add_raw(doc_id, raw, text=text, meta=meta, title=title)

    def add_raw(self, doc_id: str, raw_tags: dict, *, text: str = "",
                meta: Optional[dict] = None, title: Optional[str] = None) -> dict:
        """Ingest already-produced raw tags (also used by rebuild, offline)."""
        preview = (text or "")[:400]
        text_ref = {"kind": "inline", "text": preview, "len": len(text or "")}
        m = dict(meta or {})
        if title:
            m.setdefault("title", title)
        self.log.append_tagged(doc_id, raw_tags, model=self.cfg.ollama.chat_model,
                               prompt_version=self.cfg.prompt_version,
                               text_ref=text_ref, meta=m)
        channel_tags = self.canon.canonicalize_doc(raw_tags)
        self._ingest_tags(doc_id, channel_tags, count_doc=True)
        self._after_ingest()
        self._titles = None
        self.save()
        return {"doc_id": doc_id, "channel_tags": channel_tags,
                "refit": self.docs_since_refit == 0}

    def remove(self, doc_id: str) -> None:
        self.log.append_removed(doc_id)
        old = self._doc_items.pop(doc_id, None)
        if old is not None:
            self.model.remove_document(old)
        self.docs.remove_doc(doc_id)
        self._after_ingest()
        self._titles = None
        self.save()

    def remove_many(self, doc_ids) -> None:
        """Tombstone several documents, refitting + saving only once."""
        changed = False
        for doc_id in doc_ids:
            self.log.append_removed(doc_id)
            old = self._doc_items.pop(doc_id, None)
            if old is not None:
                self.model.remove_document(old)
            self.docs.remove_doc(doc_id)
            changed = True
        if changed:
            self._after_ingest()
            self._titles = None
            self.save()

    # ---- rebuild (from log alone) ----
    def rebuild(self, *, save: bool = True) -> None:
        self.model = CorrelationModel(dim=self.cfg.dim)
        self.canon = Canonicalizer(self.cfg, self.ollama)
        self.docs = DocumentStore(self.model)
        self._doc_items = {}
        self._titles = None
        self.docs_since_refit = 0
        for doc_id, ev in self.log.latest_state().items():
            channel_tags = self.canon.canonicalize_doc(ev.get("raw_tags", {}))
            self._ingest_tags(doc_id, channel_tags, count_doc=False)
        self.model.refit()
        self.docs.clear_cache()
        if save:
            self.save()

    # ---- query surfaces ----
    def _weights(self, weights: Optional[Dict[str, float]]) -> Dict[str, float]:
        w = dict(self.cfg.default_weights)
        if weights:
            for ch in CHANNELS:
                if ch in weights and weights[ch] is not None:
                    w[ch] = float(weights[ch])
        return w

    def query(self, doc_id: str, k: int = 10,
              weights: Optional[Dict[str, float]] = None,
              within: Optional[List[str]] = None) -> List[dict]:
        w = self._weights(weights)
        results = self.docs.query(doc_id, k=max(k, len(self.docs.docs)), weights=w)
        allow = set(within) if within else None
        out = []
        for did, score in results:
            if allow is not None and did not in allow:
                continue
            out.append({"doc_id": did, "score": round(float(score), 6),
                        "title": self.title_of(did)})
            if len(out) >= k:
                break
        return out

    def similarity(self, a: str, b: str,
                   weights: Optional[Dict[str, float]] = None) -> float:
        return round(self.docs.similarity(a, b, self._weights(weights)), 6)

    def explain(self, a: str, b: str, k: int = 8,
                weights: Optional[Dict[str, float]] = None) -> List[dict]:
        pairs = self.docs.explain(a, b, k=k, weights=self._weights(weights))
        for p in pairs:
            p["contribution"] = round(p["contribution"], 6)
        return pairs

    def correlate(self, channel: str, tag: str, k: int = 15) -> List[dict]:
        key = f"{channel}:{tag}"
        idx = self.model.index.get(key)
        if idx is None:
            # maybe an alias for a canonical tag
            canon = self.canon.alias.get(channel, {}).get(tag)
            if canon:
                idx = self.model.index.get(f"{channel}:{canon}")
        if idx is None:
            return []
        return [{"channel": k2.split(":", 1)[0], "tag": k2.split(":", 1)[1],
                 "score": round(s, 6)}
                for k2, s in self.model.correlate(idx, k=k)]

    # ---- tag bank / search ----
    def tag_bank(self, within: Optional[List[str]] = None) -> List[dict]:
        """Every canonical tag with its channel and document frequency."""
        allow = set(within) if within else None
        counts: Dict[str, int] = {}
        for did, chans in self.docs.docs.items():
            if allow is not None and did not in allow:
                continue
            for ch in CHANNELS:
                for key in (chans.get(ch) or {}):
                    counts[key] = counts.get(key, 0) + 1
        out = [{"channel": k.split(":", 1)[0], "tag": k.split(":", 1)[1],
                "key": k, "count": c} for k, c in counts.items()]
        out.sort(key=lambda t: (-t["count"], t["channel"], t["tag"]))
        return out

    def search(self, tags: List[str], *, mode: str = "any",
               within: Optional[List[str]] = None) -> List[dict]:
        """Find documents carrying the given canonical tag keys ("channel:tag").

        ``mode`` is "any" (union) or "all" (intersection).
        """
        want = set(tags)
        allow = set(within) if within else None
        out = []
        for did, chans in self.docs.docs.items():
            if allow is not None and did not in allow:
                continue
            have = set()
            for ch in CHANNELS:
                have.update((chans.get(ch) or {}).keys())
            hit = want & have
            if not hit:
                continue
            if mode == "all" and len(hit) < len(want):
                continue
            out.append({"doc_id": did, "title": self.title_of(did),
                        "matched": sorted(hit), "match_count": len(hit)})
        out.sort(key=lambda d: (-d["match_count"], d["title"] or d["doc_id"]))
        return out

    def stats(self) -> dict:
        per_channel = {ch: 0 for ch in CHANNELS}
        for key in self.model.vocab:
            ch = key.split(":", 1)[0]
            if ch in per_channel:
                per_channel[ch] += 1
        return {
            "docs": len(self.docs.docs),
            "vocab": self.model.size,
            "vocab_per_channel": per_channel,
            "unfitted": self.model.unfitted_count,
            "fitted_size": self.model.fitted_size,
            "docs_since_refit": self.docs_since_refit,
            "dim": self.model.dim,
            "offline": self.offline,
        }

    # ---- helpers ----
    def title_of(self, doc_id: str) -> Optional[str]:
        if self._titles is None:
            self._titles = {did: ((ev.get("meta") or {}).get("title"))
                            for did, ev in self.log.latest_state().items()}
        return self._titles.get(doc_id)

    def has_doc(self, doc_id: str) -> bool:
        return doc_id in self.docs.docs

    def doc_tags(self, doc_id: str) -> Dict[str, Dict[str, float]]:
        return self.docs.docs.get(doc_id, {})

    def all_doc_tags(self) -> Dict[str, Dict[str, Dict[str, float]]]:
        """Every doc's canonical tags at once (one call warms the whole tag UI)."""
        return dict(self.docs.docs)
