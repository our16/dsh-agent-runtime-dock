## Context

RFC `docs/09-1.2-session-runtime-migration-rfc.md` is Approved (2026-12-26). Relevant sections:

- §7 Historical Message Compatibility Adapter (request-view only; never mutate DSH log; pair tool calls/results; unknown names/blocks; continuous-switch turn boundaries).
- §15 S1 acceptance cases 1–5.
- D3 (complete transcript excluding reasoning, deterministic compaction), D5 (Native binding optional), D9 (fail-closed downgrade window).
- §2.1 facts: external adapters write `surfaceOp:'append'` surface events and no `request/header`; Native restore via `createFromData(data, { mode:'restore', setup })`; messages come from `deriveMessages()`.

Existing helpers:

- `dsh-agent-runtime-dock/test-support/dsh.mjs` loads official DSH 0.3.0-rc.5 packages from the unpacked asar via resolver hook.
- `dsh-agent-runtime-dock/test-support/l1-host.mjs` builds a real DSH Context with `PersistedSessionDataService`, `SessionStore`, `AgentRegistry`, JSONL persistence, `LlmRuntime`, `ToolsService`, etc. It is the model for the S1 host harness.
- `src/capture.mjs`, `src/link.mjs`, `src/drivers/*/event-adapter.mjs` describe the exact event shapes produced by external drivers.

## Goals / Non-Goals

**Goals:**

- Prove Native `createFromData(mode:'restore', setup)` works on Claude/OpenCode/mixed DSH logs, mounts the preset/setup, continues to a next turn with a deterministic local LLM mock, and leaves prior surface events unchanged.
- Prove the pure compatibility adapter converts incompatible-history views deterministically and completely (no turn dropped).
- Answer the seam question with evidence: either a working in-memory request-view seam for the real native loop, or a documented fail-closed path (`HANDOFF_HISTORY_INCOMPATIBLE`) if no seam is available without modifying official packages.
- Run real provider smoke when an ephemeral test credential is available; never fake or skip silently.

**Non-Goals:**

- No production `HistoricalMessageCompatibilityAdapter` or `src/migration/` code.
- No DSH package modifications, no monkey-patching of installed DSH code in production.
- No production sessions, no persisted Secrets, no real user profiles.
- No external handoff injection (S2), no transaction/recovery state machine (S4).
- No model-binding commit logic (S3); D5 only checked at contract level here.

## Decisions

### D-1: Real DSH host, isolated home, deterministic LLM mock

- Experiment host mirrors `test-support/l1-host.mjs`: real `Context`, `PersistedSessionDataService`, `SessionStore`, `AgentRegistry`, `AgentFactory`/`createFromData`, JSONL persistence and `ToolsService`, with `DSH_HOME` pointing to a fresh shared-harness temp root.
- LLM provider is replaced by a deterministic mock adapter that captures every outgoing request and returns scripted text. This proves the request structure and loop continuation without network.
- Fixture logs are written by the shared fixtures into the real session persistence format (or seeded through the official session write APIs); no hand-written database files outside official persistence.

### D-2: Baseline restore assertion

- For each fixture:
  - record the log before restore;
  - call `createFromData(data, { mode:'restore', setup, agentOptions })` with a setup that mounts a preset (persona + tool + marker) and `meta`;
  - assert the agent is created, preset setup ran before announcement, `deriveMessages()` result matches the fixture's expected message projection, turn numbering/seq/resume markers are monotonic and consistent;
  - send one user turn; assert the mock provider received the prior history plus the new user message and the loop produced a normal projected turn;
  - assert original surface events are structurally identical and in the same order (shared `assertLogAppendOnly`).

### D-3: Compatibility adapter prototype contract

Pure experiment module `compat-adapter-spike.mjs` implementing RFC §7.3:

```js
inspectAndAdapt(messages, targetProfile) -> { messages, stats }
// targetProfile: { providerKind, targetToolCatalog:Set<string>, maxSchemaVersion?, sourceDriverByToolCall? }
```

Rules:

- fast path: all tool calls known in `targetToolCatalog`, paired, supported block types, valid args → unchanged messages (deep-equal), stats indicate `adapted:false`;
- tool call + result pair → a text block `[历史工具调用（由 <sourceDriver> 执行）] ... [历史结果; status=...] ...`; never drop the pair; never reorder roles or merge turns;
- unknown tool names: look up the originating driver (from event/tool-call metadata or fixture profile); if unknown, use `unknown`;
- arg normalization: non-JSON args become JSON string; very long args/results truncated per deterministic rule (same as snapshot compaction policy where applicable) with explicit marker;
- unknown content blocks: convert to text placeholder preserving any readable text; reasoning/thinking blocks are rejected/stripped (never forwarded);
- orphan tool_use/tool_result: text placeholder marked `unknown`; stats count them;
- hidden reasoning never appears in output.

### D-4: Request-view seam experiment

- Inspect DSH 0.3.0-rc.5 `dsh-agent-loop` / `dsh-llm` source for the narrowest per-session/per-request seam where request messages can be transformed in memory before the provider call (e.g., model adapter request hook, loop `messages` preparation event, per-session middleware).
- Prototype the seam in the S1 host with the mock provider and assert:
  1. the provider receives the adapted message list (foreign tool names converted to historical text blocks);
  2. the DSH Session Log and `deriveMessages()` outputs remain untouched (only normal appended turn events);
  3. no official package files are modified; if the experiment needs a host-side configuration hook it must be expressible through the public plugin/service API available to a future `RuntimeMigrationAdapter`.
- If no such seam exists without changing official packages, record the exact code evidence and mark the seam result `UNAVAILABLE-seam`; the RFC fallback is fail-closed `HANDOFF_HISTORY_INCOMPATIBLE` when incompatible foreign tools are present. This must be an explicit go/no-go report item, not silently ignored.

### D-5: Provider acceptance tests

- Local mock: always run; assert request messages contain adapted blocks and that the loop continues a new turn for Claude, OpenCode and mixed fixtures.
- Real provider smoke: run only when an ephemeral credential is provided explicitly for the spike via environment (never read from production profile/session DB, never print or persist the value). Two cases: Claude→Native, OpenCode→Native. If no credential is provided, report `BLOCKED (credential unavailable)` and mark the S1 gate as `CONDITIONAL` — not PASS.

### D-6: Evidence and safety

- Use shared harness `assertLogAppendOnly`, `assertNoSecretsOrHistory`, `assertNoProductionTouch` in every case.
- Report `docs/1.2/spikes/s1-native-history-restore-report.md` with per-case IDs (S1-01..S1-NN), environment versions, evidence paths/digests, seam finding, blocked items, go/no-go.

## Risks / Trade-offs

- **No seam**: the most important possible negative result; report must say so clearly and Phase 3 will be planned only for the fail-closed bounded scope or a follow-up DSH extension request.
- **Fixture drift from real adapters**: build fixtures from the real event-adapter outputs / shapes and note exact source files; if an adapter changes, regenerate.
- **DSH package availability**: test-support requires unpacked DSH 0.3.0-rc.5 packages at the default temp path; if missing, the experiment must report `BLOCKED (DSH packages unavailable)` rather than switching to fake-only results. `hasDshPackages()` already detects this.
- **Real provider variability**: mock covers structure; real smoke is evidence for provider acceptance, not a deterministic unit test. Record model id and outcome only.
- **Setup closure semantics**: restore setup in the experiment uses a fresh closure; production session-creation setup reuse is Phase 1 scope.

## Acceptance

See `specs/runtime-migration-s1-native-restore/spec.md` and `tasks.md`.
