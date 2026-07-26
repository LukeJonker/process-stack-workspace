"""Configuration: dataclass with TOML + env-var loading.

Precedence (low -> high): dataclass defaults < tagnet.toml in the data dir <
environment variables (TAGNET_*). Everything is optional; with no config
file and no env, the defaults below are used.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Dict, Optional

try:
    import tomllib  # Python 3.11+
except ModuleNotFoundError:  # pragma: no cover
    tomllib = None

# The three tag channels, in canonical order. Co-occurrence is accumulated
# across channels within a document; document vectors + similarity are
# computed per channel.
CHANNELS = ("literal", "abstract", "feeling")

# Rough per-channel tag-count guidance handed to the LLM prompt.
CHANNEL_GUIDANCE = {
    "literal": "concrete topics, entities, techniques (roughly 15-25 tags)",
    "abstract": "themes and concepts (roughly 5-10 tags)",
    "feeling": "emotional tone (roughly 5-10 tags) — OMIT ENTIRELY if the "
               "text carries no emotional content (e.g. code, reference notes)",
}


@dataclass
class OllamaConfig:
    url: str = "http://127.0.0.1:11434"
    chat_model: str = "llama3.2:3b"
    embed_model: str = "nomic-embed-text"
    # Read timeout for a single Ollama request. Tagging a long note is one
    # non-streamed chat call, so this must cover the model's full generation
    # time on CPU — 120s was too short for long documents. Override with
    # tagnet.toml [ollama] timeout or the TAGNET_OLLAMA_TIMEOUT env var.
    timeout: float = 300.0
    # Context window for the tagging chat call. Ollama's per-model default
    # (often 2048-4096) silently DROPS the oldest prompt tokens when a long
    # document overflows it — the system instructions go first, and the model
    # then returns valid-but-empty JSON: a "successful" tag run with no tags.
    # 8192 covers the tagger's 12k-char document cap with headroom.
    num_ctx: int = 8192


@dataclass
class Config:
    # ── Ollama ──
    ollama: OllamaConfig = field(default_factory=OllamaConfig)

    # ── tagging ──
    rank_normalize_scores: bool = True
    prompt_version: int = 1

    # ── canonicalization ──
    default_threshold: float = 0.85
    # optional per-channel overrides, e.g. {"feeling": 0.88}
    channel_thresholds: Dict[str, float] = field(default_factory=dict)

    # ── model / refit ──
    dim: int = 64
    refit_every_docs: int = 25
    refit_unfitted_frac: float = 0.10

    # ── query ──
    default_weights: Dict[str, float] = field(
        default_factory=lambda: {"literal": 1.0, "abstract": 1.0, "feeling": 1.0}
    )

    def threshold_for(self, channel: str) -> float:
        return float(self.channel_thresholds.get(channel, self.default_threshold))

    # ---- serialization (config snapshot lives in derived state) ----
    def snapshot(self) -> dict:
        d = asdict(self)
        return d

    @classmethod
    def from_snapshot(cls, d: dict) -> "Config":
        d = dict(d or {})
        oll = d.pop("ollama", {}) or {}
        cfg = cls(**{k: v for k, v in d.items() if k in cls.__dataclass_fields__})
        cfg.ollama = OllamaConfig(**{k: v for k, v in oll.items()
                                     if k in OllamaConfig.__dataclass_fields__})
        return cfg


def _apply_toml(cfg: Config, data: dict) -> None:
    oll = data.get("ollama", {})
    if "url" in oll: cfg.ollama.url = str(oll["url"])
    if "chat_model" in oll: cfg.ollama.chat_model = str(oll["chat_model"])
    if "embed_model" in oll: cfg.ollama.embed_model = str(oll["embed_model"])
    if "timeout" in oll: cfg.ollama.timeout = float(oll["timeout"])
    if "num_ctx" in oll: cfg.ollama.num_ctx = int(oll["num_ctx"])

    tag = data.get("tagging", {})
    if "rank_normalize_scores" in tag:
        cfg.rank_normalize_scores = bool(tag["rank_normalize_scores"])
    if "prompt_version" in tag:
        cfg.prompt_version = int(tag["prompt_version"])

    can = data.get("canonicalize", {})
    if "default_threshold" in can:
        cfg.default_threshold = float(can["default_threshold"])
    for ch in CHANNELS:
        if ch in can:
            cfg.channel_thresholds[ch] = float(can[ch])

    mod = data.get("model", {})
    if "dim" in mod: cfg.dim = int(mod["dim"])
    if "refit_every_docs" in mod: cfg.refit_every_docs = int(mod["refit_every_docs"])
    if "refit_unfitted_frac" in mod:
        cfg.refit_unfitted_frac = float(mod["refit_unfitted_frac"])

    q = data.get("query", {})
    w = q.get("default_weights")
    if isinstance(w, dict):
        for ch in CHANNELS:
            if ch in w:
                cfg.default_weights[ch] = float(w[ch])


def _apply_env(cfg: Config) -> None:
    env = os.environ
    if "TAGNET_OLLAMA_URL" in env: cfg.ollama.url = env["TAGNET_OLLAMA_URL"]
    if "TAGNET_CHAT_MODEL" in env: cfg.ollama.chat_model = env["TAGNET_CHAT_MODEL"]
    if "TAGNET_EMBED_MODEL" in env: cfg.ollama.embed_model = env["TAGNET_EMBED_MODEL"]
    if "TAGNET_OLLAMA_TIMEOUT" in env:
        try: cfg.ollama.timeout = float(env["TAGNET_OLLAMA_TIMEOUT"])
        except ValueError: pass
    if "TAGNET_NUM_CTX" in env:
        try: cfg.ollama.num_ctx = int(env["TAGNET_NUM_CTX"])
        except ValueError: pass
    if "TAGNET_DIM" in env:
        try: cfg.dim = int(env["TAGNET_DIM"])
        except ValueError: pass
    if "TAGNET_DEFAULT_THRESHOLD" in env:
        try: cfg.default_threshold = float(env["TAGNET_DEFAULT_THRESHOLD"])
        except ValueError: pass


def load_config(data_dir: os.PathLike | str) -> Config:
    """Build a Config from tagnet.toml in the data dir, then env overrides."""
    cfg = Config()
    toml_path = Path(data_dir) / "tagnet.toml"
    if tomllib is not None and toml_path.exists():
        try:
            with open(toml_path, "rb") as f:
                _apply_toml(cfg, tomllib.load(f))
        except Exception:
            pass
    _apply_env(cfg)
    return cfg
