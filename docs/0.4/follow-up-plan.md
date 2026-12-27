# DSH 0.4 Follow-up Fix & Optimization Plan

> Branch: `feat/dsh-0.4-adaptation`
> Date: 2026-12-27
> Scope: real Desktop 0.4.0-rc.1 regressions found after the initial adaptation commit (`682f044`).

## Tasks

- [x] Centralize steered/injected `user/message` persistence in `ExternalAgentFacade` (mirror native `AgentLoop.step()` claim → append).
- [x] Remove duplicated per-Driver steered `user/message` appends and OpenCode `input.steered` message payload plumbing.
- [x] Keep the DSH 0.4 keyed question-card payload (`wait.callId`) and `ctx.get('userQuestions')` lookup.
- [x] Add unit + real-DSH regressions for steered/injected message visibility and duplicate suppression.
- [x] Run default suite and real DSH 0.4.0-rc.1 suite; clean temporary test install and scratch files.
- [x] Update `docs/0.4/adaptation-report.md` and `docs/CHANGELOG.md` with the fixes, test counts and live verification status.
- [x] After user restarts Desktop, verify queued → steer message appears in the transcript; measure OpenCode switch timing on a fresh blank session.

## Status (2026-12-27)

- Default suite: **458 tests / 274 pass / 184 skipped / 0 fail** (`node --test`).
- Real DSH 0.4.0-rc.1 suite: **458 tests / 454 pass / 4 skipped / 0 fail** (the 4 skips are pi-ai catalog / OpenCode CLI E2E).
- `test/dsh-0.4-adaptation.test.mjs`: **12/12 pass** in both modes.
- Changed tests: `test/dsh-0.4-adaptation.test.mjs` (facade next-step append once), `test/drivers/external-agent-facade-contract.test.mjs` (real-host routing appends `ctx-1`/`steer-1`/`ctx-2` once), `test/drivers/claude-projection.test.mjs` (B5 transcript now shows primary + steered user message).
- Live Desktop confirmation (2026-12-27): queued → steer messages display normally after restart; OpenCode driver switching is noticeably faster (user-reported improvement, still slower than Claude; no exact timing recorded in this pass).

## Problem summary

1. **Queued/steered message invisible in the UI** (deterministic).
   - Host inbox receives the message, converts it to a next-step steer, and the external runtime consumes it; `input.steered` is recorded as a control event, but no DSH `user/message` event is appended.
   - DSH transcript/UI reads `user/message` from the Session log, so the message appears neither queued nor sent.
2. **AskUserQuestion used legacy timeout payload on 0.4**.
   - `ctx.userQuestions` is resolved via `ctx.get('userQuestions')`; for tool-call questions the 0.4 payload should be `wait: { callId }` (no simultaneous `timeoutMs`), with the local timer still enforcing `timeoutMs`.
3. **Consecutive priority-now steers produced a false `CLAUDE_EXECUTION_FAILED`**.
   - The intermediate `error_during_execution` result with `queued_turn_count > 0` and `terminal_reason: 'aborted_streaming'` for a human turn is non-terminal.

## Architecture decision

DSH native `AgentLoop` owns its inbox and, at each step boundary:

```text
inbox.claim() -> agent/inbox/spliced(remove) + agent/inbox/claimed
             -> step/start
             -> session.append('user/message', message, { surfaceOp: 'append' })
```

For external runtimes DSH's official loop is not invoked, so `ExternalAgentFacade` owns the public `Agent` contract/inbox. Each Driver event projection owns native runtime events → DSH Session events. The missing `user/message` was an event-mapper gap, and its correct owner is the facade's next-step delivery/claim point:

```text
runtime.steer/inject(input) acknowledged
  -> inbox.claimById(message.id, turn)
  -> session.append('user/message', message, { surfaceOp: 'append' })
```

Primary turn messages stay in Driver `beginTurn` (where `send` opens the turn). This removes duplicated append/dedupe logic from Claude and OpenCode projections and matches native `AgentLoop` semantics.

## Validation plan

- `node --test` (no external 0.4 host packages): all runnable tests pass, DSH-dependent tests skip cleanly.
- `DSH_NODE_MODULES=D:/project/dsh-0.4-test/node_modules node --test`: full real-host suite passes; update the Claude B5 transcript expectation to include the steered user message.
- `test/dsh-0.4-adaptation.test.mjs`: updated 0.4 regression set passes in both modes.
- Real Desktop: restart to load source changes, verify queued/steer message display and question card, then measure OpenCode switch latency on a fresh blank session.
