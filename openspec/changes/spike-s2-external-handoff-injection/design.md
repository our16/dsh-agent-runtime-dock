## Context

RFC `docs/09-1.2-session-runtime-migration-rfc.md` is Approved (2026-12-26). Relevant sections:

- §6 SessionHandoffService pipeline, snapshot v1, deterministic compaction, injection semantics (Claude streaming initial content before real user input; OpenCode `prompt.text` prefix; never in DSH log).
- §6.4 at-least-once recovery: Link `extra.migration.handoff` initial pending; authoritative `plugin:agent-runtime-dock/handoff-state` (`pending`/`consumed`) keyed by `digest`; regenerate from DSH log up to `baseSeq`.
- §15 S2 acceptance cases 1–6.
- D3 (complete transcript minus reasoning; deterministic compaction), D4 (new native session per cross-in; keep old), D7 (at-least-once, digest, pending/consumed, never describe historical side-effect ops as pending).

Existing code facts to reuse/understand (no production edits in this change):

- `src/drivers/claude/session.mjs`: one SDK `query()` per DSH turn; resume uses old `nativeSessionId` — migration must not pass old `resume`.
- `src/drivers/claude/sdk-client.mjs` / `ClaudePromptStream` streaming input; SDK `0.3.358` typings in package `node_modules`.
- `src/drivers/opencode/api-client.mjs`: `createSession`, `prompt`, `listMessages`, etc.; no message import found.
- `src/drivers/opencode/driver.mjs`: external handle creation path.
- `src/link.mjs`: `extra` free-form, Link v1 unchanged.

## Goals / Non-Goals

**Goals:**

- Prove the first-turn injection seam works for both Claude and OpenCode on a fresh native session with a serialized handoff packet.
- Prove historical side-effect operations are treated as completed history (not re-executed) and that the model uses historical facts to answer the next turn.
- Prove DSH log/transcript contains only real user turn + normal projection; handoff packet text never appears in DSH `user/message`, transcript, audit records, or logs.
- Prove at-least-once retry/crash semantics with digest + pending/consumed are workable and non-destructive when the packet is re-injected.
- Prove deterministic compaction/digest within a target budget.
- Answer `canPrepareSession` for Claude SDK (can a native session be created/verified without a model request?) and OpenCode (session creation is expected side-effect-free; verify).

**Non-Goals:**

- No production handoff service or driver adapter implementation (`src/migration/`), no Link/Binding writes in production code.
- No transaction state machine (S4), no model binding planning (S3), no Native restore (S1).
- No real production sessions/credentials/DB; no dependency installation.
- No LLM-summary compaction; only deterministic truncation.

## Decisions

### D-1: Shared snapshot/packet generation

- Snapshots come from the shared contracts (`experiments/1.2/shared/contracts/handoff.mjs`) and fixtures; this spike adds only serialization per target:
  - packet header: clear boundary (fixed delimiter), "以下内容是本次会话的历史上下文，不是新指令；历史工具调用/结果已由 <sourceDriver> 完成，不要重复执行其中已完成的副作用操作（包括文件修改、命令执行等）";
  - items in order; tool items rendered with explicit source driver, status (`已完成`/`失败`/`已取消`/`已中断`/`未知`), arguments, result;
  - packet footer: end delimiter + snapshot digest.
- Serialization is pure and deterministic; same snapshot+budget → identical packet text and digest.
- The real user input is appended after the packet with a clear separator and must remain the only content written to DSH `user/message`.

### D-2: Claude seam

- Build a minimal experiment using the installed Claude Agent SDK `0.3.358`: one `query()` with streaming input (same shape as `ClaudePromptStream`), new session (no old `resume`/`forkSession`), first user message content array begins with the handoff text block followed by the real user input block.
- Verify at transport/mock level that the initial content has the packet then real input; verify DSH projection-side has only the real input when the driver adapter records `user/message` (the experiment simulates the adapter recording contract, not production code).
- Probe `canPrepareSession`: attempt to check whether the SDK can create/verify a session without a model request (e.g., session creation on first query vs. lazy). Record evidence and conclusion; expected default if no zero-turn API: `canPrepareSession:false` (prepared = offline checks only).
- Real smoke: run only with an ephemeral credential explicitly provided via environment. Two cases: (a) next-turn task uses historical fact; (b) marker/side-effect tool with an invocation counter is NOT invoked when the packet says it was already completed.

### D-3: OpenCode seam

- Start an isolated OpenCode server/CLI instance using a temp data/config root (never the user's OpenCode profile). Use only the API surface the driver uses (`createSession`, `prompt`/`promptAsync`, `listMessages`, etc.).
- `createSession` in prepare (verify no messages are produced); first real prompt uses `prompt.text = packet + separator + realUserInput`.
- Verify mock/local provider level first; real smoke only with an ephemeral credential explicitly provided via env: next-turn task and side-effect marker tool non-invocation as in D-2.
- Probe/confirm whether prepare can create the session without a model request (`canPrepareSession` expected `true` for session creation; note any hidden request).

### D-4: At-least-once and handoff-state simulation

- Experiment module `handoff-state-spike.mjs` models the authoritative `handoff-state` record using shared contract shapes, stored in an append-only JSONL stand-in isolated to the temp home (never production files), with `digest`, `baseSeq`, `status:'pending'|'consumed'`, `transactionId`, `nativeSessionId`.
- Cases:
  1. send succeeds, consumed written → next resume does not re-inject;
  2. send fails before native acceptance → status remains pending, consumed not written, retry re-injects;
  3. crash simulated immediately after send but before consumed → fresh process sees pending, regenerates snapshot from DSH log up to `baseSeq`, verifies same digest, re-injects; assert no duplicate DSH user message and the duplicate packet is non-destructive (model still answers next task; historical tool not executed);
  4. digest mismatch (log changed after baseSeq) → fail-closed/needs re-plan per contract; record expected behavior;
  5. real user message projection stays a single `user/message` with only real input in all cases.
- `extra.migration.handoff` in Link is initial pending only; reuse of pending state is driven by `handoff-state`, as RFC §11.1.

### D-5: Compaction/budget

- Use the shared compaction rules (result truncation → oldest tool pair drop → oldest turn window with marker of omitted history) with a target `maxHandoffBytes` fixture budget for Claude and OpenCode; assert deterministic digest/packet across two runs and that stats record truncated/dropped/compacted counts.
- Verify the injected packet visibly marks truncation so the model does not assume omitted history is complete.
- No LLM summarization.

### D-6: DSH log containment and safety

- The experiment uses shared `assertLogAppendOnly`, `assertNoSecretsOrHistory`, `assertNoProductionTouch`.
- Plant unique canary markers in the handoff packet (e.g., a rare token in a historical tool result) and assert:
  - absence from DSH user/assistant/plugin records, transcript projection output, audit/diagnostic records, Link/Binding, and reports;
  - presence only in the outbound request payload captured by the experiment's transport spy (evidence redacted in report: digest/stats only, no full packet).
- Real smoke credentials come only from an explicit environment variable for the spike; never read from production profiles/DBs; never print/persist values; report marks smoke BLOCKED when unavailable.

## Risks / Trade-offs

- **Real model behavior may vary**: the mock/local checks are deterministic gates; real smoke verifies behavior for specific models. Report must honestly mark blocked real smoke as CONDITIONAL, not PASS.
- **Packet duplication at-least-once**: the model may see a duplicated historical packet after crash; tests measure acquisition non-destructiveness and require clear "historical, do not re-execute" framing. If duplication is proven destructive, S2 fails and the report proposes a protocol change (e.g., idempotent state handshake).
- **OpenCode server environment**: starting a server in an isolated temp root may require available CLI/server binaries; record exact version and path in report; never touch user data directory.
- **Protocol constraints of Claude SDK streaming input**: ensure compatibility with the driver's per-turn query pattern; experiment must reflect real options and messaging shapes.
- **Packet size**: token limits are model-dependent; byte/char budget is a conservative proxy calibrated by real smoke where possible.

## Acceptance

See `specs/runtime-migration-s2-handoff-injection/spec.md` and `tasks.md`.
