"""tagnet — local LLM tagging + tag-correlation similarity for notes.

The durable source of truth is an append-only JSONL event log (log.py).
Everything else — canonical vocabulary, alias maps, co-occurrence, tag
embeddings, document vectors — is a materialized view rebuildable from the
log alone (store.py / engine.py).
"""

from .config import Config, CHANNELS
from .engine import Engine

__all__ = ["Config", "CHANNELS", "Engine"]
__version__ = "0.1.0"
