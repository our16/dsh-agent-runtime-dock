# S1 Native History Restore Spike (experiments only)

> RFC baseline: `docs/09-1.2-session-runtime-migration-rfc.md` §4.1, §7, §15 S1, D3, D5, D9.
> OpenSpec: `openspec/changes/spike-s1-native-history-restore/`.
> Experiment code only. No `src/` / `client.js` / package-export / official DSH package changes.

## Reproduce

From `dsh-agent-runtime-dock/`:

```powershell
& 'C:\Program Files\nodejs\node.exe' experiments/1.2/s1-native-history-restore/run-cases.mjs
```

Outputs (gitignored): `experiments/1.2/s1-native-history-restore/logs/s1-summary.json` and `s1-summary.sha256`.
Every scenario creates a fresh isolated temporary `DSH_HOME` under `<os-tmp>/dsh-spike-1.2-*/dsh-home`, removes it in `dispose`/`finally`, uses synthetic fixtures/canaries and no production profile/session DB/persisted Secret. Real provider smoke runs only when an ephemeral `S1_REAL_SMOKE_API_KEY` is explicitly provided (never read from production env/profile/DB); otherwise both real smoke cases are `BLOCKED (credential unavailable)` and the S1 gate is `CONDITIONAL`.

## S1 matrix

| Area | Fixtures / cases | Assertions |
|---|---|---|
| Real host restore | Claude, OpenCode, mixed, 1.1.0 legacy external (no request/header), complex foreign/reasoning/unknown | Official `SessionData.create(seed)+flush+close` JSONL seed → `sessionData.open(write)` → production Native Driver `createFromData(mode:'restore', setup)`; setup/persona/tool before `agent/created`; header `agentPreset` preserved; `deriveMessages()` vs expected; surface seqs; turn/seq/resume markers; no restore surface append; original log prefix identical; new mock turn request contains prior history + new prompt; only one new real user prompt; assistant reply + turn/end; append-only |
| Compatibility adapter | fast path; foreign pairs; normalization/truncation/unknown/reasoning; orphans/consecutive/malformed/empty; determinism/catalog difference/purity | Pure `inspectAndAdapt(messages, targetProfile)` per RFC §7.3: known paired tools fast path deep-equal; foreign tool calls/results → source/status/args/result text blocks; no hidden reasoning; unknown blocks preserve readable text; non-JSON args normalized; deterministic truncation; orphan call/result unknown placeholders; consecutive pairs preserved; malformed/empty messages placeholders; no message drop/reorder/merge; same input+profile deep-equal; frozen input untouched |
| Request-view seam | `S1-SEAM-01-REQUEST-VIEW`, `S1-SEAM-02-FAIL-CLOSED-CONTRACT` | Real host + public `ctx.on('llm/stream')` waterfall short-circuit + public `ctx.llm.stream()` re-dispatch of a new in-memory request; original marked loop request deep-frozen/unchanged; provider receives adapted view; DSH log/`deriveMessages` unchanged; no official package edit/monkey patch. Fail-closed contract simulation: incompatible history + no seam → `HANDOFF_HISTORY_INCOMPATIBLE`; fast path passes without seam |
| Local mock provider | Claude→Native, OpenCode→Native, mixed | Provider receives adapted request structure (no foreign `tool-call`/`tool` roles, historical text blocks/source/result present), no reasoning blocks, new prompt present, assistant reply + normal projection, original log append-only, durable `deriveMessages` still original |
| Real provider smoke | Claude→Native, OpenCode→Native (two separate cases) | Only with explicit ephemeral `S1_REAL_SMOKE_API_KEY`; official DeepSeek Messages adapter; reply must reference restored fixture fact and continue turn; without key → `BLOCKED (credential unavailable)` (never PASS) |
| Safety | isolation/cleanup, canary, append-only, production/official-DSH integrity | Shared `assertNoSecretsOrHistory` (incl. fact/reasoning/unknown/history/secret canaries), `assertLogAppendOnly`, `assertNoProductionTouch`; production src+client digest unchanged (65 files); official DSH read-only seam digest unchanged (8 src files); no experimental src imports/package exports; temp cleanup verified |

## Fixtures & persistence write path

- Fixtures: `cases/fixtures.mjs` loads shared `claudeHistoryFixture`, `openCodeHistoryFixture`, `mixedHistoryFixture`, plus 1.1.0 legacy link/binding records; S1 adds real external tool names (`Read`/`Bash`/`mcp__docs__search`/`shell`/`mcp__dsh__lookup`), reasoning/unknown blocks, paired consecutive calls, and synthetic fact/history markers.
- All persisted fixture logs use the official DSH write path: `ctx.sessionData.create(sessionId, headerMeta, { seed: events })` → `data.flush()` → `data.close()`. No hand-written session files outside official JSONL persistence.
- `s1MixedFixture` strips the shared S3 in-memory `request/header` trailing event so the persisted external log passes real DSH surface replay; S1 external histories omit `request/header`.
- Complex fixture leaves all tool calls paired so DSH log validation passes (`step/end` rejects unresolved calls); orphan call/result/malformed projection behavior is covered by the pure adapter cases (and can also arise from older/partial logs).
- Host: real `Context`, `PersistedSessionDataService`, `SessionStore`, `AgentRegistry`, `AgentLoop` (captured via production `src/capture.mjs`), `LlmRuntime`, JSONL persistence, `SystemPrompt`, `ToolsService`, `ApprovalService`, `tool-registry-native`, wrapped by production Native Driver `createNativeDriver`. Only the LLM provider route is replaced by a deterministic local mock (unless real smoke runs with explicit ephemeral key).
- Restore: `sessionData.open(id, { mode:'write' })` → `nativeDriver.createFromData(ctx, data, { mode:'restore', setup, agentOptions })`; setup registers a persona prompt section and scoped `s1_marker_tool`; timeline asserts `session:created → setup:start/end → agent:created`, and the request contains persona marker + tool.
- Finding: external logs have no `request/header`; after restore, the first Native turn logs a new `request/header` with `reason:'initial'` (no baseline header), while `session/end-seed` (non-inherited) and `agent/created source:'resume'` are the resume markers. `deriveMessages()` remains the original durable view; new turn adds normal system/runtime-context/new-prompt messages and assistant reply.

## Request-view seam finding

DSH 0.3.0-rc.5 source evidence (read-only inspection; exact lines in report):

- `dsh-agent-loop/src/agent.ts` builds a deep-frozen request from `session.deriveMessages()` and marks it with `markAgentLoopRequest()` before `preparedCall.stream(request) ?? ctx.llm.stream(request)`. `agent/pre-step` only replaces newly admitted user messages that will be appended to the log; `agent/request` only changes call config (and is documented not to mutate messages); `SessionMessageProjection` is for plugin-owned event types, not rewriting arbitrary historical messages.
- `dsh-llm/src/index.ts` exposes the public `llm/stream` waterfall around every model call; listeners may short-circuit/yield their own chunks, and receive the deep-frozen loop request (docs say read, never rewrite).
- Prototype seam: a plugin registers `ctx.on('llm/stream', ...)`, filters `isAgentLoopRequest(options)` + `options.sessionId`, calls pure `inspectAndAdapt`, creates a **new unmarked in-memory request copy** with adapted messages, and dispatches it through public `ctx.llm.stream(adaptedRequest)`. The inner request re-enters the waterfall unmarked and reaches the adapter. No official package is modified or monkey-patched.
- Caveat/trade-off: this re-dispatches a hand-built request, so adapter exact-model/config preparation runs again and the outer prepared-call generation is not reused. Call configuration must stay identical; the seam is not an in-place rewrite. For Phase 2–4 production hardening, an official DSH request-view hook is preferable; until then this public seam must be used with the stated guards, and fail-closed `HANDOFF_HISTORY_INCOMPATIBLE` remains the fallback if the seam is unavailable.

## Files

- `restore-host.mjs`: isolated real-DSH host + official persistence seeding + Native Driver restore/continuation + preset setup.
- `compat-adapter-spike.mjs`: pure `inspectAndAdapt` + safe stats summary.
- `request-seam-spike.mjs`: public `llm/stream` re-dispatch seam + fail-closed preparation decision helper + seam finding.
- `production-guard.mjs`: read-only production/official-DSH digest and experiment-reference scan.
- `cases/*.mjs`: fixtures, restore, compatibility, seam, provider mock, real smoke, safety; `run-cases.mjs`: single-command runner and gates.
