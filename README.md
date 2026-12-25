# dsh-agent-runtime-dock

[中文](./README.zh-CN.md) | English

> External Agent Driver infrastructure for **DeepSeek Harness (DSH) 0.3.x**: a single DSH model source, isolated Runtime launching, the generic `ExternalAgentFacade`, plus the OpenCode Driver (v2 Server API) and Claude Driver L1 (official Claude Agent SDK).

## Introduction

DSH 0.3 has a **single `ctx.agents.setFactory()` slot** and an official `AgentLoop` that registers itself automatically. This project takes ownership of that slot through **Factory Capture** and routes each Session to exactly one Driver, so that:

- **Native Driver** keeps the official DSH loop behavior by proxying the captured factory (default, unchanged).
- **External Drivers** let an external Runtime (currently OpenCode 2.6.7) own its **native Agent Loop**, native session, tools and model requests, while DSH retains outer Session identity, durable event log, model configuration, credentials and UI projections.
- **One Loop per Session**: the official DSH AgentLoop is never invoked for external sessions, so no second model request can occur.
- **DSH is the only model source**: model/provider/endpoint are resolved from DSH config (`Model Resolver` → `Session Model Binding` → version-gated `Model Adapter`) and injected into an isolated child process environment; credentials never reach argv, config files, logs or links.
- **One private Runtime per DSH Session**: `opencode serve` binds loopback on an ephemeral port with its own temp config/data/DB/cache, SSE event stream, and server password held in memory only.

## Architecture

![Architecture](./docs/architecture.svg)

**One turn (external session):** `agent.followup()` → `DriverSessionRuntime.send()` → `POST /api/session/{id}/prompt` → OpenCode runs its native loop → `GET /api/event` SSE (`session.text.delta`, `session.tool.*`, `session.execution.succeeded`) → `OpenCodeEventAdapter` (Native → Canonical → DSH Projection) → `turn/start`, `user/message`, `step/start`, `assistant/message` (with `surfaceOp` + stream), `step/end`, `turn/end` + ignorable `plugin:agent-driver/opencode-*` records → `agent/status` returns to `idle`.

Full design: [`docs/01-agent-driver-contract.md`](./docs/01-agent-driver-contract.md), [`docs/m2/architecture.md`](./docs/m2/architecture.md), and the M3-B1 report [`docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](./docs/m3/m3-b1-external-agent-facade-opencode-driver.md).

## Repository layout

| Path | Description |
|---|---|
| [`dsh-agent-runtime-dock/`](./dsh-agent-runtime-dock/README.en.md) | Cordis plugin package (`src/`, `test/`, `test-support/`, `ui/`, `experiments/`) |
| [`docs/`](./docs/01-agent-driver-contract.md) | Agent Driver Contract, architecture, and M1/M2/M3 verification reports |
| [`docs/m3/README.md`](./docs/m3/README.md) | M3 progress index (M3-A → M3-B2.3.4 → minimal reliable acceptance → M4 handoff) |
| [`docs/m4/README.md`](./docs/m4/README.md) | M4 Claude Driver L1 report, capabilities and M4-L2 next steps |
| [`docs/architecture.svg`](./docs/architecture.svg) | Compact architecture diagram (vector) |
| [`LICENSE`](./LICENSE) | MIT License |

## Reference projects

This project was designed and audited against two existing plugins (kept untouched as reference sources). Both are the **two reference projects** for this repository:

| Reference project | Version | Role |
|---|---|---|
| [`dsh-loop-dock`](https://github.com/our16/dsh-loop-dock) | 0.1.0 | Original multi-loop / driver Dock representing the single `ctx.agents.setFactory()` architecture. Reference for module migration, Factory Capture, Session Link, and the single-factory routing model; its DSH 0.1-era vendored loop is **not** reused. |
| [`relay-dsh-plugin-claude`](https://github.com/our16/relay-dsh-plugin-claude) | 0.2.5-rc.1 | Mature Claude Code integration for DSH (L0 `LlmAdapter` + official loop). Reference for native session lifecycle, event normalization, approval/question bridging, and the future Claude Driver (M4); its double-loop `llm/stream` interception is deliberately **not** carried over. |

See [`docs/00-joint-audit-report.md`](./docs/00-joint-audit-report.md) (joint audit of these two projects) and [`docs/02-migration-and-roadmap.md`](./docs/02-migration-and-roadmap.md) (module migration table).

## Status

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
- **M4 Claude Driver L1 — PASS (2026-12-25)**: official `@anthropic-ai/claude-agent-sdk@0.3.358` locked (`runtimeMode: 'sdk'`, embedded Claude Code 2.1.358); driver registration/routing, create/dispose + same-process reattach, single-turn streamed text with Canonical/DSH projection, errors, interrupt/cancel/timeout, DSH `ApprovalService` as sole authority via `canUseTool`, multi-session isolation, and a **real official SDK smoke PASS** (no fake SDK). Claude tests 24/24; full suite **173/173**. Deferred with honest capabilities: C08 Host Tool Bridge (`tools.hostBridge: 'none'`), C09 manager model binding, C10 cross-process restore, `steer`/`inject`, Question/Image/File. Report: [`docs/m4/m4-claude-driver-l1-report.md`](./docs/m4/m4-claude-driver-l1-report.md).

**Next: M4-L2** — Host Tool Bridge via `ctx.tools.execute`, model binding and cross-process resume (entry [`docs/m4/README.md`](./docs/m4/README.md); plan [`docs/m4/m4-claude-driver-implementation-plan.md`](./docs/m4/m4-claude-driver-implementation-plan.md)). Roadmap: [`docs/m2/m3-roadmap.md`](./docs/m2/m3-roadmap.md).

## Requirements

- Node.js >= 24 (DSH bundled Node v24.22.3 verified)
- DeepSeek Harness 0.3.0-rc.5 (peer runtime)
- OpenCode 2.6.7 (for the OpenCode Driver; version-gated, fail-closed for other versions)
- `@anthropic-ai/claude-agent-sdk@0.3.358` (bundled dependency of the Claude Driver; official SDK, local Claude Code auth)

## Running tests

```powershell
$node = (Get-Command node).Source   # or use the DSH bundled node.exe
Set-Location dsh-agent-runtime-dock
& $node --test
```

Experiments under `experiments/` use isolated temporary `DSH_HOME` profiles and local mock LLM endpoints; they never touch a production DSH profile or persist credentials.

## License

MIT — see [LICENSE](./LICENSE).