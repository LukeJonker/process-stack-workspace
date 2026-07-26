# tagnet v1 — implementation plan

A local pipeline that tags notes, papers, and journal entries with an LLM
(via Ollama), learns tag-to-tag correlation from accumulated co-occurrence
statistics, and computes channel-weighted similarity between documents.

This plan is the spec. Architectural decisions below are **settled — do not
relitigate them**; open questions are marked explicitly. A validated prototype
of the math core exists (`tagnet.py`, `example.py`); use it as reference for
the algorithms, but restructure into the package layout described here.

---

## 1. Architecture (settled decisions)

1. **Event-sourced source of truth.** The only durable, irreversible data is
   an append-only JSONL log of tagging events: one line per document
   containing the doc id, the raw text (or a path/hash reference to it), the
   LLM's **raw, un-canonicalized** tag output, model name, prompt version,
   and timestamp. Everything else — canonical vocabulary, alias map,
   co-occurrence matrix, tag embeddings, document vectors — is a
   materialized view rebuildable from this log. `rebuild` must reproduce all
   derived state from the log alone.
2. **Three tag channels**: `literal` (concrete topics, ~15–25 tags),
   `abstract` (themes/concepts, ~5–10), `feeling` (emotional tone, ~5–10).
   Each tag has a relevance score in (0, 1].
3. **Canonicalization is a view, not a mutation.** Raw tags map to canonical
   tags per channel via embedding similarity (Ollama embedding model,
   cosine ≥ threshold ⇒ merge into existing canonical tag). Because raw tags
   are preserved in the log, changing the threshold + `rebuild`
   re-canonicalizes the whole corpus. Per-channel thresholds, defaulting to
   one global value (0.85). Exact-string fallback when the embedding
   endpoint is unavailable.
4. **Channel-prefixed shared vocabulary.** Canonical tags are stored as
   `feeling:grief`, `literal:funeral`, etc. Co-occurrence is accumulated
   across channels within a document; document vectors and similarity are
   computed per channel.
5. **Correlation model = co-occurrence → PPMI → truncated factorization.**
   Score-weighted symmetric co-occurrence (increment by `score_i * score_j`
   for every tag pair in a document). PPMI transform. Tag embeddings from
   the top-k eigendecomposition of the symmetric PPMI matrix, `U * sqrt(S)`,
   default dim 64, zero-padded if vocab < dim. No neural network in v1.
6. **Fold-in for unfitted tags.** A tag added since the last refit gets a
   provisional embedding: the co-occurrence-weighted average of the fitted
   tags it co-occurs with. Refit trues everything up.
7. **Refit policy (explicit, configurable).** Refit when unfitted vocabulary
   exceeds 10% of total vocab OR every 25 ingested documents, whichever
   comes first; also exposed as a manual command. Refit invalidates the
   document-vector cache.
8. **Document vectors and similarity.** Per channel: score-weighted average
   of member tag embeddings, L2-normalized. Similarity between two docs =
   channel-weighted mean of per-channel cosines (default weights 1/1/1;
   channels missing from either doc are skipped and the weight mass
   renormalized).
9. **Explainability is a first-class output.** `explain(a, b)` returns the
   top contributing tag pairs (score_a * score_b * cosine of tag
   embeddings). `correlate(channel, tag)` returns the correlation vector of
   one tag against all others.
10. **Score calibration is a Tagger-boundary concern.** Optional (config
    flag, default ON) rank normalization of scores within each channel
    before anything downstream sees them, to counter LLM score compression
    into 0.7–0.95.

## 2. Non-goals for v1

- No learned/neural correlation network (the embedding layer is the seam
  where it would slot in later — keep the tag→vector interface clean).
- No negative correlation (PPMI clips at 0; "opposite feeling" queries are
  v2).
- No temporal decay of co-occurrence.
- No GUI/web UI. CLI only.
- No approximate nearest-neighbor indexing; linear scan is fine.

## 3. Project layout

```
tagnet/
  pyproject.toml            # deps: numpy, requests; dev: pytest
  tagnet/
    __init__.py
    config.py               # dataclass + TOML/env loading, see §6
    log.py                  # append-only JSONL event log (source of truth)
    tagger.py               # Ollama chat call, JSON parsing, rank normalization
    canonicalize.py         # embedding-based merge, alias map, per-channel thresholds
    matrix.py               # vocab, co-occurrence accumulation, PPMI, refit (eigh)
    documents.py            # doc registry, doc vectors, similarity, query, explain
    store.py                # save/load derived state (json + npz), rebuild-from-log
    cli.py                  # argparse or click entry points
  tests/
    test_matrix.py
    test_documents.py
    test_canonicalize.py
    test_log_rebuild.py
    test_tagger_parsing.py
    fixtures/synthetic_docs.py   # the fake tag sets from the prototype, expanded
```

## 4. Data formats

**Event log** (`data/events.jsonl`), one JSON object per line:

```json
{"type": "tagged", "doc_id": "journal_2026_03_04", "ts": "2026-07-03T10:00:00Z",
 "model": "llama3.1", "prompt_version": 1,
 "text_ref": {"kind": "inline", "text": "..."},
 "raw_tags": {"literal": [{"tag": "funeral", "score": 0.9}], "abstract": [], "feeling": []},
 "meta": {}}
```

`text_ref.kind` is `inline` (small notes) or `path` + `sha256` (large files).
Re-tagging a document appends a new event; the latest event per doc_id wins.
A `{"type": "removed", "doc_id": ...}` event tombstones a document.

**Derived state** (`data/state.json` + `data/state.npz`): canonical vocab
(ordered), alias maps per channel, fitted-size marker, co-occurrence (sparse
dict-of-dicts serialized as `{"i": {"j": w}}`), per-doc canonical tag sets,
config snapshot used to build it, and embeddings in the npz. Derived state is
disposable; corruption or version mismatch ⇒ `rebuild`.

## 5. CLI surface

```
tagnet add <file...> [--id ID]        # tag via Ollama, append to log, update state
tagnet add --stdin --id ID
tagnet query <doc_id> [-k 10] [--literal W --abstract W --feeling W]
tagnet sim <doc_a> <doc_b> [channel weights]
tagnet explain <doc_a> <doc_b> [-k 8]
tagnet correlate <channel> <tag> [-k 15]
tagnet refit                          # force refit now
tagnet rebuild                        # derived state from scratch, from the log
tagnet aliases [<channel>]            # print alias map for threshold inspection
tagnet stats                          # docs, vocab size per channel, unfitted count, last refit
```

Output: human-readable tables to stdout; `--json` flag on every read command
for machine consumption.

## 6. Configuration

`tagnet.toml` in the data directory, with env-var overrides
(`TAGNET_OLLAMA_URL` etc.):

```toml
[ollama]
url = "http://localhost:11434"
chat_model = "llama3.1"
embed_model = "nomic-embed-text"

[tagging]
rank_normalize_scores = true
prompt_version = 1

[canonicalize]
default_threshold = 0.85
# optional per-channel overrides:
# feeling = 0.88

[model]
dim = 64
refit_every_docs = 25
refit_unfitted_frac = 0.10

[query]
default_weights = {literal = 1.0, abstract = 1.0, feeling = 1.0}
```

## 7. Implementation phases

Each phase ends green: tests pass, and the phase's acceptance criteria are
demonstrated in a runnable example. Do not start Ollama integration before
the math core is tested — the core must be fully exercisable offline.

### Phase 1 — math core (offline, no Ollama)
`matrix.py`, `documents.py`, synthetic fixtures.
- Vocab indexing, co-occurrence accumulation, PPMI, refit via `numpy.linalg.eigh`,
  fold-in, doc vectors, similarity, query, explain, correlate.
- Tests: PPMI correctness on a tiny hand-computed matrix; symmetry of
  similarity; channel-weight edge cases (missing channel, zero weights);
  fold-in ≈ fitted embedding after refit for a tag with rich co-occurrence;
  the "grief vs mourning bridge" property from the prototype fixtures —
  two docs with disjoint feeling tags but shared context must score
  well above an unrelated doc.
- Acceptance: prototype `example.py` behavior reproduced through the new API.

### Phase 2 — event log and derived-state store
`log.py`, `store.py`.
- Append/iterate JSONL log; latest-event-wins; tombstones.
- Save/load derived state; version stamp; config snapshot.
- `rebuild`: log → canonicalize → accumulate → refit. Property test:
  incremental ingestion and rebuild-from-log produce identical similarity
  scores (within 1e-9).
- Acceptance: delete `state.*`, run `rebuild`, all query results unchanged.

### Phase 3 — Ollama integration
`tagger.py`, `canonicalize.py`.
- Chat call with `format: "json"`, temperature ~0.2, retry-on-parse-failure
  (2 retries), tolerant JSON extraction, tag normalization (lowercase,
  strip punctuation, collapse whitespace), per-channel score clamping and
  optional rank normalization.
- Canonicalizer: embed via `/api/embeddings`, cosine merge with per-channel
  threshold, alias map persisted in derived state, graceful degradation to
  exact-match when embeddings unavailable (log a warning once).
- Tests mock HTTP (no live Ollama in CI): malformed JSON, fenced JSON,
  duplicate tags, out-of-range scores, empty channels, embedding-endpoint
  failure mid-corpus.
- Acceptance: `tagnet add` on 3 real text files against a live local Ollama
  produces a populated log, sensible aliases, and queryable results.

### Phase 4 — CLI
`cli.py` wired to everything above; `--json` everywhere; helpful errors when
Ollama is down (distinguish "chat model missing" from "server unreachable").
Acceptance: the full command list in §5 works end-to-end on a demo corpus.

### Phase 5 — evaluation harness (small but real)
- `tests/fixtures/eval_corpus/`: ~20 short synthetic documents (write them:
  journal-style and paper-note-style, with known clusters).
- Script that ingests the corpus and asserts retrieval sanity: for each doc,
  the top-1 neighbor is in the same intended cluster; feeling-only queries
  reorder results as expected on at least one designed pair.
- Print a small report (precision@1 per cluster) so future changes to
  thresholds/dim are comparable.

## 8. Known pitfalls (handle, don't rediscover)

- **Small-corpus PPMI saturation**: tags co-occurring in only one document
  show correlation ~1.0. Not a bug; `stats` should surface corpus size so
  users interpret early results accordingly.
- **Canonicalizer threshold is the main quality lever**: too low and
  distinct feelings merge ("anxiety" ← "dread"); too high and duplicates
  fragment. `aliases` exists precisely for tuning; keep it readable.
- **eigh on non-PSD input**: clip negative eigenvalues to 0 before sqrt.
- **Dim > vocab**: zero-pad embeddings so vector width is stable.
- **Doc-vector cache invalidation**: any refit or re-tag of a doc must clear
  affected cache entries (refit clears all).
- **LLM repeats tags / cross-channel duplicates**: within a channel take max
  score; across channels the prefix keeps them distinct — that is intended.
- **Never grow numpy arrays incrementally**: accumulate co-occurrence in
  dict-of-dicts, densify only at refit.

## 9. Definition of done

- `pytest` green with no network access.
- `tagnet add → query → explain → correlate → rebuild` demonstrated against
  live Ollama on a real folder of notes.
- `rebuild` after changing `canonicalize.default_threshold` visibly
  re-merges the vocabulary and preserves all query functionality.
- README with: install, Ollama model prerequisites (`ollama pull llama3.1`,
  `ollama pull nomic-embed-text`), quickstart, config reference, and a
  paragraph explaining the event-log/rebuild design so future changes stay
  within it.
