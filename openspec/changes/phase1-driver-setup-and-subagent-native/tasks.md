## 1. Baseline and Shared Fixtures

- [ ] 1.1 Add/confirm test fixtures representing 1.1.0 Link v1, Binding v1, native/Claude/OpenCode links, and a legacy subagent with an external Claude/OpenCode link. Files: `dsh-agent-runtime-dock/test-support/fixtures.mjs` (or a new `test-support/phase1-fixtures.mjs`), `dsh-agent-runtime-dock/test/dock.test.mjs`.
- [ ] 1.2 Add a 1.1.0-compatible reader assertion helper (no new fields required; unknown `extra` allowed) to verify new records parse under Link v1/Binding v1 rules. Files: `dsh-agent-runtime-dock/test-support/`, `dsh-agent-runtime-dock/test/link.test.mjs`.
- [ ] 1.3 Record the baseline suite result (347/347 at `1.1.0`) in the implementation report; do not edit production code in this planning round.

## 2. Preset / Setup Preservation on Blank Rebind

- [ ] 2.1 Capture session-creation `setup`/`meta` (in memory only) in the live handle record and pass them to `createFromData` from `rebindBlankSession`. Files: `dsh-agent-runtime-dock/src/plugin.mjs`, `dsh-agent-runtime-dock/src/dock.mjs`.
- [ ] 2.2 Implement header-based `meta` reconstruction and preset mount fallback (`header.agentPreset`, `header.cwd`, `header.origin`, `header.parentSession`, `header.delegationDepth`) for when the original setup is unavailable; fail closed and roll back if the preset cannot be mounted. Files: `dsh-agent-runtime-dock/src/plugin.mjs` (and a small helper module if needed).
- [ ] 2.3 Add tests proving blank rebind preserves a custom preset/persona/tools/model selection (including a custom preset scenario equivalent to `@local/dsh-ai-video-studio-preset`), and that failed preset mounting rolls back to the previous driver without stranding the session. Files: `dsh-agent-runtime-dock/test/plugin-rebind.test.mjs` (new), `dsh-agent-runtime-dock/test/dock.test.mjs`.
- [ ] 2.4 Verify `setup` closures are never persisted into Link, UI config, diagnostics, or logs. Files: tests above; grep/assertion in `test/management/console-ui.test.mjs` if diagnostics expose records.

## 3. OpenCode Setup / Meta Forwarding

- [ ] 3.1 Forward `setup` and `meta` in `createForSession` and `reattachDetached` via `createExternalAgentHandle`, matching Claude driver behavior. Files: `dsh-agent-runtime-dock/src/drivers/opencode/driver.mjs`.
- [ ] 3.2 Add tests for create-with-setup, reattach-with-setup, and setup commit invocation; verify no behavior change when setup is absent. Files: `dsh-agent-runtime-dock/test/opencode-reattach.test.mjs` or `dsh-agent-runtime-dock/test/drivers/opencode/*.test.mjs` (existing driver test files).
- [ ] 3.3 Regression: blank rebind to OpenCode mounts the preset and retains projection behavior. Files: `dsh-agent-runtime-dock/test/opencode-reattach.test.mjs`.

## 4. Subagent Native Routing (All Entry Points)

- [ ] 4.1 Implement a single `isSubagent` predicate and native-driver resolution using `meta.origin`, `data.header.origin`, persisted `session.header.origin`, and `link.extra.origin` fallback. Files: `dsh-agent-runtime-dock/src/dock.mjs` (helper can live in `src/route-policy.mjs` only if reused; otherwise keep local).
- [ ] 4.2 Force Native in `createAgent` (subagent create), `createFromData` (`create` and `restore`), `resume`, blank rebind, and any UI-driven path; ignore default driver/session selection and external persisted links for subagent routing. Files: `dsh-agent-runtime-dock/src/dock.mjs`, `dsh-agent-runtime-dock/src/plugin.mjs`.
- [ ] 4.3 Preserve the caller's original `setup`/`meta` when routing a subagent create to Native; do not add or drop subagent metadata. Files: `dsh-agent-runtime-dock/src/dock.mjs`.
- [ ] 4.4 Add tests: subagent create routed to native even when default driver is Claude/OpenCode; subagent restore/resume routed to native; no external native session is created; non-subagent routing is unchanged. Files: `dsh-agent-runtime-dock/test/dock.test.mjs`.

## 5. Legacy External-Link Subagent Fallback

- [ ] 5.1 On subagent restore/resume with an external latest link: ignore the external link for routing, restore on Native from the DSH log, then append a new Native Link (`bindingMode:'resumed'`, `nativeSessionId = sessionId`, `extra.recoveredFrom`) and keep old records intact. Files: `dsh-agent-runtime-dock/src/dock.mjs`, `dsh-agent-runtime-dock/src/plugin.mjs`, `dsh-agent-runtime-dock/src/link.mjs`.
- [ ] 5.2 Append `plugin:agent-runtime-dock/subagent-recovery` (`ignorable:true`, non-sensitive fields only) and ensure the transcript/activity projector ignores it (no fabricated user/assistant message). Files: `dsh-agent-runtime-dock/src/dock.mjs`, `dsh-agent-runtime-dock/src/runtime/transcript-projector.mjs`, `dsh-agent-runtime-dock/test/runtime/transcript-projector.test.mjs` (or existing projector test).
- [ ] 5.3 Tests: legacy Claude-linked and OpenCode-linked subagent fallback restores Native, new Native link is latest, old link/binding readable as history, diagnostics record exists, no external runtime touched, restore failure returns `DRIVER_RESUME_FAILED` and does not route external. Files: `dsh-agent-runtime-dock/test/dock.test.mjs`, `dsh-agent-runtime-dock/test/plugin-rebind.test.mjs`.
- [ ] 5.4 Verify subsequent resumes of the recovered subagent stay on Native and do not re-append duplicate recovery records. Files: same tests.

## 6. Link Extra Metadata Merge

- [ ] 6.1 Add additive extra merge so Dock metadata (`origin`, `parentSession`, `agentPreset`) and driver-owned extra fields coexist; no Link v1 schema/enum change. Files: `dsh-agent-runtime-dock/src/link.mjs`, `dsh-agent-runtime-dock/src/dock.mjs`.
- [ ] 6.2 Tests: OpenCode extra fields (`driverId`, `runtimeId`, `projectDirectory`) and Claude extra fields survive merge; Dock metadata present when header supplies it; 1.1.0 compat assertion passes; no secrets in extra. Files: `dsh-agent-runtime-dock/test/link.test.mjs`, `dsh-agent-runtime-dock/test/dock.test.mjs`.

## 7. UI / API Subagent Lock and Baseline State

- [ ] 7.1 Add origin lookup hook (live header and persisted header path) from plugin to UI API; `buildUiState` reports `origin`, `canSwitch`, `lockReason`, and for subagents `locked:true` / `effectiveDriver = nativeDriverId`. Files: `dsh-agent-runtime-dock/src/management/ui-api.mjs`, `dsh-agent-runtime-dock/src/plugin.mjs`, `dsh-agent-runtime-dock/client.js`.
- [ ] 7.2 Reject `setUiSessionDriver` / rebind for subagents with `SUBAGENT_DRIVER_LOCKED` (409) before any mutation; clearing selection must not unlock or re-route a subagent. Files: `dsh-agent-runtime-dock/src/management/ui-api.mjs`.
- [ ] 7.3 Keep started non-subagent sessions locked in Phase 1 (no migration UI/API). If preview/switch endpoints are not introduced in Phase 1, do not add them here. Files: `dsh-agent-runtime-dock/src/management/ui-api.mjs`, `dsh-agent-runtime-dock/client.js`.
- [ ] 7.4 Tests: subagent chip locked with reason; `POST session-driver` returns 409 `SUBAGENT_DRIVER_LOCKED` for subagent (including bound/blank variations); blank non-subagent rebind still works; started non-subagent remains locked; response state includes new fields without breaking existing fields. Files: `dsh-agent-runtime-dock/test/management/ui-api.test.mjs`, `dsh-agent-runtime-dock/test/management/client.test.mjs` (if present).

## 8. 1.1.0 Compatibility Regression and Docs

- [ ] 8.1 Run/extend regression for reading 1.1.0 sessions/links/bindings in 1.2 runtime: native, Claude, OpenCode, subagent external link; ensure no required migration and no enum/schema break. Files: `dsh-agent-runtime-dock/test/dock.test.mjs`, `dsh-agent-runtime-dock/test/link.test.mjs`, `dsh-agent-runtime-dock/test/management/ui-api.test.mjs`.
- [ ] 8.2 Verify full suite passes (baseline 347/347 plus new tests) and run a real DSH Desktop/CLI preset-preservation smoke using an isolated temporary `DSH_HOME` (no production sessions/secrets). Report evidence in implementation summary.
- [ ] 8.3 Update `docs/CHANGELOG.md` (entry only; version decided by release plan, do not publish), and plugin README only if user-visible behavior changes. Files: `docs/CHANGELOG.md`, `dsh-agent-runtime-dock/README.md` / `README.en.md` if needed.
- [ ] 8.4 Do not commit/push/release unless explicitly instructed; `.tgz` artifacts must remain untracked/ignored.

## Acceptance Gate (Phase 1 Complete)

- [ ] A1 Blank rebind preserves preset/persona/tools/model selection; failed preset mount rolls back.
- [ ] A2 OpenCode create/reattach forwards setup/meta and matches Claude behavior.
- [ ] A3 All subagent entry points route Native; no external subagent runtime is created.
- [ ] A4 Legacy external-link subagents restore Native with new Native link, preserved old records, and diagnostics record; no fabricated conversation message.
- [ ] A5 Link extras merge additively and remain valid Link v1 for 1.1.0 readers.
- [ ] A6 UI/API subagent lock works; started non-subagent sessions remain locked.
- [ ] A7 Full automated suite and 1.1.0 compatibility regression pass.
