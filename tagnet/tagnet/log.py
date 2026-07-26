"""Append-only JSONL event log — the durable source of truth.

One JSON object per line. Two event types:

  {"type":"tagged", "doc_id":..., "ts":..., "model":..., "prompt_version":N,
   "text_ref": {"kind":"inline","text":...} | {"kind":"path","path":...,"sha256":...},
   "raw_tags": {"literal":[{"tag":..,"score":..}], "abstract":[...], "feeling":[...]},
   "meta": {...}}

  {"type":"removed", "doc_id":..., "ts":...}   # tombstone

Re-tagging appends a new "tagged" event; the latest event per doc_id wins.
Everything else in tagnet is a materialized view rebuildable from this file.
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Iterator, List, Optional


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class EventLog:
    def __init__(self, path: os.PathLike | str):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)

    # ---- writing ----
    def _append(self, obj: dict) -> dict:
        obj.setdefault("ts", _now_iso())
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(obj, ensure_ascii=False) + "\n")
        return obj

    def append_tagged(self, doc_id: str, raw_tags: dict, *, model: str,
                      prompt_version: int, text_ref: Optional[dict] = None,
                      meta: Optional[dict] = None) -> dict:
        return self._append({
            "type": "tagged",
            "doc_id": doc_id,
            "model": model,
            "prompt_version": prompt_version,
            "text_ref": text_ref or {"kind": "inline", "text": ""},
            "raw_tags": raw_tags,
            "meta": meta or {},
        })

    def append_removed(self, doc_id: str) -> dict:
        return self._append({"type": "removed", "doc_id": doc_id})

    # ---- reading ----
    def iter_events(self) -> Iterator[dict]:
        if not self.path.exists():
            return
        with open(self.path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    yield json.loads(line)
                except json.JSONDecodeError:
                    # A corrupt trailing line (e.g. crash mid-write) must not
                    # sink the whole corpus; skip it.
                    continue

    def latest_state(self) -> Dict[str, dict]:
        """doc_id -> latest 'tagged' event, with tombstoned docs removed.

        Preserves insertion order of first appearance among live docs.
        """
        latest: Dict[str, dict] = {}
        removed: set = set()
        order: List[str] = []
        for ev in self.iter_events():
            did = ev.get("doc_id")
            if not did:
                continue
            t = ev.get("type")
            if t == "removed":
                removed.add(did)
                latest.pop(did, None)
            elif t == "tagged":
                if did not in order:
                    order.append(did)
                removed.discard(did)
                latest[did] = ev
        return {d: latest[d] for d in order if d in latest and d not in removed}

    def doc_ids(self) -> List[str]:
        return list(self.latest_state().keys())
