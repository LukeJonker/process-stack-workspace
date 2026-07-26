# Memory & Stream Systems — Next Steps / Handoff

Handoff log for the agentic-stream + developmental-memory work. The six-layer
architecture is **built and syntax-clean** (capture, storage, continuity,
retrieval, reflection, forgetting). Not yet exercised at runtime. This file is
where to pick up.

---

## Runtime prerequisites (before testing)
- **Ollama** running locally on `:11434`, with `ollama pull nomic-embed-text` (embeddings for retrieval).
- **Claude API key** in `<workspace>/claude-config.json` → `{"apiKey":"sk-ant-..."}` (loop + reflection synthesis).
- A workspace with `memory/` (auto-seeded with `people.json` → `person_001 = Jonker`).

## Where things live (code map)
- **`app.js`** — appended modules in order: agentic loop → memory → retrieval → reflection → forgetting.
  - Loop: `runLoop`, `streamOneIteration`, `onRunClick`, `captureNewTurns`, `ensureLinkedConv`, `embedStreamIntoMemory`, `copyStream`, `extractMemoryBlocks`, `extractRecallQueries`.
  - Memory: `loadMemory`, `buildContinuityPreamble`, `renderUnitFirstPerson`, `openAnnotForm`/`saveAnnotForm`, `ingestAnnotations`, `sidecarToUnit`, `openSealPanel`/`saveSeal`, `openThreadsPanel`/`saveThreads`, `renderMemUnits`, `openMemConv`.
  - Retrieval: `buildSurfacing`, `retrieveForFocus`, `embedText`, `ensureEmbeddings`, `runMemSearch`, consts `RECALL_SPEC`, `EMBED_MODEL`, config `memRetrievalCfg` `{focusTurns, topK, serendipityRate, midBandTop}`.
  - Reflection: `runReflection`, `buildReflectionDigest`, consts `REFLECT_SYSTEM`, `REFLECT_MODEL`, `loadSelfPortrait`, `saveNewPortraitVersion`, state `memPortrait`.
  - Forgetting: `effectiveWeight`, `weightFactor`, `buildIncomingMap`, `reinforceUnit`, `reinforceLinkTargets`, `vitalityPct`/`vitalityClass`, config `memForgetCfg` `{halfLifeDays, decayFloor, reinfWeight, connWeight, maxValue, surfaceFloor, surfaceK, preambleTopN}`.
- **`main.js`** — IPC: `claude-loop-iterate` (streaming) + `claude-loop-abort`; `ollama-embed`; `list-dir`, `list-streams`, generic file I/O.
- **Store on disk:** `<workspace>/memory/{people.json, conversations/<id>.json, units/<id>.json, self-portrait.json}`; streams at `<workspace>/<id>.stream.json`.

## Design invariants — DO NOT violate when extending
- **Trustworthy record:** capture is append-only; **never delete** memory; later edits to a stream never rewrite what was already captured.
- **Forgetting gates attention, not access:** decay/weight only affect *automatic foregrounding* (surfacing rank + continuity "what you carry"). `recall` and human search ALWAYS sweep the full store at pure relevance. Foundational pinned, never decays.
- **First-person primacy:** units are self-annotated (`annotated_by: self`); the self-portrait is authored by the agent (Claude), *recognition not description*. A second model must never write identity/texture in first-person pronouns.
- **Reinforcement = deliberate reach only** (recall, human open, new connection). Passive surfacing is silent.
- **Ollama where possible** for supporting model calls (embeddings now; capture-enrichment later). Claude reserved for the loop and reflection synthesis.
- **Continuity preamble is deterministic** (no model in the loop) and first-person.

---

## NEXT STEPS

### A. Highest-leverage automation (user asked about these)
1. **Auto-seal / prompt-to-seal** a capture-linked conversation when its stream finishes (currently sealing is fully manual). Hook: end of `runLoop` when `s.memoryConvId` set.
2. **Reliable `memory` block emission.** Memory only expands with salient units when the agent emits ```memory``` blocks. Strengthen/always-present the annotation instruction (currently `ANNOT_SPEC` is auto-injected only when capture is on). Consider a stronger nudge or periodic reminder.

### B. Deferred by design (await real use before building)
- **Engagement detection** — reinforce a *passively surfaced* unit only when the agent actually builds on it (interpretive; needs a track record of what engagement looks like in the text).
- **Link-walk serendipity** — replace mid-band selection in `retrieveForFocus` with random walks along `connects_to`/`approached_by` once the graph is dense.
- **Ollama enrichment of capture** — fill sparse annotation gaps post-hoc, only once there's real self-annotation to evaluate against (risk: confabulation; never overwrite first-person tags).
- **Reflective-vs-task auto-detection** for capture/continuity toggle defaults.
- **Steerable live reflection** — author the self-portrait in a steerable stream rather than one `runReflection` call.

### C. Rough edges to smooth
- **In-view turn split/merge** in Memory (import currently needs `===` boundaries; a merged turn can't be carved afterward; only speaker reassignment exists).
- **Dedupe** — re-ingesting the same blocks (`ingestAnnotations`) or re-embedding (`embedStreamIntoMemory`) creates duplicate units/conversations. Add anchor/content dedupe + update-in-place.
- **Refresh continuity** — let an already-run stream re-pull memory (preamble is snapshot-stable by design via `s.continuityPreamble`).
- **Always-available System editing** on a running/paused stream (System field hides after first Run).
- **Copy/export a memory conversation** out; **markdown rendering** in the self-portrait body.

### D. Bigger future builds
- **Real tools** — the no-op tool-call seam in `runLoop` → actual actions the agent can call (the original "experimental agentic systems" intent).
- **Side-by-side fork comparison** (open two streams in split panes).
- **In-UI tuning** for `memRetrievalCfg` / `memForgetCfg` (currently code-level); **reflection model selector** (hardcoded `claude-opus-4-8`).
- **SQLite + vector index** migration when the store outgrows brute-force JSON/cosine.

---

## Current automatic vs manual (so expectations are clear)
- **Automatic (only when `Capture to memory` is ON for a stream):** substrate turns appended live; salient units created live *when the agent emits a `memory` block*; embeddings indexed each iteration if `Live retrieval` is on.
- **Manual / deliberate:** enabling capture (default off; no background/ambient capture by design), sealing, reflection (self-portrait), open threads, connections between units. Forgetting weights compute live but reinforce only on deliberate reaches.

_Last updated: 2026-06-20._
