# DSH 0.4.0-rc.1 Adaptation Report

> Branch: `feat/dsh-0.4-adaptation`
> Scope: `dsh-agent-runtime-dock` supports DSH `>=0.4.0-rc.1 <0.5.0-0` (DSH 0.3 is no longer supported).
> Internal Driver contract (`createAgent` / `resume` / `createFromData` / `dispose`) is unchanged; changes are confined to the DSH host boundary.

## Summary of changes

- **Host version gate**: `DSH_COMPAT_RANGE` / `DSH_TESTED_VERSIONS` / `package.json` peerDependencies / Native Driver manifest now target `0.4.0-rc.1`.
- **Factory Capture** (`src/capture.mjs`): `DELEGATED_AGENTS_METHODS` drops `register` (removed in 0.4; `enter` + `announce` remain); factory validation requires `start(ownerCtx, request)` instead of the three legacy methods. The capture mechanism itself (`isolate('agentLoop').extend({ agents: facade })` + `ctx.effect(() => ctx.agents.setFactory(factory))`) is unchanged and verified against 0.4 source.
- **Dock host adapter** (`src/dock.mjs#start`): maps 0.4 `AgentStartRequest` (`kind: 'create' | 'resume' | 'data'`) to the internal driver methods. `resume` maps `request.sessionId` → `resumeSessionId`; `data` always maps to `mode: 'create'`; malformed requests fail closed and `SessionData` is closed on handover failure.
- **Native Driver** (`src/native-driver.mjs`): wraps the captured official factory through `factory.start` requests; `createFromData(mode:'restore')` is rejected fail-closed because 0.4 restores persisted sessions via `ctx.agents.resume()`.
- **External Agent Facade** (`src/runtime/external-agent-facade.mjs`): implements 0.4 `Agent.wake()` with `AgentLoop.wake()` semantics (empty/disposed no-op; latches behind maintenance/aborted activity; drives pending inbox when idle).
- **Plugin** (`src/plugin.mjs`): blank-session rebind calls `ctx.agents.createFromData(data, { agentOptions, setup })` without the removed `mode` option.
- **Tests / support**: real-DSH fixtures resolve DSH 0.4 packages from `DSH_NODE_MODULES` and skip cleanly when only 0.3 is present; L1-04 restore now goes through `ctx.agents.resume` and asserts 0.4 rejects legacy `mode:'restore'`; version-gate and UI support-range tests updated; new `test/dsh-0.4-adaptation.test.mjs` covers capture surface, `Dock.start`, Native `factory.start`, and `wake()`.
- **Compatibility canary** (`experiments/m1-compat/check.mjs`): updated to 0.4 invariants (`start`, no `register`, `enter/announce`) and supports `DSH_SOURCE_PACKAGES`.
- **Docs**: README/AGENTS/active protocol docs and CHANGELOG updated to 0.4.0-rc.1.

## Verification

Environment: Node v25.1.0 (local), DSH 0.4.0-rc.1 packages installed from npm into `D:\project\dsh-0.4-test\node_modules` (`DSH_NODE_MODULES` used for the real-host suite). Verified on 2026-12-27. The temporary install directory was removed after verification; reinstall the 0.4.0-rc.1 packages (or point `DSH_NODE_MODULES` at a 0.4.0-rc.1 install) before rerunning the real-host suite.

- `node --test` (default, no external 0.4 host packages): **458 tests / 274 pass / 184 skipped / 0 fail** (DSH-dependent tests skip cleanly).
- `DSH_NODE_MODULES=D:/project/dsh-0.4-test/node_modules node --test`: **458 tests / 454 pass / 4 skipped / 0 fail**. The 4 skipped tests require the `@earendil-works/pi-ai` catalog / OpenCode CLI E2E environment:
  - `1.5.0 E2E: opencode-go/deepseek-v4.1-flash rebinds to Claude via the Go Anthropic gateway and completes a turn`
  - `1.5.0 E2E: blank opencode-go session round-trips claude -> native and native model selection updates`
  - `E2E O11: blank session on opencode-go/deepseek-v4.1-flash@medium rebinds to OpenCode via UI API and sends reasoning_effort=medium`
  - `E2E O11: rebind to Claude fails closed for a custom non-Go endpoint, reports the rollback and restores a working native session`
- `test/dsh-0.4-adaptation.test.mjs` (both modes): **12 tests / 12 pass / 0 skipped / 0 fail**.
- Compatibility canary against DSH 0.4.0-rc.1: `[SUPPORTED]` for both the installed target packages and the source tree — `dsh-agent-loop:implements-start`, `dsh-agent:factory-start`, `enter/announce`, `appendPluginRecord`, `createUserMessage`, etc. (historical 0.3 source tree reports `[UNSUPPORTED]`, as expected).
- `npm pack --dry-run` succeeds (package `dsh-agent-runtime-dock-2.0.0.tgz` dry-run).

## Live 0.4 Desktop regression fixes (2026-12-27)

Real DSH Desktop 0.4.0-rc.1 testing (Claude / OpenCode new sessions, blank-session switching, AskUserQuestion and queued steering) surfaced three issues fixed after the first verification pass:

- **AskUserQuestion failed with `cannot get property "userQuestions" without inject`**: the shared `createQuestionBridge` read `ctx.userQuestions` through the Cordis proxy while `userQuestions` is not in the plugin's inject list (the facade scope cannot resolve it directly). It now resolves the service through the unchecked `ctx.get('userQuestions')` accessor with a guarded direct-property fallback; `OpenCodeQuestionBridge._service()` uses the same lookup. The 0.4 keyed question payload uses `wait: { callId }` (without a simultaneous `timeoutMs`, which the Host union rejects) so the Client card binds to the tool call; the local timer still enforces `timeoutMs` via the abort signal.
- **False `CLAUDE_EXECUTION_FAILED` after consecutive priority-now steers**: when a second steer arrived while Claude Code was between the aborted stream and the queued human prompt, the SDK emitted an intermediate `result` with `subtype: 'error_during_execution'`, `is_error: true`, `queued_turn_count: 1`, `terminal_reason: 'aborted_streaming'`, `origin: { kind: 'human' }` and `errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"]`. `isClaudeNonTerminalResult` now treats this queued human-turn error result as non-terminal (keeping the query and DSH turn open) while terminal error results still fail the turn. New regressions: pure classification test and a real-DSH `B2 steer: consecutive priority-now pushes...` case in `test/drivers/claude-nonterminal-results.test.mjs`.
- **Queued/steered message missing from the chat transcript**: the host delivered the message to the external runtime and `input.steered` was recorded as a plugin control event, but no DSH `user/message` was appended, so the UI showed the message neither queued nor sent. DSH native `AgentLoop.step()` appends each claimed next-step message as `user/message` with `surfaceOp: 'append'`; `ExternalAgentFacade._deliverOne()` now does the same after `inbox.claimById` succeeds (primary turn messages remain owned by each Driver's `beginTurn`). This replaces the earlier per-Driver steered-message append/dedupe and removes the extra OpenCode `input.steered` message payload. Regressions cover the facade once-only append in `test/dsh-0.4-adaptation.test.mjs`, the real-host facade routing sequence in `test/drivers/external-agent-facade-contract.test.mjs`, and the Claude B5 transcript now contains both primary and steered user messages. See [`follow-up-plan.md`](./follow-up-plan.md).

Observed on the live host: default Native driver works, Claude and OpenCode new sessions work, blank-session driver switching works (DSH/Claude switching is effectively instant; OpenCode's first switch still waits for embedded host creation/runtime detection and is noticeably slower). After the final Desktop restart, queued → steer message display was confirmed working, and OpenCode switching was reported noticeably faster than before while still slower than Claude; no exact timing was recorded in this pass.

## Known follow-ups for the real 0.4 Desktop/Profile

- **Client projection-store guard** (`client.js`): 0.4 changed `SessionManager.handleSessionRemoved` to `discardRemovedProjections()` (clear in place for resident sessions, delete otherwise). The feature-detected guard still installs, but the real Web/Desktop blank-session driver switch and model picker refresh must be verified after upgrading; if 0.4's native behavior fixes the stale projection, the internal patch can be removed.
- Real Desktop app.asar smoke for native/Claude/OpenCode create/resume, approval/question pause states, host tool bridge, and queued-message resume (`agent.wake()`).
- Historical 0.3 experiment runners under `experiments/` (e.g. `m1-a`, `1.2/s1-native-history-restore`) still reflect the 0.3 host/restore shape and are not migrated in this change.
