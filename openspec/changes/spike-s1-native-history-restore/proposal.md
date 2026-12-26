## Why

RFC §15 S1 is one of the two go/no-go spikes for the whole 1.2 architecture (together with S4). Native takeover of histories projected by external drivers (Claude, OpenCode) is the basis for `Claude→DSH` and `OpenCode→DSH` switching, but it is unproven:

- External adapters write `turn/start`, `user/message`, `assistant/message`, `tool/call`, `tool/result`, `step/*`, `turn/end` surface events, and never write `request/header`; Claude may write `model/selection`.
- Native restore goes through the DSH factory `createFromData(data, { mode:'restore', setup })`, whose messages come from `session.deriveMessages()` over surface events.
- It is unknown whether the DSH 0.3.0-rc.5 native Agent Loop / LLM request path has a seam to present an in-memory **Historical Message Compatibility View** for foreign tool names, unknown content blocks, or mismatched params, without mutating the DSH Session Log.
- If such a seam does not exist, RFC §7 requires a fail-closed `HANDOFF_HISTORY_INCOMPATIBLE` for histories with incompatible tools rather than silently dropping turns.

S1 must produce reproducible evidence before Phase 3 (and before Phase 2 relies on Native restore) can proceed. This change authorizes only experiment code under `experiments/1.2/s1-native-history-restore/`, fixtures, tests and a report.

## What Changes

- Add experiment cases under `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/` that:
  1. load shared fixtures (Claude, OpenCode, mixed/continuous-switch histories, 1.1.0 external session without `request/header`);
  2. restore them through the real DSH host (`test-support/l1-host.mjs` / real `SessionData` + `AgentRegistry` under an isolated temp `DSH_HOME`) with `createFromData(data, { mode:'restore', setup })`;
  3. verify `deriveMessages()`/surface consistency, turn numbering, seq, resume markers, preset/setup mounting, and that original surface events are unchanged (append-only);
  4. prototype the `HistoricalMessageCompatibilityAdapter` (pure function) for tool call/result pairing, unknown tool names, arg normalization, unknown content blocks, continuous-switch turn boundaries;
  5. investigate and prototype the narrowest viable request-view seam in the DSH native loop / LLM adapter (evidence: source reference + experiment), or record a concrete fail-closed conclusion if no seam can be used without modifying official loop packages;
  6. run provider acceptance tests: deterministic local mock for request structure, and — only if an ephemeral test credential is explicitly provided via environment variable — real provider smoke for Claude→Native and OpenCode→Native.
- Publish `docs/1.2/spikes/s1-native-history-restore-report.md` with case IDs, evidence, seam finding and a GO/NO-GO decision.

## Capabilities

### New Capabilities

- `runtime-migration-s1-native-restore`: evidence that external-project history can be restored on Native with preset/setup and compatible request views, without mutating the DSH log.

### Modified Capabilities

- None.

## Impact

- Future experiment files only:
  - `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/run-cases.mjs`
  - `.../restore-host.mjs` (real DSH restore harness on isolated temp home)
  - `.../compat-adapter-spike.mjs` (pure compatibility adapter prototype)
  - `.../request-seam-spike.mjs` (DSH native loop / LLM adapter seam experiment)
  - `.../cases/*.mjs`
  - `.../README.md`
- Report: `docs/1.2/spikes/s1-native-history-restore-report.md`.
- Consumes shared harness from `spike-common-contracts-and-harness` (`experiments/1.2/shared/`).
- No production `src/` changes, no dependency installation, no official DSH package modification, no production session data or Secret, no commit/push.
