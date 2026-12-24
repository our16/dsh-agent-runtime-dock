# dsh-agent-runtime-dock (M1 + M2 + M3-B1)

[中文](./README.md) | English | [Root README](../README.md)

> **Version**: `0.2.0-alpha.0` · **License**: MIT · **Target host**: DeepSeek Harness Desktop **0.3.0-rc.5**
>
> **Status**: M1 & M2 complete; M3-A OpenCode CLI verification (59/59); M3-B0 Runtime API selection (38/38); **M3-B1 generic `ExternalAgentFacade` + OpenCode Driver (L1) implemented and registered** (79/79 automated tests, 12/12 real DSH CLI Profile end-to-end). See [`../docs/m3/README.md`](../docs/m3/README.md).

## Reference projects (two)

This package was designed and migrated against two existing plugins, both kept untouched as reference sources:

1. **[`dsh-loop-dock`](https://github.com/our16/dsh-loop-dock)** (v0.1.0) — original multi-loop / driver Dock; reference for the single `ctx.agents.setFactory()` architecture, Factory Capture, Session Link, and module migration. Its DSH 0.1-era vendored loop is **not** reused.
2. **[`relay-dsh-plugin-claude`](https://github.com/our16/relay-dsh-plugin-claude)** (v0.2.5-rc.1) — mature Claude Code integration for DSH (L0 `LlmAdapter` + official loop); reference for native session lifecycle, event normalization, approval/question bridging, and the future Claude Driver (M4). Its double-loop `llm/stream` interception is deliberately **not** carried over.

See [`../docs/00-joint-audit-report.md`](../docs/00-joint-audit-report.md) and [`../docs/02-migration-and-roadmap.md`](../docs/02-migration-and-roadmap.md).

## Architecture overview

```mermaid
flowchart LR
  subgraph DSH["DSH Host 0.3.x"]
    A["ctx.agents (single AgentFactory)"]
    M["DSH Model Config + Credentials"]
    S["Session Store / Projections / UI"]
  end
  subgraph Dock["Dock plugin"]
    C["AgentRuntimeDock<br/>routing / Link persistence"]
    N["Native Driver (official loop proxy)"]
    F["ExternalAgentFacade"]
    B["Model Resolver + Binding + Adapter"]
    L["Runtime Launcher"]
    O["OpenCode Driver<br/>API client + SSE + Event Adapter"]
  end
  subgraph OC["Private OpenCode 2.6.7 (per Session)"]
    Srv["opencode serve + native Agent Loop"]
  end
  A --> C
  C -->|default| N
  C -->|explicit binding| F
  M --> B --> L -->|spawn private process| Srv
  F --> O <-->|HTTP + SSE| Srv
  O -->|canonical + DSH events| F --> S
```

See the [root README](../README.md) and [`../docs/m2/architecture.md`](../docs/m2/architecture.md) for the full architecture.

## Implemented capabilities

### M1 (core)
- **Single AgentFactory**: `src/plugin.mjs` registers the Dock factory on `ctx.agents.setFactory()`; the official `agent-loop` row is disabled via `cordis.patch.yml`.
- **Factory Capture (Plan C)**: `src/capture.mjs` captures the official `AgentLoop.factory` through `ctx.isolate('agentLoop').extend({ agents: facade })`.
- **Dock core / Native Driver**: `src/dock.mjs`, `src/native-driver.mjs`; no native special-casing in routing; Session Link persistence in `src/link.mjs` / `src/link-store.mjs`.

### M2 (Runtime Management & model handoff)
- **Runtime Registry** (`runtime-registry.mjs`): built-in `claude-code` / `opencode` / `pi`; rejects model/provider/endpoint/credential config fields (`RUNTIME_CONFIG_FORBIDDEN`).
- **CLI Discovery** (`cli-discovery.mjs`): PATH, Windows npm/pnpm global dirs, custom paths, `.exe/.cmd/.bat` support, safe version probes.
- **Runtime Health** (`health.mjs`): eight states; file existence or version success never implies `ready`.
- **DSH Model Resolver** (`model-resolver.mjs`): reads DSH model config and credentials as read-only `ResolvedModelConfig` (`secretRef` only, never plaintext).
- **Model Adapters** (`model-adapters.mjs`): Claude / OpenCode (version-gated `verified:true`, `testedVersions:['2.6.7']`) / Pi (fail-closed).
- **Model Binding** (`model-binding.mjs`, `session-model-binding-store.mjs`): created/resumed/switched snapshots, credential ref refresh, incompatibility blocking.
- **Runtime Launcher** (`runtime-launcher.mjs`): isolated temp dirs/files, sanitized child env, secret injected only via env, timeout/tree-kill/dispose cleanup, output redaction.
- **Management API** (`manager.mjs`): Cordis service `ctx.get('agentRuntimeManagement')`; optional loopback console (`ui/console.html`, `management.console.enabled: true`).

### M3 (External Agent Driver)
- **M3-A**: OpenCode v2.6.7 CLI + DSH model handoff real-machine verification (59/59).
- **M3-B0**: OpenCode Runtime API spike (38/38) — `opencode serve` v2 API + SSE chosen; ACP fallback; embedded SDK deferred.
- **M3-B1**: `src/runtime/external-agent-facade.mjs` (generic DSH `Agent` contract implementation) + `src/drivers/opencode/*` (one private `opencode serve` per DSH Session, three-layer event mapping, canonical/DSH projection, M2 model binding launch chain, honest L1 capability declaration). `src/dsh-packages.mjs` bridges DSH internal packages in real profiles.

- **M3-B1.1 stability verification COMPLETE**: 20 real DeepSeek turns, concurrency/isolation, F01–F10 real-process fault injection, resource/security checks and full regression all green; see [`../docs/m3/m3-b1.1-stability-report.md`](../docs/m3/m3-b1.1-stability-report.md).

## Not implemented yet

- DSH native `Agent Runtime` settings page (`settings.section` client slot); only the standalone console exists.
- Real authentication probe (defaults to `authentication_unknown`; `testConnection` is a launch probe only).
- M3-B2/B3: steer / interrupt / approval / question bridges and Host Tool Bridge; `capabilities.tools.hostBridge='none'`.
- M3-C: cross-process native session restore (`resume` / `createFromData(restore)` fail with `DRIVER_RESUME_FAILED`).
- Claude Driver (M4), Pi Driver (M5), DSH native settings page / per-session Runtime selection UI.

## Running tests

```powershell
$node = (Get-Command node).Source   # or use the DSH bundled node.exe
Set-Location dsh-agent-runtime-dock
& $node --test                              # 79 pass / 0 fail
& $node experiments/m1-a/run.mjs            # Factory Capture: 7 scenarios / 140 assertions
& $node experiments/m1-d/run.mjs            # M1 isolated Profile: 26/26
& $node experiments/m2/run.mjs              # M2 real env + Claude CLI launch: 14/14
& $node experiments/m2-profile/run.mjs      # M2 isolated Profile: 17/17
& $node experiments/m3-a/run.mjs            # M3-A OpenCode v2.6.7: 59/59
& $node experiments/m3-b0/run.mjs           # M3-B0 API spike: 38/38
& $node experiments/m3-b1/run.mjs           # M3-B1 real DSH Profile: 12/12
```

All experiments use isolated temporary `DSH_HOME` profiles and local mock LLM endpoints; they never touch a production DSH profile or persist credentials.

## Documentation

- [`../docs/m2/README.md`](../docs/m2/README.md) — M2 delivery index
- [`../docs/m3/README.md`](../docs/m3/README.md) — M3 progress index
- [`../docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](../docs/m3/m3-b1-external-agent-facade-opencode-driver.md) — current implementation report
- [`../docs/01-agent-driver-contract.md`](../docs/01-agent-driver-contract.md) — unified Driver contract

## Boundary

- Does not modify `dsh-loop-dock`, `relay-dsh-plugin-claude`, or the production `~/.dsh/profiles/desktop`.
- No DSH/external dependencies are vendored; `private: true` (not published to npm).

## License

MIT — see [LICENSE](../LICENSE).