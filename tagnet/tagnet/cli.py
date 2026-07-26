"""Command-line interface. Every read command supports ``--json`` for machine
consumption (the Electron bridge always passes it). Human-readable tables go to
stdout otherwise.

Global: --data DIR (default $TAGNET_DATA or ./.tagnet), --offline, --json.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import List, Optional

from .config import CHANNELS, load_config
from .engine import Engine
from .ollama import OllamaClient, OllamaError


# ---------- helpers ----------
def _data_dir(args) -> Path:
    d = args.data or os.environ.get("TAGNET_DATA") or os.path.join(os.getcwd(), ".tagnet")
    return Path(d)


def _engine(args, *, need_ollama: bool = False) -> Engine:
    data = _data_dir(args)
    cfg = load_config(data)
    eng = Engine(data, cfg, offline=args.offline)
    eng.load()
    return eng


def _emit(args, obj) -> None:
    if getattr(args, "json", False):
        print(json.dumps(obj, ensure_ascii=False))
    else:
        _human(obj)


def _human(obj) -> None:
    if isinstance(obj, list):
        for row in obj:
            if isinstance(row, dict):
                print("  ".join(f"{k}={v}" for k, v in row.items()))
            else:
                print(row)
    elif isinstance(obj, dict):
        for k, v in obj.items():
            print(f"{k}: {v}")
    else:
        print(obj)


def _weights(args) -> Optional[dict]:
    w = {}
    if args.literal is not None: w["literal"] = args.literal
    if args.abstract is not None: w["abstract"] = args.abstract
    if args.feeling is not None: w["feeling"] = args.feeling
    return w or None


def _within(args) -> Optional[List[str]]:
    v = getattr(args, "within", None)
    if not v:
        return None
    return [s for s in v.split(",") if s]


def _read_text(path: str) -> str:
    return Path(path).read_text(encoding="utf-8", errors="replace")


# ---------- commands ----------
def cmd_add(args) -> int:
    eng = _engine(args, need_ollama=True)
    try:
        if args.stdin:
            text = sys.stdin.read()
            doc_id = args.id or "stdin"
            res = eng.add_text(doc_id, text, title=args.title)
            _emit(args, res)
            return 0
        results = []
        for f in args.files:
            doc_id = args.id or Path(f).stem
            title = args.title or Path(f).stem
            res = eng.add_text(doc_id, _read_text(f), title=title)
            results.append(res)
        _emit(args, results if len(results) != 1 else results[0])
        return 0
    except OllamaError as e:
        _emit(args, {"error": str(e), "unreachable": e.unreachable,
                     "model_missing": e.model_missing})
        return 3


def cmd_add_batch(args) -> int:
    """Read a JSON array (or JSONL) of {id,title,text} from stdin; tag all; save once."""
    eng = _engine(args, need_ollama=True)
    raw = sys.stdin.read().strip()
    docs = []
    if raw.startswith("["):
        docs = json.loads(raw)
    else:
        for line in raw.splitlines():
            line = line.strip()
            if line:
                docs.append(json.loads(line))
    out = []
    for d in docs:
        did = d.get("id") or d.get("doc_id")
        if not did:
            continue
        try:
            eng.add_text(did, d.get("text", ""), title=d.get("title"))
            out.append({"doc_id": did, "ok": True})
        except OllamaError as e:
            out.append({"doc_id": did, "ok": False, "error": str(e),
                        "unreachable": e.unreachable, "model_missing": e.model_missing})
            if e.unreachable:
                break
    _emit(args, out)
    return 0


def cmd_ingest_raw(args) -> int:
    """Offline ingest of already-produced raw tags (JSON on stdin)."""
    eng = _engine(args)
    raw_tags = json.loads(sys.stdin.read())
    res = eng.add_raw(args.id, raw_tags, title=args.title)
    _emit(args, res)
    return 0


def cmd_query(args) -> int:
    eng = _engine(args)
    if not eng.has_doc(args.doc_id):
        _emit(args, {"error": f"unknown doc '{args.doc_id}'"})
        return 2
    _emit(args, eng.query(args.doc_id, k=args.k, weights=_weights(args), within=_within(args)))
    return 0


def cmd_sim(args) -> int:
    eng = _engine(args)
    _emit(args, {"a": args.a, "b": args.b,
                 "similarity": eng.similarity(args.a, args.b, _weights(args))})
    return 0


def cmd_explain(args) -> int:
    eng = _engine(args)
    _emit(args, eng.explain(args.a, args.b, k=args.k, weights=_weights(args)))
    return 0


def cmd_correlate(args) -> int:
    eng = _engine(args)
    _emit(args, eng.correlate(args.channel, args.tag, k=args.k))
    return 0


def cmd_tagbank(args) -> int:
    eng = _engine(args)
    _emit(args, eng.tag_bank(within=_within(args)))
    return 0


def cmd_search(args) -> int:
    eng = _engine(args)
    _emit(args, eng.search(args.tags, mode=args.mode, within=_within(args)))
    return 0


def cmd_doctags(args) -> int:
    eng = _engine(args)
    _emit(args, eng.doc_tags(args.doc_id))
    return 0


def cmd_docs(args) -> int:
    """List tagged doc_ids (with titles) currently in the corpus."""
    eng = _engine(args)
    _emit(args, [{"doc_id": did, "title": eng.title_of(did)}
                 for did in eng.docs.doc_ids()])
    return 0


def cmd_alltags(args) -> int:
    """Every doc's canonical tags in one call ({doc_id: channel_tags})."""
    eng = _engine(args)
    _emit(args, eng.all_doc_tags())
    return 0


def cmd_remove(args) -> int:
    eng = _engine(args)
    eng.remove_many(args.doc_id)          # doc_id is a list (nargs='+')
    _emit(args, {"removed": args.doc_id})
    return 0


def cmd_refit(args) -> int:
    eng = _engine(args)
    eng.refit()
    eng.save()
    _emit(args, eng.stats())
    return 0


def cmd_rebuild(args) -> int:
    eng = _engine(args)
    eng.rebuild(save=True)
    _emit(args, eng.stats())
    return 0


def cmd_aliases(args) -> int:
    eng = _engine(args)
    _emit(args, eng.canon.alias_map(args.channel))
    return 0


def cmd_stats(args) -> int:
    eng = _engine(args)
    _emit(args, eng.stats())
    return 0


def cmd_ping(args) -> int:
    cfg = load_config(_data_dir(args))
    client = OllamaClient(cfg.ollama)
    _emit(args, {"ollama": client.available(), "url": cfg.ollama.url,
                 "chat_model": cfg.ollama.chat_model, "embed_model": cfg.ollama.embed_model})
    return 0


# ---------- parser ----------
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="tagnet", description="Local LLM tagging + similarity")
    p.add_argument("--data", help="data directory (default $TAGNET_DATA or ./.tagnet)")
    p.add_argument("--json", action="store_true", help="machine-readable JSON output")
    p.add_argument("--offline", action="store_true", help="never contact Ollama")
    sub = p.add_subparsers(dest="cmd", required=True)

    def wflags(sp):
        sp.add_argument("--literal", type=float, default=None)
        sp.add_argument("--abstract", type=float, default=None)
        sp.add_argument("--feeling", type=float, default=None)

    a = sub.add_parser("add", help="tag file(s) via Ollama and ingest")
    a.add_argument("files", nargs="*")
    a.add_argument("--id")
    a.add_argument("--title")
    a.add_argument("--stdin", action="store_true", help="read document text from stdin")
    a.set_defaults(func=cmd_add)

    ab = sub.add_parser("add-batch", help="tag many docs from JSON/JSONL on stdin")
    ab.set_defaults(func=cmd_add_batch)

    ir = sub.add_parser("ingest-raw", help="ingest raw tags JSON on stdin (offline)")
    ir.add_argument("--id", required=True)
    ir.add_argument("--title")
    ir.set_defaults(func=cmd_ingest_raw)

    q = sub.add_parser("query", help="nearest documents by association")
    q.add_argument("doc_id")
    q.add_argument("-k", type=int, default=10)
    q.add_argument("--within", help="comma-separated doc_ids to restrict candidates")
    wflags(q)
    q.set_defaults(func=cmd_query)

    s = sub.add_parser("sim", help="similarity between two docs")
    s.add_argument("a"); s.add_argument("b"); wflags(s)
    s.set_defaults(func=cmd_sim)

    e = sub.add_parser("explain", help="top contributing tag pairs")
    e.add_argument("a"); e.add_argument("b"); e.add_argument("-k", type=int, default=8)
    wflags(e); e.set_defaults(func=cmd_explain)

    c = sub.add_parser("correlate", help="tags most correlated with a tag")
    c.add_argument("channel", choices=CHANNELS); c.add_argument("tag")
    c.add_argument("-k", type=int, default=15); c.set_defaults(func=cmd_correlate)

    tb = sub.add_parser("tagbank", help="all canonical tags with doc frequency")
    tb.add_argument("--within"); tb.set_defaults(func=cmd_tagbank)

    se = sub.add_parser("search", help="docs carrying given canonical tag keys")
    se.add_argument("tags", nargs="+", help='"channel:tag" keys')
    se.add_argument("--mode", choices=["any", "all"], default="any")
    se.add_argument("--within"); se.set_defaults(func=cmd_search)

    dt = sub.add_parser("doctags", help="a document's canonical tags")
    dt.add_argument("doc_id"); dt.set_defaults(func=cmd_doctags)

    sub.add_parser("docs", help="list tagged doc_ids with titles").set_defaults(func=cmd_docs)
    sub.add_parser("alltags", help="every doc's canonical tags in one call").set_defaults(func=cmd_alltags)

    rm = sub.add_parser("remove", help="tombstone one or more documents")
    rm.add_argument("doc_id", nargs="+"); rm.set_defaults(func=cmd_remove)

    sub.add_parser("refit", help="force a refit now").set_defaults(func=cmd_refit)
    sub.add_parser("rebuild", help="rebuild derived state from the log").set_defaults(func=cmd_rebuild)

    al = sub.add_parser("aliases", help="alias map for threshold inspection")
    al.add_argument("channel", nargs="?", choices=CHANNELS); al.set_defaults(func=cmd_aliases)

    sub.add_parser("stats", help="corpus stats").set_defaults(func=cmd_stats)
    sub.add_parser("ping", help="check Ollama availability").set_defaults(func=cmd_ping)
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except BrokenPipeError:
        return 0
    except Exception as e:  # surface as JSON when asked, else re-raise-ish
        if getattr(args, "json", False):
            print(json.dumps({"error": str(e), "type": type(e).__name__}))
            return 1
        sys.stderr.write(f"tagnet: {type(e).__name__}: {e}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
