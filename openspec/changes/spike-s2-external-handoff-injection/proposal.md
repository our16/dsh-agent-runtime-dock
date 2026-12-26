## Why

RFC §15 S2 is the go/no-go spike for `DSH→Claude`, `DSH→OpenCode`, and `Claude↔OpenCode` switching. The 1.2 design deliberately does not rely on undocumented native session import APIs:

- The Claude Agent SDK `0.3.358` used by the driver exposes `resume`/`forkSession` per-turn `query()` but no identified history-import API.
- The OpenCode `2.6.7` client exposes `createSession`/`prompt`/`listMessages` but no message-import endpoint.
- D7 accepts at-least-once injection of a serialized handoff text on the first real user turn into a freshly created native session, with `digest` + `pending`/`consumed` recovery, while never recording the handoff text as a DSH user message.

Before Phase 4 can implement handoff injection, S2 must prove with reproducible experiments that:

1. Claude SDK and OpenCode understand the injected history context and execute the next user turn correctly;
2. historical side-effect tool operations are never treated as pending work or re-executed;
3. DSH logs contain only the real user turn (no fabricated messages);
4. failed/interrupted first turns and crashes before `consumed` are retried safely;
5. compaction/digest behavior is deterministic and reproducible;
6. the Claude `canPrepareSession` question is answered (can a native session be prepared/verified without sending a model request?).

This change authorizes only experiment code under `experiments/1.2/s2-external-handoff-injection/`, tests and a report.

## What Changes

- Add experiment cases under `dsh-agent-runtime-dock/experiments/1.2/s2-external-handoff-injection/` that:
  1. build handoff snapshots/packets from shared fixtures using the shared handoff contract (canonical digest, reasoning excluded, tool items historical with status/source driver);
  2. serialize a target packet for Claude and OpenCode with explicit boundaries and strong "historical completed — do not re-execute" wording for side-effect tools;
  3. probe the Claude SDK 0.3.358 and OpenCode 2.6.7 seams for first-turn injection (initial streaming content block before the real user input vs. prompt text prefix) and for zero-turn session preparation;
  4. verify, with local mock/fake transports always and real model calls only when an ephemeral test credential is explicitly provided, that the model uses historical facts, does not re-execute a side-effect historical tool (fake/marker tool with invocation counter), and answers the next task;
  5. simulate first-turn failure and crash-after-send-before-consumed; verify `handoff-state` pending/consumed logic with digest check and at-least-once re-injection without duplicate DSH messages;
  6. verify budget/truncation determinism and that the target responds within budget;
  7. verify the DSH log/transcript contains only the real turn and no handoff text (canary assertions).
- Publish `docs/1.2/spikes/s2-external-handoff-injection-report.md` with case IDs, evidence, `canPrepareSession` finding and go/no-go.

## Capabilities

### New Capabilities

- `runtime-migration-s2-handoff-injection`: evidence that first-turn handoff injection into fresh Claude/OpenCode native sessions is understood, safe for historical side-effect tools, recoverable under at-least-once retry, and leaves DSH logs to real turns only.

### Modified Capabilities

- None.

## Impact

- Future experiment files only:
  - `dsh-agent-runtime-dock/experiments/1.2/s2-external-handoff-injection/run-cases.mjs`
  - `.../serialize-packet-spike.mjs`
  - `.../claude-injection-spike.mjs` (SDK seam + optional real smoke)
  - `.../opencode-injection-spike.mjs` (server/prompt seam + optional real smoke)
  - `.../handoff-state-spike.mjs` (pending/consumed/digest recovery simulation)
  - `.../cases/*.mjs`
  - `.../README.md`
- Report: `docs/1.2/spikes/s2-external-handoff-injection-report.md`.
- Consumes shared harness/contracts from `spike-common-contracts-and-harness`.
- Uses existing workspace Claude Agent SDK (`0.3.358`) and OpenCode CLI/server (`2.6.7`); no new dependencies installed.
- No production `src/` changes, no production sessions/Secrets, no commit/push.
