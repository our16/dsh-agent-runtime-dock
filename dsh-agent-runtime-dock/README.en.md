# dsh-agent-runtime-dock

[中文](./README.md) | English

A DeepSeek Harness (DSH) 0.4 Agent Runtime plugin: choose **DSH Native**, **Claude Code** or **OpenCode** per DSH session, while models and credentials stay managed by DSH.

> Current version: **2.1.0**. See the [CHANGELOG](../docs/CHANGELOG.md) and the [2.1 validation report](../docs/2.1/subagent-core-selection-validation.md) for verification and known limitations.

Repository: <https://github.com/our16/dsh-agent-runtime-dock/tree/main/dsh-agent-runtime-dock> · npm: <https://www.npmjs.com/package/dsh-agent-runtime-dock>

## Currently supported

**Host version**: DeepSeek Harness 0.4.x, requiring `@deepseek-ai/dsh-agent-loop` **`>=0.4.0-rc.1 <0.5.0-0`**. Out-of-range or undetectable host versions fail closed; the plugin does not load and registers no services, drivers or factory.

| Driver | Runtime | Version requirement | Verified version | Notes |
|---|---|---|---|---|
| `dsh` (default) | DSH Native | `>=0.4.0-rc.1 <0.5.0-0` | `0.4.0-rc.1` | Wraps the official Agent Loop |
| `claude` | Claude Code (official Agent SDK `0.3.358`, embedded `2.1.358`) | Not gated (callable is enough) | `2.1.358` | Available; newer versions are not rejected |
| `opencode` | OpenCode (official embedded `@opencode/sdk` 2.6.7) | Not gated (callable is enough) | `2.6.7` | Available; newer versions are not rejected, bundled SDK is used when CLI is absent |
| `pi` | Pi | — | — | Not implemented |

**Capabilities**

- **Subagent core-loop selection (2.1.0)**: parent sessions (Native / Claude / OpenCode) can delegate subtasks to other registered Agent Cores (Claude Code / OpenCode) via the `subagent_core` selector tool; the official `ctx.subagents` runtime owns activation lifecycle, capacity and completion notices. Per-core scenario guidance (`whenToUse` / `avoidWhen`) is compiled into the tool description for explicit model choice — hard-validation failures never auto-fallback to another core. Driver cards in Settings offer an "allow as subagent" switch, and parent-core allowlists (`allowedParentCores`) are enforced. See the [2.1 validation report](../docs/2.1/subagent-core-selection-validation.md).
- **2.0.5 updates**: adds the plugin icon — a DSH whale leader with a swirling school of external Agent Core whales; see the [icon update guide](../docs/icon-update-guide.md).
- **2.0.2 updates**: Claude/OpenCode runtime versions are not hard-gated (any callable runtime is accepted); registered driver cards show green/gray install dots.
- **2.0.1 fixes**: failed resource cleanup, rebind moved into Dock with rollback, console/UI API hardening, lazy OpenCode host startup for blank sessions, Claude accepting any http(s) base URL and calling `/v1/messages`, and OpenCode falling back to the bundled SDK when no external CLI is installed.
- **DSH 0.4 adaptation and live fixes (2.0.0)**: supports DSH `>=0.4.0-rc.1 <0.5.0-0` (DSH 0.3 is no longer supported); adapts `AgentFactory.start`, `ctx.agents.resume` and `Agent.wake()`; AskUserQuestion uses the `wait.callId` Client card; queued/steer messages are appended as `user/message` after the facade's next-step claim so they appear in the transcript.
- **Per-session routing**: one Agent Loop per session; the default driver is used for new sessions, blank sessions can switch, and sessions lock once a turn starts.
- **Claude Driver**: streaming text / reasoning / tool cards, Host Tool Bridge, approval and question bridges, image / file input, steer / inject, DSH model and reasoning-effort binding; config-gated hooks / MCP / plugins are partially supported.
- **OpenCode Driver**: one private embedded `@opencode/sdk` host per DSH session (no child process, local port or HTTP SSE), isolated DSH model and credential injection, approval and question bridges, Host Tool Bridge, image / file input, steer / interrupt; Claude and OpenCode drivers both inherit the shared `StandardAgentDriver` base interface.
- **Restore semantics and model switching (1.4.0)**: restored sessions use the **latest successfully committed Model Binding**; an in-process `model.select` takes effect immediately and a failed switch can be retried on the next turn; uncommitted or failed historical `model/selection` records are not replayed across restarts and the session does not follow DSH default-model changes. Existing sessions keep restoring even when the current DSH default config is unavailable or changed (Binding-first; only the credential `secretRef` is refreshed, and only when the model identity is unchanged). Explicit config refresh is available via `manager.refreshSessionModelBinding()` (management API only; no UI/HTTP entry yet).
- **Complete official `Agent` surface (1.4.0)**: `ExternalAgentFacade` now provides a durable `inbox` (folded from `agent/inbox/spliced`, consistent with the host inbox projection, surviving restart), `followup/steer/inject/send` routing, `cancel(..., { keepInbox })`, `whenIdle`, `runMaintenance` and a read-only live `options` view; both Claude and OpenCode declare `lifecycle.maintenance: true`.
- **OpenCode capabilities (1.4.0)**: when the target model shares the current provider / endpoint / credential / package and was preloaded in the host catalog, a model switch reuses the existing embedded host (no host rebuild, no SQLite copy); otherwise it falls back to the safe rebuild path. `reasoningEffort` `low/high/max` map to `model.variants` (`models.effort: true`); other values fail closed. Native tool calls / native approvals correlate call IDs (`permissions.callIdCorrelation: true`, compat level **L2**).
- **New-session driver selection (1.4.0)**: `RuntimeModelResolver` falls back to the installed `@earendil-works/pi-ai` catalog for per-model endpoints (e.g. `opencode-go/deepseek-v4.1-flash@high`) when existing sources have none; the OpenCode adapter supports `opencode-go` and protocol selection. Failed selections now return an actionable Chinese `hint` from the UI API and show a visible, dismissible tip in Settings and the session driver chip instead of only `⚠`.
- **Driver switching, icons and OpenCode prewarm (1.5.0 / 1.5.1)**: Claude Code works with `opencode-go/*` models by routing through OpenCode Go's Anthropic Messages gateway (per OpenCode's Claude Code docs: Console translates Go models); only Claude's launch view is mapped — the DSH provider/model/parameters/credential reference and the Binding snapshot stay unchanged; the gateway env injects `ANTHROPIC_AUTH_TOKEN` and sets `ANTHROPIC_MODEL` plus `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL` to the selected Go model. The driver/core selector (chip, menus, Settings default picker, driver cards/session list) shows inline brand icons: `dsh`=DeepSeek blue whale, `claude`=Claude starburst, `opencode`=OpenCode mark. **Since 1.5.1 a driver switch no longer reloads the whole page**: before the `session-driver` POST the client marks the Session; only for the DSH client Session removal caused by our own rebind it preserves the per-session projection store (feature-detected; other removals unchanged), so the re-created Session's baseline/control frames land in the same store and existing model-picker projection faces update in place. If the DSH client internals differ it falls back to the 1.5.0 guarded reload + `sessionStorage` error-tip restore. The plugin background-prewarms the `@opencode/sdk` import about 800 ms after startup (module only, no host created; disabled by default under `node:test`, configurable via `openCode.prewarm` / `openCode.prewarmDelayMs`); an isolated probe measured first `native → opencode` at 2885 ms → 602 ms and warm switches at 246–290 ms.
- **Claude resume/streaming and OpenCode switch fixes (1.5.2)**: a resumed session draining background tasks (`task-notification` result) or a queued steer (`queued_turn_count > 0` intermediate result) no longer ends the DSH turn or closes the query, so queued prompts are not dropped (intermediate results stay as raw diagnostics); per-block streaming `assistant` events sharing one API response (`message.id`) are merged into one step / `assistant/message` with all tool calls advertised together, avoiding false tool failures. Recent OpenCode runtime detections are reused for 5 minutes (invalidated by config or executable changes); blank-session rebind no longer blocks on the Host Tool MCP handshake (the first `send()` awaits it); the first client `/state` poll triggers one background detection warm-up; startup GC scans only `dsh-runtime-launch-*` directories.
- **Temp / state directory GC (1.4.0)**: startup GC removes only plugin-owned temp dirs whose marker is valid, TTL has elapsed and the owner process is gone, plus stale `*.tmp-<pid>` and unreferenced empty state dirs; valid session dirs, unmarked dirs and foreign dirs are kept. `state-gc.mjs` also exports a controlled `cleanupSessionState()` (only when the DSH session no longer exists and no live handle remains).
- **Management and diagnostics**: the DSH `Agent Runtime` settings page selects the default driver and shows driver details; the optional standalone console shows runtime status, CLI support ranges and verified versions, and explicitly warns “此版本不适配” when a version is out of range. Diagnostic fields: `ignoredPendingSelection` in `runtime.snapshot()`, `credentialRefresh` from restore, OpenCode `hostCatalog` and Link/snapshot `configFingerprint`, and UI error `hint` (never containing secrets).
- **Security boundary**: model / provider / endpoint / credential fields are rejected in runtime config; credentials never enter argv, ordinary files, logs or session links.

**Known limitations**

- The Pi Driver is not implemented.
- No real authentication probe: authentication stays unknown by default; the connection test is a launch / version probe and sends no model API request. Real-provider smoke requires explicit temporary credentials and is marked BLOCKED otherwise (never faked PASS); O5/O6/O9 evidence comes from local mock LLM / MCP.
- Host tools are text-only; parallel host tool calls (`parallelCalls: false`) and `additionalContexts` are not supported. OpenCode `callIdCorrelation` covers native tools / native approvals only; MCP Host Tools have no native call ID and keep `ocCallId: null` / `ocCallIdBinding: 'unavailable'` with an independent `dshCallId` (no name/FIFO pairing).
- Claude Code needs a usable Anthropic Messages endpoint: Anthropic-endpoint models such as `deepseek-official` work directly; for `opencode-go/*` official endpoints (`opencode.ai/inference/go/*`) the Claude adapter automatically uses OpenCode Go's Anthropic gateway (same DSH provider/model/parameters/credentials). `reasoningEffort` is still passed from DSH, but the gateway may ignore `output_config.effort` for some models (e.g. `deepseek-v4.1-flash`; see anomalyco/opencode#60530). Custom non-official `opencode-go` endpoints and other OpenAI/Google-only providers still fail closed (`CHECK_ENDPOINT`) and roll back to native; a real OpenCode Go gateway call was not automatically verified with paid credentials in this release. Any valid http(s) base URL is accepted for Claude Code: the adapter normalizes trailing `/v1` or `/v1/messages` and Claude Code calls `<base>/v1/messages` with the Anthropic Messages format. Dual-protocol gateways (LiteLLM / OneAPI / new-api) are no longer rejected by URL shape; real request results decide connectivity, and only invalid/missing http(s) URLs fail closed at preflight. This check does not require any external CLI.
- Driver switching no longer reloads the page, but preserving the projection store relies on a feature-detected DSH client internals patch (`sessions.manager.projectionStores` / `handleSessionRemoved`) to preserve the projection store (0.4 changed removal to `discardRemovedProjections`; verify on a real 0.4 host after upgrade); this is feature-detected and falls back to the full-page reload when the internals differ (the model picker stays correct, but the “Loading plugins…” screen returns). OpenCode SDK prewarm runs in the background about 800 ms after startup (production default on; off by default under `node:test`) and creates no host/DB; the actual first switch still includes host creation time.
- OpenCode `reasoningEffort` only opens the verified `low/high/max`; `off/minimal/medium/xhigh` and others fail closed. Acceptance of the corresponding provider fields by real upstream providers has not been verified with paid calls.
- O5 multi-model reuse is limited to the same provider / endpoint / credential / package with the target model preloaded; cross-provider, non-preloaded models or a changed credential still rebuild the host. O7 explicit refresh is a management API only (no UI/HTTP entry).
- GC does not automatically delete historical production leftovers; `cleanupSessionState()` is not yet wired to DSH session-deletion events (exported API for explicit callers); startup GC is disabled by default under `node:test`. `wake()` implements the DSH 0.4 `Agent.wake()` contract (queued-message resume).
- Compat levels: Claude L2, OpenCode L2 (not L3-certified). Real-OS cross-process resume still awaits manual verification; see the docs for detailed verification boundaries.

## Usage

1. **Install and enable** the package in a DSH 0.4.x profile (npm package `dsh-agent-runtime-dock`, or `link:` for local development) and add it to the profile's `dsh.profile.bundles`. The bundled `dsh.bundle.patch` disables the official `agent-loop` row and takes ownership of the single `AgentFactory`.
2. **Prepare runtimes**:
   - `dsh`: nothing extra; uses DSH natively.
   - `claude`: uses the bundled official SDK (`@anthropic-ai/claude-agent-sdk@0.3.358`); configure a usable model and credentials in DSH.
   - `opencode`: runs through the bundled official embedded SDK (`@opencode/sdk@2.6.7`); also ensure the local `opencode` CLI (recommended `2.6.7`) is discoverable on `PATH` or configured with a custom path for runtime version detection and verification gating; models and credentials still come from DSH.
3. **Choose a driver**: open DSH Settings → `Agent Runtime` to set the default driver, or use the driver switcher in the session header / input bar for the current session.
4. **Inspect status (optional standalone console)**: enable the loopback console in the Dock config:

```yaml
- id: agent-runtime-dock
  config:
    management:
      console:
        enabled: true
        host: '127.0.0.1'
        port: 47321
        token: '<local-management-token>'   # optional, recommended
```

The console URL is exposed through the `agentRuntimeConsole` service; it is disabled by default and binds to loopback only.

## Requirements

- Node.js >= 24
- DeepSeek Harness 0.4.x (`@deepseek-ai/dsh-agent-loop` `>=0.4.0-rc.1 <0.5.0-0`)
- Claude Code official SDK and OpenCode embedded SDK (both bundled dependencies) plus OpenCode CLI for version detection as needed; external CLIs are optional and not required to load the plugin or use Native/Claude

## Docs and license

- [Changelog](../docs/CHANGELOG.md) — version history and verification reports live under `docs/`
- [Icon update guide](../docs/icon-update-guide.md) — current icon parameters, new-core workflow and publishing rules
- [2.0.2 acceptance report](../docs/2.0.2/acceptance-report.md) (version relaxation and install status dots); [2.0.1 report](../docs/2.0.1/acceptance-report.md) (lifecycle, security, lazy startup and base URL fixes); [2.0.0 report](../docs/2.0.0/acceptance-report.md) (DSH 0.4 adaptation); the [0.4 adaptation report](../docs/0.4/adaptation-report.md) and [1.5.2 report](../docs/1.5.2/acceptance-report.md) are accompanying/historical records
- [Agent Driver interface standard](../docs/protocol/agent-driver-interface.md) / [event mapping standard](../docs/protocol/agent-event-mapping.md) / [standard Agent Driver interface definition](../docs/10-standard-agent-driver-interface.md)
- [Architecture and M2 docs index](../docs/m2/README.md)
- [M3 OpenCode acceptance report](../docs/m3/m3-acceptance-report.md)
- [M4 Claude Driver docs index](../docs/m4/README.md)
- [Agent Driver contract](../docs/01-agent-driver-contract.md)

MIT License — see [LICENSE](./LICENSE).
