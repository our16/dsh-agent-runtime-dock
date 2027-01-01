# dsh-agent-runtime-dock

[中文](./README.zh-CN.md) | English

[GitHub repository](https://github.com/our16/dsh-agent-runtime-dock) · [npm package](https://www.npmjs.com/package/dsh-agent-runtime-dock) · [MIT License](./LICENSE)

> External Agent Driver infrastructure for **DeepSeek Harness (DSH) 0.4.x**: the standard `StandardAgentDriver` base interface, the generic `ExternalAgentFacade`, the OpenCode Driver (official embedded `@opencode/sdk` 2.6.7), and the Claude Driver (official Claude Agent SDK). Both external drivers are now **L2** (`tools.hostBridge: 'full'`, `tools.parallelCalls: false`); see the [2.0.2 acceptance report](./docs/2.0.2/acceptance-report.md) for current capabilities, limitations and verification.

## Introduction

DSH 0.4 has a **single `ctx.agents.setFactory()` slot** and an official `AgentLoop` that registers itself automatically. This project takes ownership of that slot through **Factory Capture** and routes each Session to exactly one Driver, so that:

- **Native Driver** keeps the official DSH loop behavior by proxying the captured factory (default, unchanged).
- **External Drivers** let an external Runtime own its **native Agent Loop**, native session, tools and model requests: OpenCode 2.6.7 runs its own loop inside the official embedded `@opencode/sdk` host; Claude Code 2.1.358 runs through the official Claude Agent SDK (`query()` per DSH turn). `ClaudeDriver` and `OpenCodeDriver` both inherit the shared `StandardAgentDriver` base interface. DSH retains outer Session identity, durable event log and UI projections.
- **One Loop per Session**: the official DSH AgentLoop is never invoked for external sessions, so no second model request can occur.
- **DSH model source for OpenCode**: model/provider/endpoint are resolved from DSH config (`Model Resolver` → `Session Model Binding` → version-gated `Model Adapter`) and passed to the embedded OpenCode SDK host through in-memory transient config content; credentials never reach argv, temp config files, logs or links. Claude Driver model binding is covered by M4-L2.2 (accepted 2026-12-26): credentials are resolved on demand through DSH `resolveSecret` and injected into the per-turn SDK child environment only.
- **One private Runtime per DSH Session**: each OpenCode Session runs one private embedded `@opencode/sdk` host with isolated temp config/data/DB directories and an SDK event subscription — no child process, local port, password or HTTP/SSE socket; Claude Driver keeps one Claude runtime context per DSH Session and starts one SDK `query()` per DSH turn.

## Architecture

![Architecture](./docs/architecture.svg)

**One turn (OpenCode external session):** `agent.followup()` → `DriverSessionRuntime.send()` → embedded SDK `sessions.prompt()` → OpenCode runs its native loop → SDK `events.subscribe()` (`session.text.delta`, `session.tool.*`, `session.execution.succeeded`) → `OpenCodeEventAdapter` (Native → Canonical → DSH Projection) → `turn/start`, `user/message`, `step/start`, `assistant/message` (with `surfaceOp` + stream), `step/end`, `turn/end` + ignorable `plugin:agent-driver/opencode-*` records → `agent/status` returns to `idle`.

**One turn (Claude external session):** `agent.followup()` → `ClaudeSessionRuntime.send()` → per-turn `ClaudeHostToolTurn` immutable snapshot of `ctx.tools.getAll(facade)` → official SDK `query({ prompt, options: { mcpServers, allowedTools, canUseTool } })` (streaming input) → Claude Code native loop / stream / assistant / tool / result messages → `ClaudeEventAdapter` (SDK message → Canonical → DSH Projection) → `turn/start`, `user/message`, `step/start`, `assistant/message`, tool activity records, `step/end`, `turn/end`. M4-L2.1 Host Tool Bridge exposes DSH tools through the SDK in-process MCP server (`mcp__dsh__<raw>`); every `tools/call` executes only through `ctx.tools.execute({ calls, signal, agent: facade, maxParallelToolCalls: 1 })` with DSH `ApprovalService` as sole approval authority (the `canUseTool` guard allows only exact current-snapshot host wire names at transport level, avoiding double approval); results are mapped text-only v1; turn end/cancel/timeout/dispose abort and drain the bridge before `turn/end`. Capabilities at M4-L2.1: `tools.hostBridge: 'full'`, `tools.parallelCalls: false`, `tools.additionalContexts: false`, historical `compatLevel: 'L1'` (current Claude manifest is L2).

1.2 architecture RFC (Session Runtime Migration): [`docs/09-1.2-session-runtime-migration-rfc.md`](./docs/09-1.2-session-runtime-migration-rfc.md).

Full design: [`docs/01-agent-driver-contract.md`](./docs/01-agent-driver-contract.md), [`docs/m2/architecture.md`](./docs/m2/architecture.md), the M3 acceptance report [`docs/m3/m3-acceptance-report.md`](./docs/m3/m3-acceptance-report.md), M4 L1 report [`docs/m4/m4-claude-driver-l1-report.md`](./docs/m4/m4-claude-driver-l1-report.md), M4-L2.1 design [`docs/m4/m4-l2-host-tool-bridge-design.md`](./docs/m4/m4-l2-host-tool-bridge-design.md), real smoke report [`docs/m4/m4-l2-host-tool-smoke-report.md`](./docs/m4/m4-l2-host-tool-smoke-report.md), and final L2.1 acceptance report [`docs/m4/m4-l2-host-tool-acceptance-report.md`](./docs/m4/m4-l2-host-tool-acceptance-report.md).

## Repository layout

| Path | Description |
|---|---|
| [`dsh-agent-runtime-dock/`](./dsh-agent-runtime-dock/README.en.md) | Cordis plugin package (`src/`, `test/`, `test-support/`, `ui/`, `experiments/`) |
| [`docs/`](./docs/01-agent-driver-contract.md) | Agent Driver Contract, architecture, and M1/M2/M3/M4 verification reports |
| [`docs/m3/README.md`](./docs/m3/README.md) | M3 progress index (M3-A → M3-B2.3.4 → minimal reliable acceptance → M4 handoff) |
| [`docs/m4/README.md`](./docs/m4/README.md) | M4 Claude Driver L1/L2.1 reports, smoke/acceptance evidence, capabilities and M4-L2 next steps |
| [`docs/architecture.svg`](./docs/architecture.svg) | Compact architecture diagram (vector) |
| [`LICENSE`](./LICENSE) | MIT License |

## Reference projects

This project was designed and audited against two existing plugins (kept untouched as reference sources). Both are the **two reference projects** for this repository:

| Reference project | Version | Role |
|---|---|---|
| [`dsh-loop-dock`](https://github.com/our16/dsh-loop-dock) | 0.1.0 | Original multi-loop / driver Dock representing the single `ctx.agents.setFactory()` architecture. Reference for module migration, Factory Capture, Session Link, and the single-factory routing model; its DSH 0.1-era vendored loop is **not** reused. |
| [`relay-dsh-plugin-claude`](https://github.com/our16/relay-dsh-plugin-claude) | 0.2.5-rc.1 | Mature Claude Code integration for DSH (L0 `LlmAdapter` + official loop). Reference for native session lifecycle, event normalization, approval/question bridging, and the Claude Driver (M4) design; its double-loop `llm/stream` interception is deliberately **not** carried over. |

See [`docs/00-joint-audit-report.md`](./docs/00-joint-audit-report.md) (joint audit of these two projects) and [`docs/02-migration-and-roadmap.md`](./docs/02-migration-and-roadmap.md) (module migration table).

## Status

- **2.1.0 — subagent core-loop selection (2027-01-01)**: parent sessions (Native / Claude / OpenCode) can delegate subtasks to other registered Agent Cores (Claude Code / OpenCode) via the `subagent_core` selector tool; the official `ctx.subagents` runtime owns activation lifecycle, capacity and completion notices, while the plugin only adapts `CoreSubagentProvider`s and scenario guidance. Parent-core allowlists, a runtime "allow as subagent" switch and a startup boot-factory race fix ship with this version. ACP Core adapter code is experimental (draft design, enabled only with explicit `acp.cores` config) and outside this release's support scope. See the [2.1 validation report](./docs/2.1/subagent-core-selection-validation.md).
- **2.0.5 — plugin icon release (2026-12-29)**: adds the 256×256 SVG plugin icon (`dsh-agent-runtime-dock/icon.svg`) — DSH blue whale leader in the center with a swirling school of Claude/OpenCode/Pi/future-core whales, each with a compact brand badge; exposes `icon` / `./icon` in package metadata and includes `icon.svg` in the published package. Update rules are recorded in [the icon update guide](./docs/icon-update-guide.md).
- **2.0.2 — runtime version relaxation + driver install dots (2026-12-29)**: Claude Code and OpenCode runtime versions are no longer hard-gated (DSH host range stays enforced); OpenCode accepts any callable SDK/CLI version; settings driver cards show green/gray install dots based on CLI discovery. Verification: [2.0.2 acceptance report](./docs/2.0.2/acceptance-report.md).
- **2.0.1 — lifecycle, security, lazy OpenCode and Claude baseURL fixes (2026-12-28)**: releases published/detached handles and SessionData on failure; moves blank-session rebind into the Dock with rollback; hardens console/UI API auth; lazy-starts the OpenCode embedded host on the first message and refreshes the Link; Claude accepts any valid http(s) base URL, normalizes trailing `/v1`/`/v1/messages` and requests `<base>/v1/messages`; OpenCode falls back to bundled `@opencode/sdk` 2.6.7 when no external CLI is installed. Verification: [2.0.1 acceptance report](./docs/2.0.1/acceptance-report.md).
- **2.0.0 — DSH 0.4.0-rc.1 adaptation (2026-12-27)**: host support is now `>=0.4.0-rc.1 <0.5.0-0` and DSH 0.3 is no longer supported (breaking host-range change). Factory Capture / `Dock.start` / Native `factory.start` follow 0.4's `AgentFactory.start` and `ctx.agents.resume`; `ExternalAgentFacade` implements `Agent.wake()`; AskUserQuestion resolves via `ctx.get('userQuestions')` and keys the 0.4 Client card with `wait.callId`; consecutive priority-now steers no longer misreport the intermediate `error_during_execution` as `CLAUDE_EXECUTION_FAILED`; queued/steer input is recorded as `user/message` after the facade's next-step claim so it appears in the transcript. Verification: [2.0.0 acceptance report](./docs/2.0.0/acceptance-report.md), [0.4 adaptation report](./docs/0.4/adaptation-report.md).
- **1.5.2 — Claude queue/streaming fixes + OpenCode switch speed-ups (2026-12-27)**: Claude resume no longer drops queued prompts when background tasks drain via a `task-notification` result, and steered prompts survive the intermediate queued-turn result; per-block streaming `assistant` events of one API response merge into a single DSH step / assistant message with all tool calls advertised together (no false tool failures). OpenCode reuses recent runtime detections for 5 minutes (config/executable changes invalidate), blank-session rebind defers the Host Tool MCP handshake to the first `send()`, the first client `/state` poll warms runtime detection in the background, and startup GC only scans `dsh-runtime-launch-*` entries. Verification: [1.5.2 acceptance report](./docs/1.5.2/acceptance-report.md).
- **1.5.1 — no-reload driver switch + OpenCode prewarm (2026-12-26)**: replaced the 1.5.0 full-page reload workaround with a feature-detected DSH client workaround that preserves the per-session projection store across our blank-session rebind (existing model-picker faces update in place, so switching no longer shows the “Loading plugins…” screen; the guarded reload remains only as a fallback when the client internals differ); background-prewarms the embedded `@opencode/sdk` import ~800 ms after plugin start (first `native → opencode` measured ~2885 ms → ~602 ms; warm 246–290 ms in an isolated host); `loadOpenCodeSdk()` failures can be retried. Full test totals and release status: [1.5.1 acceptance report](./docs/1.5.1/acceptance-report.md).
- **1.5.0 — driver selection fixes (2026-12-26)**: Claude Code now works with `opencode-go/*` models by routing through OpenCode Go's documented Anthropic Messages gateway (same DSH provider/model/credential/binding; only Claude's launch view uses the gateway; custom non-Go endpoints stay fail-closed); after a blank-session driver switch (or a failed switch that rolled back and recreated the session) the client reloads once so DSH rebuilds its projection store and the model picker no longer stays stuck on the old model (failure tips survive the reload); the driver/core selector now shows inline brand icons — DeepSeek blue whale for `dsh`, Claude starburst, OpenCode mark — in the chip, menus and settings. Full test totals and release status: [1.5.0 acceptance report](./docs/1.5/acceptance-report.md).
- **1.4.0 — hardening release (2026-12-26)**: restore semantics narrowed to the latest successfully committed Model Binding (uncommitted/failed historical selections are no longer replayed; in-process retries are kept); Binding-first resume survives unavailable/changed DSH defaults and refreshes only a rotated `secretRef`; shared model switch transaction (`model-switch.mjs`); complete official `Agent` surface (durable inbox, `runMaintenance`, `cancel({keepInbox})`, live read-only `options`, `lifecycle.maintenance: true`); OpenCode multi-model host reuse (O5), `reasoningEffort` → variant `low/high/max` (O6), native `callIdCorrelation` → **L2** with MCP Host Tool `ocCallId` still unavailable (O9); explicit Binding refresh API (O7); startup ownership-marker GC (O8); new-session driver selection fixes for pi-ai per-model endpoints plus visible actionable error hints (O11). Test totals and release status: [1.4.0 acceptance report](./docs/1.4/acceptance-report.md).
- **M1**: Factory Capture + Native Driver + single AgentFactory routing (140/140 profile assertions).
- **M2**: Runtime Management API, CLI Discovery, DSH Model Resolver / Adapters / Binding, Runtime Launcher, standalone console (73+ automated tests).
- **M3-A**: OpenCode CLI v2.6.7 real-machine verification (59/59; real DeepSeek + local mock + cleanup).
- **M3-B0**: OpenCode Runtime API selection spike (38/38; `opencode serve` v2 API + SSE chosen, ACP fallback, embedded SDK deferred).
- **M3-B1**: `ExternalAgentFacade` + `OpenCode Driver` (L1; one private `opencode serve` per DSH Session) — 79/79 automated tests, 12/12 real DSH CLI Profile end-to-end.
- **M3-B1.1**: Stability verification **COMPLETE** — 20 real DeepSeek turns, concurrency/isolation, F01–F10 fault injection, resource/security checks, full regression; 3 real bugs fixed.
- **M3-B2.0 / M3-B2.1**: Control/Input Bridge contract review + `send` / `steer` / `inject` / `interrupt` / `cancel` / state reconciliation — 86/86 automated tests, 10/10 real DSH CLI Profile integration.
- **M3-B2.2**: Approval Bridge contract review + implementation (DSH `ApprovalService` as sole authority, OpenCode `permission.asked`/`replied`, timeout/cancel/dispose lifecycle) — 97/97 automated tests, 11 approval tests, 12/12 real DSH CLI Profile integration; `compatLevel` remains L1.
- **M3-B2.3.1–B2.3.4**: Host Tool Bridge protocol spike → contract revision → Discovery → Execution/Result → Lifecycle; per-runtime loopback MCP with bearer token, facade snapshots, automatic `dsh_` prefix, safe-boundary reconnect, `ctx.tools.execute` pipeline, single DSH approval, text-only error boundary, safe/unsafe scheduling, dual-channel cancel/timeout/quiescence and dispose.
- **M3 minimal reliable acceptance — PASS (2026-12-25)**: **149/149** automated tests, **19/19** real DSH CLI Profile checks, P0/P1 unresolved **0**; `compatLevel` L1. Acceptance: [`docs/m3/m3-acceptance-report.md`](./docs/m3/m3-acceptance-report.md); deferred full capabilities: [`docs/m3/m3-technical-debt.md`](./docs/m3/m3-technical-debt.md).
- **M4 Claude Driver L1 — PASS (2026-12-25)**: official `@anthropic-ai/claude-agent-sdk@0.3.358` locked (`runtimeMode: 'sdk'`, embedded Claude Code 2.1.358); driver registration/routing, create/dispose + same-process reattach, single-turn streamed text with Canonical/DSH projection, errors, interrupt/cancel/timeout, DSH `ApprovalService` as sole authority via `canUseTool`, multi-session isolation, and a **real official SDK smoke PASS** (no fake SDK). Claude tests 24/24; full suite **173/173** at L1. Deferred with honest capabilities: C08 Host Tool Bridge (`tools.hostBridge: 'none'`), C09 manager model binding, C10 cross-process restore, `steer`/`inject`, Question/Image/File. Report: [`docs/m4/m4-claude-driver-l1-report.md`](./docs/m4/m4-claude-driver-l1-report.md).
- **M4-L2.1 Host Tool Bridge — PASS (2026-12-25)**: per-turn immutable DSH tool snapshot → official `createSdkMcpServer` in-process MCP → snapshot-bound handler/scheduler → `ctx.tools.execute` (no log/toolStep, default `maxParallelToolCalls: 1`) → text-only result projection; host wire name guard avoids double approval while DSH `ApprovalService` stays sole approval authority; cancellation/timeout/dispose drain quiescence and close MCP server before `turn/end`. H01–H21 all pass; L2.1专项测试 **61/61**; full suite **234/234**. P4 real official SDK `host_ping` smoke (single paid call, real model `deepseek-v4-flash`, Claude Code 2.1.358): host tool called/executed once, result `HOST_PING_OK:M4-L2.1-SMOKE`, 0 approval events, `canUseTool` not triggered, turn completed, bridge/session disposed cleanly. Capabilities: `tools.hostBridge: 'full'`, `tools.parallelCalls: false`, `tools.additionalContexts: false`, `compatLevel: 'L1'`. Reports: [`docs/m4/m4-l2-host-tool-smoke-report.md`](./docs/m4/m4-l2-host-tool-smoke-report.md), [`docs/m4/m4-l2-host-tool-acceptance-report.md`](./docs/m4/m4-l2-host-tool-acceptance-report.md).

- **M4-L2.2 Model Binding — PASS, accepted (2026-12-26)**: DSH model binding at Session create (`version:1` snapshot), `modelId → SDK options.model`, per-turn secret resolution into SDK child env with redaction, fail-closed on unavailable/incompatible config, per-Session model selection applied on the next turn, and reasoningEffort mapping (`low/medium/high/xhigh/max`, `off → thinking.disabled`). Capabilities: `models.selection: true`, `models.effort: true`, `models.dynamicDirectory: false`, `compatLevel: 'L1'`; full suite **257/257**. Report: [`docs/m4/m4-l2-model-binding-acceptance-report.md`](./docs/m4/m4-l2-model-binding-acceptance-report.md).
- **M4-L2.3 Cross-process Native Session Resume — implemented, awaiting manual acceptance**: persisted SessionLink + `model-binding` validation, restore via `loopCtx.sessionData.open`, `resolveModelForSession({ mode:'resume' })`, first resumed turn uses SDK `resume: nativeSessionId`, fail-closed `DRIVER_RESUME_FAILED`; real OS-level restart remains UNVERIFIED. Report: [`docs/m4/m4-l2-cross-process-resume-report.md`](./docs/m4/m4-l2-cross-process-resume-report.md).

**2.0.2 docs**: [acceptance report](./docs/2.0.2/acceptance-report.md), [2.0.1 report](./docs/2.0.1/acceptance-report.md), [2.0.0 report](./docs/2.0.0/acceptance-report.md), [0.4 adaptation report](./docs/0.4/adaptation-report.md), [0.4 follow-up plan](./docs/0.4/follow-up-plan.md), [1.5.2 report](./docs/1.5.2/acceptance-report.md), [1.5.1 report](./docs/1.5.1/acceptance-report.md), [1.5.0 report](./docs/1.5/acceptance-report.md), [1.4 design](./docs/11-1.4-optimization-design.md), [1.4 execution plan](./docs/1.4/execution-plan.md). Historical milestone entries below are kept as release history; current capabilities and limitations are in the 2.0.2 report and the package README. Roadmap: [`docs/m2/m3-roadmap.md`](./docs/m2/m3-roadmap.md).

## Requirements

- Node.js >= 24 (DSH bundled Node v24.22.3 verified)
- DeepSeek Harness 0.4.0-rc.1 (peer runtime)
- OpenCode 2.6.7 embedded via bundled `@opencode/sdk`; the external `opencode` CLI is optional (used only for version detection when present). Installing no external CLI does not block Native/Claude/OpenCode — the embedded SDK version 2.6.7 is used as fallback
- `@anthropic-ai/claude-agent-sdk@0.3.358` (bundled dependency of the Claude Driver; official SDK, local Claude Code auth)
- `@opencode/sdk@2.6.7` (bundled dependency of the OpenCode Driver; official embedded OpenCode host)

## Running tests

```powershell
$node = (Get-Command node).Source   # or use the DSH bundled node.exe
Set-Location dsh-agent-runtime-dock
& $node --test
```

Experiments under `experiments/` use isolated temporary `DSH_HOME` profiles and local mock LLM endpoints; they never touch a production DSH profile or persist credentials.

## License

MIT — see [LICENSE](./LICENSE).
