## Why

`dsh-agent-runtime-dock@1.1.0` has four foundation defects that block any later Session Runtime Migration work and are independently user-visible:

1. `rebindBlankSession` calls `ctx.agents.createFromData(...)` without the original `setup`/`meta`, so a blank-session driver rebind loses the DSH Agent preset composition (persona, tools, model selection, custom presets such as `@local/dsh-ai-video-studio-preset`).
2. The OpenCode driver does not forward `setup`/`meta` in `createForSession` / `reattachDetached`, while Claude does; preset composition is therefore driver-dependent.
3. Subagent sessions are not protected in the routing layer. `dock.mjs` ignores `origin:'subagent'`, so a default driver, per-session selection, or persisted external link can bind a subagent to Claude/OpenCode. `ExternalAgentFacade` does not implement DSH subagent lifecycle semantics, so those subagents are broken. Legacy subagents already bound to an external link must be recoverable on the Native Agent Loop.
4. The UI/API has no subagent lock and only computes `locked` from `blank`, so a subagent may be presented as switchable.

These fixes are required before Phase 2 and do not introduce `RuntimeSwitchTransaction`, started-session switching, or external handoff.

## What Changes

- Preserve DSH preset/setup/meta across blank-session rebind (`rebindBlankSession` passes the captured original `setup`/`meta`, or reconstructs them from `session.header` when unavailable).
- Forward `setup`/`meta` in OpenCode `createForSession` and `reattachDetached`, matching the Claude driver.
- Enforce a single subagent routing rule: sessions with `origin:'subagent'` are always routed to the Native driver at `createAgent`, `createFromData`, `resume`, blank rebind, and UI/API entry points, ignoring default driver, `sessionDrivers`, and external links.
- For subagents whose latest persisted link points to an external driver: ignore the external link for routing, restore on Native from the DSH event log, append a new Native link (`bindingMode:'resumed'` with recovery metadata), keep the old link/binding as historical records, and append a `plugin:agent-runtime-dock/subagent-recovery` diagnostic record. Do not fabricate user-visible conversation messages.
- Merge Dock-owned metadata (`origin`, `parentSession`, `agentPreset`) into `DriverSessionLink.extra` without overwriting existing driver-owned extra fields (OpenCode project/driver fields, Claude model binding/native session fields).
- Lock subagent sessions in the UI/API (`SUBAGENT_DRIVER_LOCKED`); add baseline `Origin`/`canSwitch`/`lockReason` fields while keeping started non-subagent sessions locked until Phase 2/4 enables migration.
- Add 1.1.0 compatibility regression coverage for link/binding fixtures, external subagent links, and existing resume/create behavior.

## Capabilities

### New Capabilities

- `driver-setup-forwarding`: DSH Agent preset/setup/meta preservation across blank-session rebind and all OpenCode create/reattach entry points.
- `subagent-native-routing`: routing-layer Native enforcement for subagent sessions, legacy external-link fallback, link extra metadata, and UI/API subagent lock.

### Modified Capabilities

- None (the repository has no pre-existing OpenSpec main specs; this change adds the first capabilities).

## Impact

- Affected code (implementation phase, not this round):
  - `dsh-agent-runtime-dock/src/plugin.mjs` (`rebindBlankSession`, live option capture, UI API hooks, recovery in `createFromData`/`resume` path)
  - `dsh-agent-runtime-dock/src/dock.mjs` (subagent-aware routing in `_selectForCreate`, `_resolveResume`, `createFromData`; `_persistLink` extra merge; live handle metadata)
  - `dsh-agent-runtime-dock/src/drivers/opencode/driver.mjs` (`createForSession`, `reattachDetached` setup/meta forwarding)
  - `dsh-agent-runtime-dock/src/link.mjs` (additive extra merge helper; Link v1 schema unchanged)
  - `dsh-agent-runtime-dock/src/management/ui-api.mjs` (subagent origin resolver, lock response, baseline state fields)
  - `dsh-agent-runtime-dock/client.js` (display lock reason / subagent state; no started-session switch UI)
  - `dsh-agent-runtime-dock/src/runtime/transcript-projector.mjs` (recognize the new ignorable diagnostic record type without projecting a conversation message)
- Tests: `test/dock.test.mjs`, `test/link.test.mjs`, `test/opencode-reattach.test.mjs` and related driver tests, `test/management/ui-api.test.mjs`, new plugin preset-rebind tests.
- Docs: `docs/CHANGELOG.md` (entry only; release version decided later), plugin README if behavior is user-visible.
- No Link v1 / Binding v1 version or enum changes; no new dependencies; no started-session driver switching; no external handoff.
