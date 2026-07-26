"""Thin Ollama HTTP client (chat + embeddings).

All external API calls in tagnet go through here. Every method raises
OllamaError on transport/HTTP failure so callers can distinguish "server
unreachable" / "model missing" from a parse problem and degrade gracefully.
"""
from __future__ import annotations

from typing import List, Optional
import json

import requests

from .config import OllamaConfig


class OllamaError(RuntimeError):
    """Transport or HTTP-level failure talking to Ollama."""
    def __init__(self, message: str, *, unreachable: bool = False,
                 model_missing: bool = False):
        super().__init__(message)
        self.unreachable = unreachable
        self.model_missing = model_missing


class OllamaClient:
    def __init__(self, cfg: OllamaConfig):
        self.cfg = cfg

    # ---- chat ----
    def chat_json(self, system: str, user: str, *, temperature: float = 0.2) -> str:
        """Single-turn chat constrained to JSON output. Returns raw content."""
        url = self.cfg.url.rstrip("/") + "/api/chat"
        payload = {
            "model": self.cfg.chat_model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "format": "json",
            "stream": False,
            # num_ctx: without it Ollama's per-model default context silently
            # truncates long prompts from the TOP (system instructions first),
            # yielding valid-but-empty JSON — tags "succeed" with nothing.
            "options": {"temperature": temperature, "num_ctx": self.cfg.num_ctx},
        }
        try:
            r = requests.post(url, json=payload, timeout=self.cfg.timeout)
        except requests.exceptions.ConnectionError as e:
            raise OllamaError(f"Ollama unreachable at {self.cfg.url}: {e}",
                              unreachable=True)
        except requests.exceptions.RequestException as e:
            raise OllamaError(f"Ollama request failed: {e}")
        if r.status_code == 404:
            raise OllamaError(f"chat model '{self.cfg.chat_model}' not found "
                              f"(try: ollama pull {self.cfg.chat_model})",
                              model_missing=True)
        if not r.ok:
            raise OllamaError(f"Ollama HTTP {r.status_code}: {r.text[:200]}")
        try:
            data = r.json()
            return data["message"]["content"]
        except (ValueError, KeyError) as e:
            raise OllamaError(f"unexpected chat response shape: {e}")

    # ---- embeddings ----
    def embed(self, text: str) -> Optional[List[float]]:
        """Embed one string. Returns None on any failure (caller falls back)."""
        url = self.cfg.url.rstrip("/") + "/api/embeddings"
        payload = {"model": self.cfg.embed_model, "prompt": str(text)}
        try:
            r = requests.post(url, json=payload, timeout=self.cfg.timeout)
        except requests.exceptions.RequestException:
            return None
        if not r.ok:
            return None
        try:
            data = r.json()
        except ValueError:
            return None
        emb = data.get("embedding")
        if emb is None and isinstance(data.get("embeddings"), list) and data["embeddings"]:
            emb = data["embeddings"][0]
        if not isinstance(emb, list) or not emb:
            return None
        return [float(x) for x in emb]

    def available(self) -> bool:
        """Cheap reachability probe."""
        try:
            r = requests.get(self.cfg.url.rstrip("/") + "/api/tags",
                             timeout=min(5.0, self.cfg.timeout))
            return r.ok
        except requests.exceptions.RequestException:
            return False
