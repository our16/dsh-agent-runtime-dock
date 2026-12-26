## Context

`dsh-agent-runtime-dock@1.1.0` is the released baseline. The Dock owns the single `ctx.agents` factory and routes each session to a driver.

- `rebindBlankSession` (`src/plugin.mjs`) disposes the live handle, reopens `sessionData` in write mode, then calls `ctx.agents.createFromData(data, { mode: 'create', agentOptions })` with no `setup` and no `meta`. The official factory therefore does not mount the DSH Agent preset (persona, tools, `installModelSelection`, custom presets).
- The Claude driver forwards `setup` on create/restore/resume; the OpenCode driver calls `createExternalAgentHandle` without `setup` in `createForSession` and `reattachDetached`.
- `_selectForCreate`, `_resolveResume`, and `createFromData` in `src/dock.mjs` do not inspect subagent origin. Subagent create passes `meta.origin:'subagent'`, `parentSession`, and `delegationDepth`; cold resume has no meta, but the persisted `session.header` keeps `origin`, `parentSession`, and `agentPreset`.
- `buildDriverLink` currently takes `input.extra` or `driverLink.extra` (one replaces the other); driver-owned extra fields can include OpenCode's `driverId`/`runtimeId`/`projectDirectory` and Claude's model binding/native session fields.
- `buildUiState` computes `locked = binding !== null && !blank`; `setUiSessionDriver` only requires a `rebind` hook for bound sessions. There is no subagent check.

Related RFC: `docs/09-1.2-session-runtime-migration-rfc.md` §5 (subagent hard rule), §11 (Link compatibility), §12 (UI state), §16 Phase 1.

## Goals / Non-Goals

**Goals:**

- Blank-session rebind preserves the exact DSH Agent preset composition (persona, tools, model selection, custom presets) that the original live agent had.
- OpenCode create/reattach behave like Claude with respect to `setup`/`meta`.
- Every routing entry point applies one subagent predicate and forces the Native driver.
- Legacy subagents with a persisted external link are restored on Native, with append-only recovery records and no fabricated conversation messages.
- Link extras are merged additively while remaining valid Link v1 records readable by 1.1.0.
- Subagent sessions are locked in UI/API with a clear error; started non-subagent sessions remain locked until a later change explicitly enables migration.
- Existing 1.1.0 sessions, links, bindings, and resume flows keep working.

**Non-Goals:**

- No `RuntimeSwitchTransaction`, transaction records, recovery state machine, or handoff service (Phase 2+).
- No switching of started non-subagent sessions, no UI preview/confirm switch flow.
- No external handoff (Claude/OpenCode first-turn injection).
- No schema version bump, new `bindingMode` values, or new model-binding semantics.
- No deletion of old external native sessions, links, or bindings.
- No change to DSH's own `agent-preset/locked` behavior.

## Decisions

### D-1: Preserve the original `setup` and `meta` across blank rebind

- The Dock records the session-creation `setup` and `meta` (non-serializable closures kept in memory only) in the live handle record created by `createAgent`/`resume`/`createFromData`.
- `rebindBlankSession` passes the recorded `setup` and `meta` to `ctx.agents.createFromData(data, { mode:'create', agentOptions, setup, meta })`.
- When the recorded values are unavailable (e.g., handle created through a path that did not capture them), reconstruct `meta` from `session.header` (`cwd`, `agentPreset`, `parentSession`, `origin`, `delegationDepth`) and build a `setup` that mounts the recorded `agentPreset` through the same DSH preset composition path used for session creation. If the session has a preset that cannot be mounted, the rebind fails closed and attempts to restore the previous driver; it never silently creates an agent without its preset.
- `setup` closures are reused only for the same session; they are never persisted, serialized into Link/diagnostics, or shared across sessions.

### D-2: Forward `setup`/`meta` in OpenCode

- `createForSession` and `reattachDetached` pass `setup` and `meta` into `createExternalAgentHandle`, exactly as the Claude driver already does.
- Reattach uses the setup captured for the existing live session context; if the context does not have it, reattachment behaves as today rather than inventing a new composition.

### D-3: One subagent predicate and force-native route

- Add a single `isSubagent` predicate used by `_selectForCreate`, `_resolveResume`, `createFromData`, blank rebind, and UI/API hooks.
- Origin sources, in order: `options.meta?.origin`, `data.header?.origin`, persisted `session.header?.origin`; `link.extra?.origin === 'subagent'` is a secondary persisted hint for old sessions. `header.origin === 'subagent'` is authoritative for cold resume.
- For a subagent, effective driver is always the configured native driver id (`config.nativeDriverId ?? config.native?.driverId ?? 'native'`). Ignore defaultDriver, sessionDrivers, model binding driver affinity, and persisted external links for routing.
- `createAgent` for a subagent passes the original `setup`/`meta` through to the native driver unchanged.
- This is a routing-layer rule; UI locking is not a security boundary.

### D-4: Legacy external-link subagent fallback

- If a subagent's latest persisted link has a non-native `driverId`, the Dock ignores it for routing, selects Native, and restores from the DSH event log (`sessionData.open` + native restore path or resume equivalent).
- On successful restore, append a new Native Link with `bindingMode:'resumed'`, `nativeSessionId = sessionId`, and `extra.recoveredFrom = { driverId, linkDigest }` (no secrets). The old link and model-binding records remain in the log as history; no record is rewritten or removed.
- Append `plugin:agent-runtime-dock/subagent-recovery` (`ignorable:true`) with `{ sessionId, previousDriverId, reason:'origin-subagent', recoveredAt }` for Diagnostics. It must not create surface events or transcript items.
- If Native restore fails, return the normal Native resume failure (`DRIVER_RESUME_FAILED`); do not fall back to the external driver.

### D-5: Additive Link extra merge

- `buildDriverLink` keeps Link v1 fields and enum values unchanged. Add a merge helper: start from `driverLink.extra` (driver-owned), then merge Dock-owned namespaced metadata (`origin`, `parentSession`, `agentPreset`) only when defined. Explicit top-level `input.extra` keys are merged last, but the Dock must not overwrite existing driver-owned keys; on conflict, keep the driver value and put Dock recovery metadata under its own namespace (`migration`, `recoveredFrom`, `dock`).
- Extra values must be JSON-safe and non-sensitive (no setup closures, no Secret, no session content).
- 1.1.0 `assertDriverLink` must accept the merged result; verify with the 1.1.0-compatible fixture reader.

### D-6: UI/API subagent lock and baseline state fields

- `buildUiState` gains `origin: 'user'|'subagent'|'unknown'`, `canSwitch`, and `lockReason: null|'running'|'pending_interaction'|'subagent'|'switching'|'recovery_required'`.
- Phase 1: `canSwitch` is `true` only for blank non-subagent sessions (existing behavior); started non-subagent sessions keep `locked:true` and `lockReason:null` (legacy blank-only gate) until a later change enables migration. Subagent sessions always report `locked:true`, `lockReason:'subagent'`, and `effectiveDriver` equal to the native driver id.
- `setUiSessionDriver`/rebind rejects subagent sessions with `SUBAGENT_DRIVER_LOCKED` (HTTP 409) before mutating selections, disposing an agent, or touching links. Clearing a selection also must not route a subagent away from Native.
- The plugin must supply a subagent-origin lookup to the UI API (live header lookup and persisted header lookup for sessions without a live agent). If origin cannot be determined and the latest link has `extra.origin:'subagent'`, treat it as a subagent.

### D-7: 1.1.0 compatibility

- No Link v1 / Binding v1 version, required field, or enum change.
- New plugin record types are `ignorable:true`, JSON-safe, and omitted from transcript/activity reconstruction.
- Old session fixtures (native, Claude, OpenCode, subagent with external link) must resume/restore without migration.
- Blank rebind tests verify the preset outcome on the real DSH composition path, not just a stub call count.

## Risks / Trade-offs

- **Setup closure reuse across rebind**: a `setup` closure may capture state from the original creation context. Reusing it is the preferred path because it exactly reproduces the preset; tests must cover persona/tools/model selection/custom preset, and the header-based reconstruction fallback is required for contexts where the closure is unavailable. If neither can mount the preset, fail closed and roll back.
- **Legacy external subagent state**: the external runtime may have private state not projected into DSH; fallback Native sees only the DSH log (per RFC P1). This is accepted and documented.
- **Header metadata missing on very old sessions**: if both header origin and link extra origin are absent, routing falls back to existing behavior; such sessions cannot be identified as subagents. Tests cover all known 0.3.0-rc.5 subagent headers.
- **Extra merge collision**: driver-owned extra keys must not be overwritten; namespace Dock fields and add a regression test for OpenCode/Claude extra shapes.
- **Temporary Phase 1 state shape**: `canSwitch`/`lockReason` fields are introduced now but started-session switching stays disabled; UI must not present a switch action for those sessions until Phase 2/4.

## Dependency / Delivery Notes

- Implementation order: fixtures and predicate → setup/rebind → OpenCode forwarding → Dock routing/fallback → link extra merge → UI lock → regression.
- Phase 1 is independent of S1–S4 spikes but should land before any migration infrastructure. It is a prerequisite for Phase 2 entry (see `docs/1.2/execution-plan.md`).
- This OpenSpec change authorizes implementation in a later round only; the current round is design/planning only.
