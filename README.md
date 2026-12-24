# dsh-agent-runtime-dock

[中文](./README.zh-CN.md) | English

> External Agent Driver infrastructure for **DeepSeek Harness (DSH) 0.3.x**: a single DSH model source, isolated Runtime launching, and the generic `ExternalAgentFacade` + OpenCode Driver (v2 Server API).

## Introduction

DSH 0.3 has a **single `ctx.agents.setFactory()` slot** and an official `AgentLoop` that registers itself automatically. This project takes ownership of that slot through **Factory Capture** and routes each Session to exactly one Driver, so that:

- **Native Driver** keeps the official DSH loop behavior by proxying the captured factory (default, unchanged).
- **External Drivers** let an external Runtime (currently OpenCode 2.6.7) own its **native Agent Loop**, native session, tools and model requests, while DSH retains outer Session identity, durable event log, model configuration, credentials and UI projections.
- **One Loop per Session**: the official DSH AgentLoop is never invoked for external sessions, so no second model request can occur.
- **DSH is the only model source**: model/provider/endpoint are resolved from DSH config (`Model Resolver` → `Session Model Binding` → version-gated `Model Adapter`) and injected into an isolated child process environment; credentials never reach argv, config files, logs or links.
- **One private Runtime per DSH Session**: `opencode serve` binds loopback on an ephemeral port with its own temp config/data/DB/cache, SSE event stream, and server password held in memory only.

## Architecture

```mermaid
flowchart TB
  subgraph Host["DSH Host 0.3.x"]
    UI["Session Store / Projections / UI"]
    Agents["ctx.agents (single AgentFactory slot)"]
    Model["DSH Model Config + Credentials"]
  end

  subgraph Dock["dsh-agent-runtime-dock (Cordis plugin)"]
    Capture["Factory Capture (isolated AgentLoop)"]
    Core["AgentRuntimeDock<br/>routing / binding / DriverSessionLink"]
    Native["Native Driver<br/>(official loop proxy)"]
    Facade["ExternalAgentFacade<br/>(DSH Agent contract)"]
    subgraph Mgmt["Runtime Management"]
      Resolver["Model Resolver + Binding + Adapter"]
      Launcher["Runtime Launcher<br/>(isolated env / temp dirs)"]
    end
    Driver["OpenCode Driver<br/>API client / SSE / Event Adapter"]
  end

  subgraph Runtime["Private OpenCode 2.6.7 (per DSH Session)"]
    Serve["opencode serve (127.0.0.1:ephemeral)"]
    Loop["OpenCode native Agent Loop<br/>model / native tools / native session"]
  end

  Agents -->|setFactory| Core
  Capture --> Native
  Core -->|default driver| Native
  Core -->|explicit session driver binding| Facade
  Model --> Resolver --> Launcher -->|spawn serve| Serve
  Facade --> Driver
  Driver <-->|HTTP API + SSE /api/event| Serve
  Serve --> Loop
  Driver -->|canonical events + DSH known events / plugin: records| Facade
  Facade -->|turn/step, assistant/message, status| UI
```

**One turn (external session):** `agent.followup()` → `DriverSessionRuntime.send()` → `POST /api/session/{id}/prompt` → OpenCode runs its native loop → `GET /api/event` SSE (`session.text.delta`, `session.tool.*`, `session.execution.succeeded`) → `OpenCodeEventAdapter` (Native → Canonical → DSH Projection) → `turn/start`, `user/message`, `step/start`, `assistant/message` (with `surfaceOp` + stream), `step/end`, `turn/end` + ignorable `plugin:agent-driver/opencode-*` records → `agent/status` returns to `idle`.

Full design: [`docs/01-agent-driver-contract.md`](./docs/01-agent-driver-contract.md), [`docs/m2/architecture.md`](./docs/m2/architecture.md), and the M3-B1 report [`docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](./docs/m3/m3-b1-external-agent-facade-opencode-driver.md).

## Repository layout

| Path | Description |
|---|---|
| [`dsh-agent-runtime-dock/`](./dsh-agent-runtime-dock/README.en.md) | Cordis plugin package (`src/`, `test/`, `test-support/`, `ui/`, `experiments/`) |
| [`docs/`](./docs/01-agent-driver-contract.md) | Agent Driver Contract, architecture, and M1/M2/M3 verification reports |
| [`docs/m3/README.md`](./docs/m3/README.md) | M3 progress index (M3-A → M3-B1) |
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

Current implementation report: [`docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](./docs/m3/m3-b1-external-agent-facade-opencode-driver.md). Roadmap: [`docs/m2/m3-roadmap.md`](./docs/m2/m3-roadmap.md).

## Requirements

- Node.js >= 24 (DSH bundled Node v24.22.3 verified)
- DeepSeek Harness 0.3.0-rc.5 (peer runtime)
- OpenCode 2.6.7 (for the OpenCode Driver; version-gated, fail-closed for other versions)

## Running tests

```powershell
$node = (Get-Command node).Source   # or use the DSH bundled node.exe
Set-Location dsh-agent-runtime-dock
& $node --test
```

Experiments under `experiments/` use isolated temporary `DSH_HOME` profiles and local mock LLM endpoints; they never touch a production DSH profile or persist credentials.

## License

MIT — see [LICENSE](./LICENSE).