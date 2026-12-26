## Why

S1 Native History Restore was accepted as CONDITIONAL (19/21 PASS, 2 real-provider smoke cases
BLOCKED on credential unavailable). S1 exposed an architecture boundary that must be locked
before S3 Request Lifecycle and S4 Native Integration: **Native Session History vs Provider
Request View**.

Without a fixed contract, S4 integration risks rework: adapted content could leak into durable
history, an adapter failure could fall through to raw history, re-dispatch could lose session
isolation or call-config parity, and the RFC §7.3 "roles preserved" wording is inaccurate because
historical tool results are downgraded to provider-compatible `user`-role text.

This change revises the RFC/OpenSpec contracts first (no production code) and authorizes only the
S2 Provider Compatibility experiment under
`dsh-agent-runtime-dock/experiments/1.2/s2-provider-compatibility/`, plus its report
`docs/1.2/spikes/s2-provider-compatibility-report.md`.

## What Changes

- **Contract revision (RFC §7.3, §15; execution plan; this OpenSpec)**:
  1. Provider Request View is separate from Native Session History: each request derives a fresh
     in-memory view; never mutate history/surface, never mutate the frozen loop request, never
     persist adapted text into the DSH log.
  2. Provider Request Seam is fail-closed: PASS → Provider; FAIL → `HANDOFF_HISTORY_INCOMPATIBLE`.
     No bypass after adapter initialization failure, no raw-history fallback, no lost session
     isolation on re-dispatch, no outer/inner model/config mismatch.
  3. Clarify RFC §7.3 wording: historical semantic content, ordering, and turn boundaries are
     preserved; historical tool results may be represented as provider-compatible user-role text.
  4. Record Native Restore behaviors: missing `request/header` → first Native header
     `reason:'initial'`; restore appends non-surface `session/end-seed` (not a user message).
  5. Re-sequence gates: S2 Provider Compatibility → S3 Request Lifecycle → S4 Native Integration;
     original S2-H Handoff Injection / S3-MB Model Binding / S4-T Transaction kept as legacy gates.
- **S2 experiment** validates, with reproducible cases:
  - provider legality through the official `@deepseek-ai/dsh-llm-deepseek` `DeepSeekAdapter`
    (real serialization + SSE translation) against an isolated local Messages endpoint;
  - paired tool downgrade, native tool-pair preservation, reasoning exclusion, unknown blocks,
    malformed/empty messages, orphan calls/results, consecutive calls, non-JSON arguments;
  - message order, semantics, and turn-boundary preservation;
  - Request View isolation (DSH log append-only, original prefix unchanged, `deriveMessages()`
    unchanged, adapted text never persisted);
  - per-session request isolation, single re-dispatch (no recursion), call-config consistency;
  - fail-closed on missing seam, adapter initialization failure, adapter throw/invalid output;
  - real provider smoke (Claude→Native, OpenCode→Native) only with explicit ephemeral
    `S2_REAL_SMOKE_API_KEY`; otherwise honestly `BLOCKED (credential unavailable)`.
- **No production code changes**, no official DSH package changes, no monkey patch, no new
  dependencies, no commit/push/publish.
- **S2 report** `docs/1.2/spikes/s2-provider-compatibility-report.md` with case matrix,
  PASS/FAIL/BLOCKED results, real smoke outcome, isolation/security evidence, RFC/OpenSpec revision
  list, S3/S4 risks/dependencies, and explicit next-stage conclusion.

## Capabilities

### New Capabilities

- `runtime-migration-s2-provider-compatibility`: evidence that the Native history → provider
  request view adapter boundary is isolated, provider-valid, deterministic, fail-closed, and safe.

### Modified Capabilities

- None (documentation contract clarification only; no production capability is implemented).

## Impact

- Docs: `docs/09-1.2-session-runtime-migration-rfc.md` (§7.3, §7.4, §15, §17 D7 note, footer),
  `docs/1.2/execution-plan.md`, `docs/1.2/spikes/README.md`.
- New experiment files only: `dsh-agent-runtime-dock/experiments/1.2/s2-provider-compatibility/**`.
- Report: `docs/1.2/spikes/s2-provider-compatibility-report.md`.
- Read-only reuse: S1 `compat-adapter-spike.mjs` rules, S1 restore host/fixtures, DSH 0.3.0-rc.5
  packages, shared harness/contracts.
- Untouched: production `dsh-agent-runtime-dock/src/**`, `client.js`, `package.json`, S1 report and
  S1 experiment files, official DSH packages, pre-existing S3-MB artifacts.
- No production sessions/credentials/DB; no installation; no git operations.
