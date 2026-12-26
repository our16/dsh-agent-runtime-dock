# dsh-agent-runtime-dock (M1 + M2 + M3 + M4-L1 + M4-L2.1)

[中文](./README.md) | English | [Root README](../README.md)

> **Version**: `1.0.1` · **License**: MIT · **Target host**: DeepSeek Harness Desktop **0.3.x** — runtime version gate requires host `@deepseek-ai/dsh-agent-loop` **`>=0.3.0-rc.5 <0.4.0-0`**; out-of-range or undetectable versions fail closed and the plugin does not load (no services/drivers/factory registered).
>
> **Status**: M1 & M2 complete; **M3 minimal reliable acceptance — PASS (2026-12-25: 149/149 automated, 19/19 real DSH CLI Profile checks; OpenCode Driver + Host Tool Bridge)**, `compatLevel` L1 — see [`../docs/m3/m3-acceptance-report.md`](../docs/m3/m3-acceptance-report.md); **M4 Claude Driver L1 — PASS (2026-12-25: 24/24 Claude tests, real official SDK smoke PASS)** — see [`../docs/m4/m4-claude-driver-l1-report.md`](../docs/m4/m4-claude-driver-l1-report.md); **M4-L2.1 Host Tool Bridge — PASS (2026-12-25: H01–H21; L2.1 tests 61/61, full suite 234/234; single real `host_ping` smoke functional PASS; `tools.hostBridge: 'full'`, `tools.parallelCalls: false`, `tools.additionalContexts: false`, `compatLevel: 'L1'`)** — see [`../docs/m4/m4-l2-host-tool-smoke-report.md`](../docs/m4/m4-l2-host-tool-smoke-report.md) and [`../docs/m4/m4-l2-host-tool-acceptance-report.md`](../docs/m4/m4-l2-host-tool-acceptance-report.md). Document index: [`../docs/m3/README.md`](../docs/m3/README.md) and [`../docs/m4/README.md`](../docs/m4/README.md).

## Reference projects (two)

This package was designed and migrated against two existing plugins, both kept untouched as reference sources:

1. **[`dsh-loop-dock`](https://github.com/our16/dsh-loop-dock)** (v0.1.0) — original multi-loop / driver Dock; reference for the single `ctx.agents.setFactory()` architecture, Factory Capture, Session Link, and module migration. Its DSH 0.1-era vendored loop is **not** reused.
2. **[`relay-dsh-plugin-claude`](https://github.com/our16/relay-dsh-plugin-claude)** (v0.2.5-rc.1) — mature Claude Code integration for DSH (L0 `LlmAdapter` + official loop); reference for native session lifecycle, event normalization, approval/question bridging, and the Claude Driver (M4) design. Its double-loop `llm/stream` interception is deliberately **not** carried over.

See [`../docs/00-joint-audit-report.md`](../docs/00-joint-audit-report.md) and [`../docs/02-migration-and-roadmap.md`](../docs/02-migration-and-roadmap.md).

## Architecture overview

![Architecture](../docs/architecture.svg)

See the [root README](../README.md), [`../docs/m2/architecture.md`](../docs/m2/architecture.md), [`../docs/m3/m3-acceptance-report.md`](../docs/m3/m3-acceptance-report.md), [`../docs/m4/m4-l2-host-tool-bridge-design.md`](../docs/m4/m4-l2-host-tool-bridge-design.md), [`../docs/m4/m4-l2-host-tool-smoke-report.md`](../docs/m4/m4-l2-host-tool-smoke-report.md), and [`../docs/m4/m4-l2-host-tool-acceptance-report.md`](../docs/m4/m4-l2-host-tool-acceptance-report.md) for the full architecture and current driver boundaries.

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
- **M3-B2 / M3-B2.3**: control/input bridge (`send`/`steer`/`inject`/`interrupt`/`cancel`), approval bridge (`ApprovalService` sole authority) and OpenCode Host Tool Bridge (loopback MCP with per-session bearer, facade snapshots, `dsh_` prefix, safe-boundary reconnect, `ctx.tools.execute` pipeline, single DSH approval, text-only result boundary, safe/unsafe scheduler, dual-channel cancel/timeout/quiescence and dispose). M3 minimal reliable acceptance **PASS**: 149/149 automated, 19/19 real DSH CLI Profile checks; `compatLevel` L1. See [`../docs/m3/m3-acceptance-report.md`](../docs/m3/m3-acceptance-report.md) and [`../docs/m3/m3-technical-debt.md`](../docs/m3/m3-technical-debt.md).

### M4 (Claude Driver)
- **M4-L1 PASS**: official `@anthropic-ai/claude-agent-sdk@0.3.358` locked (`runtimeMode: 'sdk'`, embedded Claude Code 2.1.358); `src/drivers/claude/*` implements registration/routing, create/dispose + same-process reattach, one `query()` per DSH turn, streamed text + canonical/DSH projection, error mapping, interrupt/cancel/timeout, `canUseTool` → DSH `ApprovalService` single approval, multi-session isolation and real official SDK smoke. Claude tests 24/24; full suite 173/173 at L1; `compatLevel` L1. See [`../docs/m4/m4-claude-driver-l1-report.md`](../docs/m4/m4-claude-driver-l1-report.md).
- **M4-L2.1 Host Tool Bridge — PASS**: per-turn immutable DSH tool snapshot (`ctx.tools.getAll(facade)`) → official SDK `createSdkMcpServer` in-process MCP (`mcp__dsh__<raw>`, pinned `zod@4.6.7 fromJSONSchema`) → snapshot-bound handler/scheduler → `ctx.tools.execute` only (no log/toolStep, internal `maxParallelToolCalls=1`) → text-only result projection; exact-snapshot host wire-name approval guard avoids double approval while DSH `ApprovalService` remains sole approval authority; abort → waitForQuiescence → close MCP server → turn/end lifecycle. H01–H21 all pass; L2.1 tests 61/61; full suite 234/234; single real official SDK `host_ping` smoke (model `deepseek-v4-flash`, Claude Code 2.1.358) functional PASS. Capabilities: `tools.hostBridge: 'full'`, `tools.parallelCalls: false`, `tools.additionalContexts: false`, `compatLevel: 'L1'`. See [`../docs/m4/m4-l2-host-tool-acceptance-report.md`](../docs/m4/m4-l2-host-tool-acceptance-report.md).

## Not implemented yet

- **M4-L2.2**: Claude manager model binding / DSH model selection (`models.selection`, `effort`), preserving SDK auth boundaries; **M4-L2.3**: cross-process native Claude session restore (same-process reattach only today; `resume` / `createFromData(restore)` cross-process fail with `DRIVER_RESUME_FAILED`).
- Host Tool `additionalContexts`/concluded injection, Host Tool Claude↔DSH callId correlation, and parallel host-tool capability (`parallelCalls: false`) remain unsupported/not claimed.
- Claude L1 deferred items: `steer`/`inject`, Question Bridge (`AskUserQuestion`), Image/File content, native hooks/MCP/plugins, full transcript/UI activity projection.
- OpenCode full capabilities tracked in [`../docs/m3/m3-technical-debt.md`](../docs/m3/m3-technical-debt.md) (for example callId correlation, Image/File, full transcript).
- DSH native `Agent Runtime` settings page (`settings.section`) and session driver entry (`conversation.session.header.actions` / `conversation.input.left`) are implemented; host API `/agent-runtime-dock/api/*`, selections persist in `ui-config.json`, sessions with a started turn are read-only locked; blank (no turn yet) sessions can switch driver via agent rebind. The standalone console remains.
- Real authentication probe (defaults to `authentication_unknown`; `testConnection` is a launch probe only).
- Pi Driver (M5).

## Running tests

```powershell
$node = (Get-Command node).Source   # or use the DSH bundled node.exe
Set-Location dsh-agent-runtime-dock
& $node --test                              # 234 pass / 0 fail (M3 + M4-L1 + M4-L2.1)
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
- [`../docs/m3/m3-acceptance-report.md`](../docs/m3/m3-acceptance-report.md) — M3 minimal reliable acceptance report
- [`../docs/m3/m3-technical-debt.md`](../docs/m3/m3-technical-debt.md) — deferred M3 capabilities and technical debt
- [`../docs/m4/README.md`](../docs/m4/README.md) — M4 Claude Driver index (L1/L2.1 reports, capabilities)
- [`../docs/m4/m4-claude-driver-l1-report.md`](../docs/m4/m4-claude-driver-l1-report.md) — M4 Claude Driver L1 implementation and acceptance report
- [`../docs/m4/m4-l2-host-tool-bridge-design.md`](../docs/m4/m4-l2-host-tool-bridge-design.md) — M4-L2.1 Host Tool Bridge architecture review and interface contract
- [`../docs/m4/m4-l2-host-tool-smoke-report.md`](../docs/m4/m4-l2-host-tool-smoke-report.md) — M4-L2.1 P4 real Claude host tool smoke report
- [`../docs/m4/m4-l2-host-tool-acceptance-report.md`](../docs/m4/m4-l2-host-tool-acceptance-report.md) — M4-L2.1 final acceptance report (H01–H21)
- [`../docs/m4/m4-claude-driver-implementation-plan.md`](../docs/m4/m4-claude-driver-implementation-plan.md) — M4 implementation plan
- [`../docs/01-agent-driver-contract.md`](../docs/01-agent-driver-contract.md) — unified Driver contract

## Boundary

- Does not modify `dsh-loop-dock`, `relay-dsh-plugin-claude`, or the production `~/.dsh/profiles/desktop`.
- No DSH/external dependencies are vendored; `private: true` (not published to npm).

## License

MIT — see [LICENSE](../LICENSE).