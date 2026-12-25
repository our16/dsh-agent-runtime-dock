# dsh-agent-runtime-dock

[中文](./README.zh-CN.md) | English

> External Agent Driver infrastructure for **DeepSeek Harness (DSH) 0.3.x**: isolated Runtime launching, the generic `ExternalAgentFacade`, the OpenCode Driver (v2 Server API), and the Claude Driver (official Claude Agent SDK; L1 accepted, M4-L2.1 Host Tool Bridge P1 implemented, P2 pending).

## Introduction

DSH 0.3 has a **single `ctx.agents.setFactory()` slot** and an official `AgentLoop` that registers itself automatically. This project takes ownership of that slot through **Factory Capture** and routes each Session to exactly one Driver, so that:

- **Native Driver** keeps the official DSH loop behavior by proxying the captured factory (default, unchanged).
- **External Drivers** let an external Runtime own its **native Agent Loop**, native session, tools and model requests: OpenCode 2.6.7 runs its own loop through `opencode serve`; Claude Code 2.1.358 runs through the official Claude Agent SDK (`query()` per DSH turn). DSH retains outer Session identity, durable event log and UI projections.
- **One Loop per Session**: the official DSH AgentLoop is never invoked for external sessions, so no second model request can occur.
- **DSH model source for OpenCode**: model/provider/endpoint are resolved from DSH config (`Model Resolver` → `Session Model Binding` → version-gated `Model Adapter`) and injected into an isolated child process environment; credentials never reach argv, config files, logs or links. Claude Driver L1 currently uses official Claude Code local authentication; DSH model binding for Claude is M4-L2.2 (not yet implemented).
- **One private Runtime per DSH Session**: `opencode serve` binds loopback on an ephemeral port with its own temp config/data/DB/cache, SSE event stream, and server password held in memory only; Claude Driver keeps one Claude runtime context per DSH Session and starts one SDK `query()` per DSH turn.

## Architecture

![Architecture](./docs/architecture.svg)

**One turn (OpenCode external session):** `agent.followup()` → `DriverSessionRuntime.send()` → `POST /api/session/{id}/prompt` → OpenCode runs its native loop → `GET /api/event` SSE (`session.text.delta`, `session.tool.*`, `session.execution.succeeded`) → `OpenCodeEventAdapter` (Native → Canonical → DSH Projection) → `turn/start`, `user/message`, `step/start`, `assistant/message` (with `surfaceOp` + stream), `step/end`, `turn/end` + ignorable `plugin:agent-driver/opencode-*` records → `agent/status` returns to `idle`.

**One turn (Claude external session):** `agent.followup()` → `ClaudeSessionRuntime.send()` → official SDK `query({ prompt, options })` per DSH turn (streaming input) → Claude Code native loop / stream / assistant / tool / result messages → `ClaudeEventAdapter` (SDK message → Canonical → DSH Projection) → `turn/start`, `user/message`, `step/start`, `assistant/message`, tool activity records, `step/end`, `turn/end`; native Claude tool approvals go through `canUseTool` → DSH `ApprovalService`. M4-L2.1 Host Tool Bridge has landed P1 pure modules (per-turn DSH tool snapshot + text-only result projection); in-process MCP wiring into `query()` and DSH `ctx.tools.execute` is P2+ and not yet enabled (`capabilities.tools.hostBridge: 'none'`).

Full design: [`docs/01-agent-driver-contract.md`](./docs/01-agent-driver-contract.md), [`docs/m2/architecture.md`](./docs/m2/architecture.md), the M3 acceptance report [`docs/m3/m3-acceptance-report.md`](./docs/m3/m3-acceptance-report.md), M4 L1 report [`docs/m4/m4-claude-driver-l1-report.md`](./docs/m4/m4-claude-driver-l1-report.md), and M4-L2.1 design [`docs/m4/m4-l2-host-tool-bridge-design.md`](./docs/m4/m4-l2-host-tool-bridge-design.md).

## Repository layout

| Path | Description |
|---|---|
| [`dsh-agent-runtime-dock/`](./dsh-agent-runtime-dock/README.en.md) | Cordis plugin package (`src/`, `test/`, `test-support/`, `ui/`, `experiments/`) |
| [`docs/`](./docs/01-agent-driver-contract.md) | Agent Driver Contract, architecture, and M1/M2/M3/M4 verification reports |
| [`docs/m3/README.md`](./docs/m3/README.md) | M3 progress index (M3-A → M3-B2.3.4 → minimal reliable acceptance → M4 handoff) |
| [`docs/m4/README.md`](./docs/m4/README.md) | M4 Claude Driver L1 report, L2.1 Host Tool Bridge design/P1 status, capabilities and next steps |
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
- **M4-L2.1 Host Tool Bridge — architecture approved; P1 implemented (2026-12-25)**: design [`docs/m4/m4-l2-host-tool-bridge-design.md`](./docs/m4/m4-l2-host-tool-bridge-design.md) approved (in-process SDK MCP + pinned `zod@4.6.7` direct dependency); P1 added immutable DSH tool snapshot projection and text-only result projection (12 new tests; full suite **185/185**). `hostBridge` remains `'none'`, `compatLevel` remains L1; MCP server wiring / lifecycle / integration tests are P2+ pending.

**Next: M4-L2.1 P2** — in-process MCP server construction, host tool handler/scheduler and integration tests (entry [`docs/m4/README.md`](./docs/m4/README.md); design [`docs/m4/m4-l2-host-tool-bridge-design.md`](./docs/m4/m4-l2-host-tool-bridge-design.md); plan [`docs/m4/m4-claude-driver-implementation-plan.md`](./docs/m4/m4-claude-driver-implementation-plan.md)). Then M4-L2.2 model binding and M4-L2.3 cross-process resume remain separate milestones. Roadmap: [`docs/m2/m3-roadmap.md`](./docs/m2/m3-roadmap.md).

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