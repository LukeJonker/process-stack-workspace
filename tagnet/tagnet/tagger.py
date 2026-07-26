"""Tagger: turn a document's text into raw per-channel tags via Ollama chat.

Produces the *raw, un-canonicalized* tag output that is stored verbatim in the
event log. Canonicalization happens downstream (canonicalize.py). Optional
rank normalization (on by default) counters the LLM's tendency to compress
scores into 0.7-0.95 by respacing them within each channel.
"""
from __future__ import annotations

import json
import re
from typing import Dict, List, Optional

from .config import CHANNELS, CHANNEL_GUIDANCE, Config
from .ollama import OllamaClient


class TaggerError(RuntimeError):
    pass


def _build_system(cfg: Config) -> str:
    lines = [
        "You are a precise document-tagging engine. Read the document and emit "
        "tags in three channels. Respond with a SINGLE JSON object and nothing else.",
        "",
        "Channels:",
    ]
    for ch in CHANNELS:
        lines.append(f'  - "{ch}": {CHANNEL_GUIDANCE[ch]}')
    lines += [
        "",
        "Each tag is an object {\"tag\": <short lowercase phrase>, \"score\": <0..1 relevance>}.",
        "Scores reflect how central the tag is to THIS document. Use the full range.",
        "IMPORTANT: only include a 'feeling' tag when the document genuinely carries "
        "emotional tone. For code, reference material, or neutral technical notes, "
        "return an empty feeling list — do not invent feelings.",
        "",
        "Output shape (channels may be empty arrays):",
        '{"literal":[{"tag":"...","score":0.9}],"abstract":[{"tag":"...","score":0.7}],"feeling":[]}',
    ]
    return "\n".join(lines)


def _extract_json(text: str) -> dict:
    text = (text or "").strip()
    m = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    if m:
        text = m.group(1)
    else:
        i, j = text.find("{"), text.rfind("}")
        if i != -1 and j != -1 and j > i:
            text = text[i:j + 1]
    return json.loads(text)


class Tagger:
    def __init__(self, cfg: Config, ollama: OllamaClient):
        self.cfg = cfg
        self.ollama = ollama
        self._system = _build_system(cfg)

    def _user(self, text: str) -> str:
        text = str(text or "").strip()
        if len(text) > 12000:                     # keep prompts bounded
            text = text[:12000] + "\n...[truncated]"
        return f"Document:\n\"\"\"\n{text}\n\"\"\""

    def tag(self, text: str, *, retries: int = 2) -> Dict[str, list]:
        """Return {channel: [{"tag","score"}, ...]}. Retries parse failures and
        empty results (a non-trivial document should always yield tags)."""
        last_err: Optional[Exception] = None
        nontrivial = len(str(text or "").strip()) > 200
        for _ in range(retries + 1):
            content = self.ollama.chat_json(self._system, self._user(text),
                                            temperature=0.2)
            try:
                data = _extract_json(content)
            except (json.JSONDecodeError, ValueError) as e:
                last_err = e
                continue
            result = self._normalize(data)
            # All channels empty on real content = the model lost the
            # instructions (e.g. context overflow) — retry, never "succeed".
            if nontrivial and not any(result.get(ch) for ch in CHANNELS):
                last_err = ValueError("model returned no tags")
                continue
            return result
        raise TaggerError(
            f"tagging produced no usable tags after retries: {last_err} "
            "(if this is a very long document, the chat model's context may be too small)")

    # ---- post-processing ----
    def _normalize(self, data: dict) -> Dict[str, list]:
        raw: Dict[str, list] = {}
        for ch in CHANNELS:
            items = data.get(ch) or []
            if not isinstance(items, list):
                items = []
            seen: Dict[str, float] = {}
            for it in items:
                if isinstance(it, dict):
                    tag, score = it.get("tag"), it.get("score", 0.8)
                elif isinstance(it, str):
                    tag, score = it, 0.8
                else:
                    continue
                if not tag:
                    continue
                t = re.sub(r"\s+", " ", str(tag).strip().lower())
                if not t:
                    continue
                try:
                    s = float(score)
                except (TypeError, ValueError):
                    s = 0.8
                s = min(1.0, max(0.0, s))
                if s <= 0.0:
                    s = 0.05
                seen[t] = max(seen.get(t, 0.0), s)     # dedupe within channel -> max
            ch_items = [{"tag": t, "score": s} for t, s in seen.items()]
            if self.cfg.rank_normalize_scores:
                ch_items = _rank_normalize(ch_items)
            raw[ch] = ch_items
        return raw


def _rank_normalize(items: List[dict]) -> List[dict]:
    """Respace scores evenly in (0, 1] by descending rank within the channel."""
    n = len(items)
    if n == 0:
        return items
    ordered = sorted(items, key=lambda x: x["score"], reverse=True)
    for i, it in enumerate(ordered):
        it["score"] = round((n - i) / n, 4)
    return ordered
