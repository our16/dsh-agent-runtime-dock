# dsh-agent-runtime-dock

[中文](./README.md) | English

A DeepSeek Harness (DSH) 0.3 Agent Runtime plugin: choose **DSH Native**, **Claude Code** or **OpenCode** per DSH session, while models and credentials stay managed by DSH.

## Currently supported

**Host version**: DeepSeek Harness 0.3.x, requiring `@deepseek-ai/dsh-agent-loop` **`>=0.3.0-rc.5 <0.4.0-0`**. Out-of-range or undetectable host versions fail closed; the plugin does not load and registers no services, drivers or factory.

| Driver | Runtime | CLI support range | Verified version | Notes |
|---|---|---|---|---|
| `dsh` (default) | DSH Native | `>=0.3.0-rc.5 <0.4.0-0` | `0.3.0-rc.5` | Wraps the official Agent Loop |
| `claude` | Claude Code (official Agent SDK `0.3.358`, embedded `2.1.358`) | `>=2.1.0 <2.2.0-0` | `2.1.358` | Available |
| `opencode` | OpenCode (official embedded `@opencode/sdk` 2.6.7) | `>=2.6.7 <2.7.0-0` | `2.6.7` | Available; other versions are untested and the adapter fails closed by default |
| `pi` | Pi | — | — | Not implemented |

**Capabilities**

- **Per-session routing**: one Agent Loop per session; the default driver is used for new sessions, blank sessions can switch, and sessions lock once a turn starts.
- **Claude Driver**: streaming text / reasoning / tool cards, Host Tool Bridge, approval and question bridges, image / file input, steer / inject, DSH model and reasoning-effort binding; config-gated hooks / MCP / plugins are partially supported.
- **OpenCode Driver**: one private embedded `@opencode/sdk` host per DSH session (no child process, local port or HTTP SSE), isolated DSH model and credential injection, approval and question bridges, Host Tool Bridge, image / file input, steer / interrupt; Claude and OpenCode drivers both inherit the shared `StandardAgentDriver` base interface.
- **Management and diagnostics**: the DSH `Agent Runtime` settings page selects the default driver and shows driver details; the optional standalone console shows runtime status, CLI support ranges and verified versions, and explicitly warns “此版本不适配” when a version is out of range.
- **Security boundary**: model / provider / endpoint / credential fields are rejected in runtime config; credentials never enter argv, ordinary files, logs or session links.

**Known limitations**

- The Pi Driver is not implemented.
- No real authentication probe: authentication stays unknown by default; the connection test is a launch / version probe and sends no model API request.
- Host tools are text-only; parallel host tool calls (`parallelCalls: false`) and `additionalContexts` are not supported.
- Real-OS cross-process resume still awaits manual verification; see the docs for detailed verification boundaries.

## Usage

1. **Install and enable** the package in a DSH 0.3.x profile (npm package `dsh-agent-runtime-dock`, or `link:` for local development) and add it to the profile's `dsh.profile.bundles`. The bundled `dsh.bundle.patch` disables the official `agent-loop` row and takes ownership of the single `AgentFactory`.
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
- DeepSeek Harness 0.3.x (`@deepseek-ai/dsh-agent-loop` `>=0.3.0-rc.5 <0.4.0-0`)
- Claude Code official SDK and OpenCode embedded SDK (both bundled dependencies) plus OpenCode CLI for version detection as needed

## Docs and license

- [Changelog](../docs/CHANGELOG.md) — version history and verification reports live under `docs/`
- [Architecture and M2 docs index](../docs/m2/README.md)
- [M3 OpenCode acceptance report](../docs/m3/m3-acceptance-report.md)
- [M4 Claude Driver docs index](../docs/m4/README.md)
- [Agent Driver contract](../docs/01-agent-driver-contract.md)

MIT License
