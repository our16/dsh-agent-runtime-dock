## 1. Setup and Shared Inputs

- [ ] 1.1 Read RFC §6, §15 S2, D3/D4/D7 and record the S2 matrix (seams, cases, safety) in the experiment README. Files: `dsh-agent-runtime-dock/experiments/1.2/s2-external-handoff-injection/README.md`.
- [ ] 1.2 Consume shared harness/contracts: isolated DSH_HOME, handoff snapshot contract/digest/compaction, fixtures, assertions (`spike-common-contracts-and-harness` tasks 1.1, 2.1, 3.1, 5.1).
- [ ] 1.3 Record environment: Claude Agent SDK version `0.3.358` resolution path, OpenCode CLI/server version `2.6.7`, without secrets. Files: `run-cases.mjs`, README.

## 2. Serialization and Packet Framing

- [ ] 2.1 Implement `serializePacketForTarget(snapshot, { driverId, maxBytes })` producing a deterministic packet with clear start/end delimiters, historical-context framing, historical tool status/source-driver wording for side-effect operations, and snapshot digest. Files: `experiments/1.2/s2-external-handoff-injection/serialize-packet-spike.mjs`.
- [ ] 2.2 Test packet properties: same snapshot+budget → identical text and digest; source driver/status rendered for tool items; explicit "do not re-execute completed side-effect operations" wording present; truncation markers visible; digest extracted from footer. Files: `cases/serialize-cases.mjs`.
- [ ] 2.3 Test compaction budgets (none, single result truncate, tool-pair drop, oldest turn window) through shared compaction contract; assert deterministic digest/packet and recorded stats. Files: `cases/compaction-cases.mjs`.

## 3. Claude SDK Seam and Injection

- [ ] 3.1 Probe the installed Claude Agent SDK `0.3.358` for zero-turn session preparation (`canPrepareSession` investigation) and first-turn streaming content options; record evidence. Files: `experiments/1.2/s2-external-handoff-injection/claude-injection-spike.mjs`, report.
- [ ] 3.2 Implement a transport-level experiment with streaming input: fresh session (no old `resume`), first user content = packet block + real input block; capture outbound payload and verify order/content structure. Files: same.
- [ ] 3.3 Simulate DSH projection contract for the turn: append only real `user/message` (real input) and normal turn events; assert packet text is absent from the projected DSH log/transcript (shared canary check). Files: `cases/injection-cases.mjs`.
- [ ] 3.4 Real smoke (only with ephemeral credential provided via environment; else mark BLOCKED): (a) next-turn task references a historical fact; (b) marker side-effect tool with invocation counter is not invoked when packet marks it completed. Files: `cases/real-smoke-claude.mjs`.

## 4. OpenCode Seam and Injection

- [ ] 4.1 Start/connect to an isolated OpenCode `2.6.7` instance with a temp data/config root; verify `createSession` does not emit messages/model requests; record seam evidence and `canPrepareSession`. Files: `experiments/1.2/s2-external-handoff-injection/opencode-injection-spike.mjs`.
- [ ] 4.2 First real prompt injection: `prompt.text = packet + separator + realUserInput` on a freshly created session; capture outbound payload (transport mock/local provider) and verify structure. Files: same, `cases/injection-cases.mjs`.
- [ ] 4.3 Simulate DSH projection contract: append only real `user/message` + normal turn events; assert packet text absent from DSH log/transcript. Files: same.
- [ ] 4.4 Real smoke (only with ephemeral credential via env; else BLOCKED): next-turn historical fact use; marker side-effect tool non-invocation. Files: `cases/real-smoke-opencode.mjs`.

## 5. At-Least-Once, Pending/Consumed and Crash Recovery

- [ ] 5.1 Implement append-only temp `handoff-state` stand-in (`digest`, `baseSeq`, `status`, `transactionId`, `nativeSessionId`) isolated to temp home. Files: `experiments/1.2/s2-external-handoff-injection/handoff-state-spike.mjs`.
- [ ] 5.2 Case: send succeeds → consumed; next resume does not re-inject. Files: `cases/retry-cases.mjs`.
- [ ] 5.3 Case: send fails before native acceptance → pending; consumed not written; retry re-injects using regenerated snapshot; digest equal. Files: same.
- [ ] 5.4 Case: crash after native acceptance, before consumed → fresh process reads pending, regenerates same digest from DSH log, re-injects; assert non-destructive duplicate (model answers, historical tool not executed, single DSH user/message with real input only). Use shared crash runner. Files: same.
- [ ] 5.5 Case: digest mismatch (history changed) → fail-closed/re-plan path recorded per contract. Files: same.
- [ ] 5.6 Verify Link `extra.migration.handoff` initial pending convention is consistent with `handoff-state` authority in contract fixtures. Files: same.

## 6. Safety, Reproduction and Report

- [ ] 6.1 Run shared safety assertions across all S2 cases: isolated env, no production path touch, canary history/packet markers absent from all DSH logs/transcript/records/report, no Secret in logs/errors. Files: `run-cases.mjs`.
- [ ] 6.2 Provide one command to reproduce all S2 cases and print machine-readable pass/fail/blocked summary. Files: `run-cases.mjs`, README.
- [ ] 6.3 Write `docs/1.2/spikes/s2-external-handoff-injection-report.md` per `docs/1.2/spikes/README.md`: environment, case IDs/results, evidence, `canPrepareSession` findings for Claude/OpenCode, blocked smoke items, limitations, go/no-go.
- [ ] 6.4 Gate check against RFC §15 S2 cases 1–4 fully pass and case 5 pass, case 6 answered with evidence; report marks S2 PASS/CONDITIONAL/FAIL. Do not start Phase 4 without PASS (or accepted conditional scope).

## Acceptance Gate (S2 Pass)

- [ ] S2-A1 Packet serialization/compaction deterministic; historical side-effect tools explicitly framed as completed, never pending; digest embedded.
- [ ] S2-A2 Claude and OpenCode first-turn injection seams work on fresh native sessions; outbound payload structure verified; DSH log/transcript contains only real user input (no packet text).
- [ ] S2-A3 At-least-once pending/consumed with digest recovery works; retry and post-send crash re-injection are non-destructive; no duplicate DSH messages.
- [ ] S2-A4 Real model smoke (credential available) shows historical fact usage and non-re-execution of completed side-effect marker tool; if credential unavailable, marked BLOCKED honestly (gate CONDITIONAL, not PASS).
- [ ] S2-A5 Budget/truncation verified and reproducible; target responds within budget.
- [ ] S2-A6 `canPrepareSession` answered for Claude and OpenCode with evidence.
- [ ] S2-A7 Safety assertions pass; report published with reproducible command and GO/NO-GO/CONDITIONAL.
