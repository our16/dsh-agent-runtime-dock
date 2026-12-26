## Context

RFC `docs/09-1.2-session-runtime-migration-rfc.md` is Approved (2026-12-26). Relevant sections:

- §8.1 prerequisites/mutex, §8.2 transaction record, §8.3 state machine, §8.4 commit point and append ordering, §8.5 prepare/commit/rollback sequence, §8.6 recovery reconciliation table, §8.7 idempotency/concurrency/cancel.
- §11 persistence and 1.1.0 compatibility matrix; D9 fail-closed incomplete transaction downgrade.
- §15 S4 fault injection points and acceptance 1–7.
- Existing code: `src/plugin.mjs` (`rebindBlankSession` best-effort rollback), `src/dock.mjs` (link persistence via `appendPluginRecord`), `src/link.mjs` (`assertDriverLink`), `src/management/model-binding.mjs` (latest-binding-wins, switched enum), `src/runtime/transcript-projector.mjs` (ignorable plugin records).
- Existing real-DSH test host: `test-support/dsh.mjs`, `test-support/l1-host.mjs`, `src/capture.mjs`.

## Goals / Non-Goals

**Goals:**

- Prove the full RFC §8 state machine and recovery table on a real DSH SessionData/AgentRegistry lifecycle under isolated temp `DSH_HOME`, not only in-memory fakes.
- Demonstrate every fault point in both `throw` (ordinary failure) and `exit` (process death) modes using the shared crash runner, with fresh-process recovery.
- Prove effective Link/Binding/Driver is unique and deterministic after every fault; old state intact before commit point; forward completion after commit point; fail-closed isolation if source restore or forward completion fails.
- Prove gating and concurrency safety: per-session lock, idle recheck, CAS on baseSeq/source digest, no double-turn delivery, requestId idempotency, cancel rules.
- Prove D9: 1.1.0 readers see old state or fail-closed in every crash window, never a silent wrong driver; completed 1.2 state is readable by 1.1.0 rules.
- Produce the fault-injection matrix and a clear GO/NO-GO report.

**Non-Goals:**

- No production transaction/orchestrator/gate/recovery code (`src/migration/`).
- No handoff snapshot/injection implementation (S1/S2), no production model compatibility resolver (S3); model binding is represented at draft/append contract level.
- No real Claude/OpenCode/DSH turn execution in transaction cases; fake controllable driver handles are attached to the real DSH lifecycle.
- No production sessions/Secrets, no dependency installation.

## Decisions

### D-1: Real DSH lifecycle, controllable driver handles

- Experiment host (modeled on `test-support/l1-host.mjs`) creates a real DSH `Context` with `PersistedSessionDataService`/JSONL persistence, `SessionStore`, `AgentRegistry`, projection registry and `LlmRuntime` under an isolated temp `DSH_HOME`.
- Source and target "driver handles" are lightweight experiment agents registered in the real `AgentRegistry`, owning real `SessionData` write access and emitting only normal DSH records when deliberately told. They record whether any turn was delivered and expose `dispose()`/restore behavior controls for failure scenarios.
- Durable records (`plugin:agent-driver/session-link`, `plugin:agent-runtime-dock/model-binding`, `plugin:agent-runtime-dock/runtime-switch`, `plugin:agent-runtime-dock/handoff-state`) are appended through the same session-log write path shapes used by the plugin (`appendPluginRecord` equivalent), so append ordering and crash timing are realistic.
- The experiment verifies the real DSH AgentRegistry/session lifecycle behavior on `dispose()` and `SessionData` open/close; no in-memory shortcut is accepted as evidence for lifecycle-dependent assertions.

### D-2: Transaction prototype mirrors RFC §8 exactly

- Record type `plugin:agent-runtime-dock/runtime-switch`; statuses `preparing` in memory only, `prepared`, `committing`, `committed`, `rolling_back`, `rolled_back`, `failed` persisted as self-contained latest snapshots keyed by `transactionId`.
- Allowed transitions per RFC §8.3 table; invalid transitions fail the experiment.
- Commit point = target `session-link` append. Ordering:
  1. append `committing` WAL
  2. dispose old handle
  3. open SessionData(write), create/publish target handle (no formal Link/Binding yet)
  4. verify target ready
  5. append target Link (commit point)
  6. append target Binding (`switched`) — or skip metadata per D5
  7. append `committed`
  8. update in-memory route / release gate
- Prepare never changes effective Link/Binding and does not stop the old handle; on prepare failure, dispose any target prepared resource and append terminal `rolled_back`/diagnostic if a `prepared` record was already written.
- Rollback before commit point: append `rolling_back`, best-effort clean target, restore source from old Link/Binding on reopened SessionData, append `rolled_back` or `failed(recoveryRequired)`.
- After commit point: forward-complete Binding (from WAL draft) and `committed`; old-resource cleanup failure is diagnostic only.

### D-3: Pure recovery decision helper (shared contract) + recovery driver

- Use shared `experiments/1.2/shared/contracts/transaction.mjs` recovery helper implementing RFC §8.6 rows:
  - no txn / latest terminal → `noop`
  - latest `prepared` → `rollback`/cleanup terminal (old state effective)
  - `committing` + no matching target Link → `rollback`
  - `committing` + matching target Link but missing Binding/committed → `forward-complete`
  - `committing` + target Link mismatch → `fail-closed`
  - `rolling_back` → retry source restore → `rolled_back` or fail-closed
  - `failed` → retry restore if `recoveryRequired`; success → `rolled_back` or route by effective Link
- Recovery is triggered lazily before route/recovery entry points; each step reads last durable state, performs idempotent action, appends terminal record. Re-running recovery must not append duplicate target Links or conflicting records.
- Target Link identity match uses `extra.migration.transactionId` (and driver match) after `baseSeq`; no guess based only on driverId.

### D-4: Fault injection points and modes

- All fault points are listed in `docs/1.2/fault-injection-matrix.md` and implemented as named hooks in `host-spike.mjs`/`orchestrator-spike.mjs`:
  - `afterPrepareValidation`, `afterPreparedAppend`, `afterIdleRecheck`, `afterCommittingAppend`, `afterOldDispose`, `sessionDataOpenFailure`, `afterTargetCreated`, `afterTargetReadyCheck`, `beforeTargetLinkAppend`, `targetLinkAppendFailure`, `afterTargetLinkAppend`, `bindingAppendFailure`, `afterBindingAppend`, `beforeCommittedAppend`, `afterCommittedAppend`, `afterRollingBackAppend`, `sourceRestoreFailure`, `duringRecoveryAfterDecision`, `afterForwardBindingAppend`.
- Each point runs in `throw` mode (in-process failure path) and, where process death is meaningful (all durable-write boundary points), in `exit` mode using shared `crash-runner.mjs`; the parent then starts a fresh recovery process against the same temp home and inspects durable state.
- A "double fault" case crashes again during recovery and then recovers in a third process (idempotency).
- Expected outcome per point is specified in the matrix before implementation; results are compared and mismatches fail the gate.

### D-5: Gating, concurrency, idempotency, cancel

- Per-session `SessionCommandGate` blocks concurrent switch/switch, switch/turn; tests launch a simulated user turn after idle check and assert it is rejected (or forces switch abort before `committing`) and is never delivered to the old agent after dispose nor to the target before gate release.
- CAS: mutate effective Link/Binding between prepare and commit externally; commit must fail `RUNTIME_SWITCH_CONFLICT` before `committing` and leave no target record.
- Idempotency: same `requestId` returns current transaction state without starting a second one; different requestId while active returns `RUNTIME_SWITCH_IN_PROGRESS`.
- Cancel: allowed in `prepared` (cleanup → terminal, old state untouched); after `committing` rejected/ignored; must never rollback after the commit point.
- Turn guard feasibility: test whether old Agent handle can be guarded by the Dock wrapper (outgoing `followup`/`steer` rejection with `RUNTIME_SWITCH_IN_PROGRESS`) while switching; if not feasible against the host agent shape, document the limitation and validate the idle-recheck-before-dispose behavior. This answer informs RFC §8.1 implementation.

### D-6: 1.1.0 compatibility and D5/D9 assertions

- After every fault point and recovery, evaluate the log with a read-only 1.1.0-compatible reader (existing `assertDriverLink`/`assertModelBinding` rules + latest-record semantics + unknown plugin record ignore):
  - before commit point: latest valid Link/Binding is source; no target Link exists; 1.1.0 routes to source;
  - after commit point with missing Binding (`switched`): 1.1.0 must not silently route to a wrong driver; expected observed behavior is fail-closed (`MODEL_SWITCH_FORBIDDEN`/`DRIVER_RESUME_FAILED`) and is recorded/asserted;
  - after complete forward recovery: 1.1.0 reads target Link/Binding normally;
  - `failed(recoveryRequired)`: 1.2 routing entry points all reject `RUNTIME_SWITCH_RECOVERY_REQUIRED`; 1.1.0 must never see a contradictory combination of Link and Binding; any unsafe window is reported with exact evidence.
- D5: WAL `target.binding` may be present (legal mapping) or `bindingSkipped` diagnostic reason; Native-skip case must not fabricate runtimeId and must not leave 1.1.0 reading a stale source binding as target.
- D9: no attempt to make 1.1.0 recover incomplete transactions; the assertion is only that it cannot silently select the wrong driver.

### D-7: Performance/zero-side-effect for non-migration sessions

- Sessions with no transaction records incur zero extra writes and no recovery overhead beyond a tail scan that is shown to be O(records examined) with a bounded lookup; record timing in the report to show no meaningful regression on ordinary resume.

## Risks / Trade-offs

- **Experiment vs production gap**: the transaction prototype must be coded in shapes directly portable to `src/migration/`; report lists exact deviations to resolve in Phase 2.
- **Fake driver handles may hide host behavior**: mitigate by using real AgentRegistry/SessionData and verifying dispose/open write semantics; if real DSH official factory rejects registering experiment handles, document and test the closest public lifecycle path plus real-host restore checks.
- **1.1.0 downgrade window read semantics depend on existing resume code**: tests use the current/1.1.0-compatible readers on logs; any silent mismatch is a blocking finding requiring Phase 2 design adjustment (e.g., recovery-before-route check in 1.2, and documented fail-closed in 1.1.0).
- **Crash runner fidelity**: `exit` runs are real child exits, but fault hooks are test code points; matrix must include all durable write boundaries so unanticipated windows are covered by ordering rules.
- **Time budget**: full matrix with double faults is substantial; gate requires every row in the matrix to run, not a subset.

## Acceptance

See `specs/runtime-migration-s4-switch-transaction/spec.md`, `tasks.md`, and `docs/1.2/fault-injection-matrix.md`.
