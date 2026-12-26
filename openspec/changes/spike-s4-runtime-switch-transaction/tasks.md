## 1. Setup and Shared Inputs

- [ ] 1.1 Read RFC §8, §11, §15 S4, D5/D9 and record the S4 matrix in README. Files: `dsh-agent-runtime-dock/experiments/1.2/s4-runtime-switch-transaction/README.md`.
- [ ] 1.2 Consume shared harness/contracts: transaction contract/recovery helper, isolated DSH_HOME, fixtures, crash runner, assertions (`spike-common-contracts-and-harness` tasks 1.2, 2.1, 3.1–3.2, 4.1–4.2, 5.1).
- [ ] 1.3 Verify real DSH 0.3.0-rc.5 packages availability via `test-support/dsh.mjs`; if missing, report BLOCKED rather than substituting pure in-memory fakes. Files: `host-spike.mjs`.

## 2. Real DSH Host and Fake Driver Handles

- [ ] 2.1 Build an isolated real-DSH host (modeled on `test-support/l1-host.mjs`) with temp `DSH_HOME`, real `PersistedSessionDataService`/JSONL persistence, `SessionStore`, `AgentRegistry`, and projection registry. Files: `experiments/1.2/s4-runtime-switch-transaction/host-spike.mjs`.
- [ ] 2.2 Implement controllable source/target driver handles registered in the real registry with real SessionData write ownership, `dispose()`, restore controls, and turn-delivery counters; verify real dispose/open semantics and that no turn can be delivered while the gate is active. Files: same.
- [ ] 2.3 Implement append-only durable record helpers for `session-link`, `model-binding`, `runtime-switch`, `handoff-state` using real session log append paths (plugin-record shape). Files: same.
- [ ] 2.4 Implement named fault-point hooks (throw and exit) matching `docs/1.2/fault-injection-matrix.md`. Files: `host-spike.mjs`, `orchestrator-spike.mjs`.

## 3. Transaction Prototype

- [ ] 3.1 Implement `RuntimeSwitchRecord` validation and allowed transitions (`preparing` memory-only; `prepared`, `committing`, `committed`, `rolling_back`, `rolled_back`, `failed`) per RFC §8.2–§8.3. Files: `experiments/1.2/s4-runtime-switch-transaction/transaction-spike.mjs`.
- [ ] 3.2 Implement orchestrator prepare phase: gate lock, idle/hanging-interaction checks, lazy recovery first, snapshot/draft descriptors, target prepare, `prepared` append; no effective Link/Binding change and no old handle stop; prepare failure cleanup. Files: `orchestrator-spike.mjs`.
- [ ] 3.3 Implement commit phase with exact ordering: idle/CAS recheck → `committing` append → old dispose → open SessionData(write) → target create/verify (no surface events) → target Link append (commit point) → target Binding append (`switched`) or D5 skip metadata → `committed` append → route/memory update → gate release. Files: same.
- [ ] 3.4 Implement rollback before commit point and forward completion after commit point, including source restore from old Link/Binding without re-resolving/overwriting old Binding. Files: same.
- [ ] 3.5 Implement lazy recovery driver using the shared pure decision helper and entries from `GET state`/resume/restore/createFromData/switch; idempotent terminal append; retry after `failed(recoveryRequired)`. Files: `orchestrator-spike.mjs`, `recovery-cases.mjs`.
- [ ] 3.6 Confirm target Link uses Link v1 fields and `extra.migration.transactionId`, target Binding uses `bindingMode:'switched'`, and all new records are JSON-safe, secret-free, ignorable. Files: `transaction-spike.mjs`.

## 4. Fault-Injection Matrix Execution

- [ ] 4.1 Implement/complete `docs/1.2/fault-injection-matrix.md` with all named points, modes, expected effective state, recovery action, and 1.1.0 expectation (mirrors RFC §8.6 and §13).
- [ ] 4.2 Run every matrix point in `throw` mode; assert transaction terminal/next state, effective Link/Binding uniqueness, route behavior, and no leaked temp resources. Files: `run-cases.mjs`, `recovery-cases.mjs`.
- [ ] 4.3 Run every durable-write boundary point in `exit` mode via shared crash runner; fresh recovery process reconciles and assertions pass. Include `afterPreparedAppend`, `afterCommittingAppend`, `afterOldDispose`, `afterTargetCreated`, `beforeTargetLinkAppend`, `afterTargetLinkAppend`, `afterBindingAppend`, `beforeCommittedAppend`, `afterCommittedAppend`, `afterRollingBackAppend`. Files: same.
- [ ] 4.4 Double-fault cases: crash during recovery (e.g., after re-appending `rolling_back`, after forward-completing Binding before `committed`), then recover again; assert idempotency and no duplicate target Link. Files: same.
- [ ] 4.5 Failure cases: target Link append failure (not durable), Binding append failure, source restore failure → `failed(recoveryRequired)` fail-closed, retry recovery success; old driver cleanup failure after commit is diagnostic only and does not fail switch. Files: same.

## 5. Gating, Concurrency, Idempotency, Cancel

- [ ] 5.1 Per-session gate: concurrent turn after idle check rejected; concurrent switch request gets `RUNTIME_SWITCH_IN_PROGRESS`; second idle check effective. Files: `gating-cases.mjs`.
- [ ] 5.2 CAS conflict: external Link/Binding mutation between prepare and commit → `RUNTIME_SWITCH_CONFLICT`, no target record. Files: same.
- [ ] 5.3 Idempotency: same `requestId` returns current state without duplicate transaction; different requestId rejected while active. Files: same.
- [ ] 5.4 Cancel: allowed in `prepared` (target cleaned, old state untouched); rejected/ignored after `committing`; no rollback after commit point. Files: same.
- [ ] 5.5 Turn-guard feasibility against host agent shape: test wrapper guard on `followup`/`steer` with `RUNTIME_SWITCH_IN_PROGRESS`; record whether feasible or document residual reliance on idle recheck + dispose. Files: same, report.
- [ ] 5.6 Assert no turn is delivered to both old and new agent across all concurrent scenarios. Files: same.

## 6. Compatibility, D5/D9, Performance

- [ ] 6.1 1.1.0-compatible reader assertions after every fault/recovery state: pre-commit old state; post-commit-missing-Binding fail-closed not silent mismatch; forward-completed target readable; `failed(recoveryRequired)` isolation. Files: `compat-cases.mjs`.
- [ ] 6.2 D5: legal Native draft Binding path and skip path (`bindingSkipped` diagnostic, no fabricated runtimeId, no stale-binding misread); verify records valid under v1 validators. Files: `compat-cases.mjs`, report.
- [ ] 6.3 D9: verify no mechanism relies on 1.1.0 recovering incomplete transactions; log any crash-window unsafe combination as blocking evidence. Files: same.
- [ ] 6.4 Performance/zero-side-effect: non-transaction sessions incur zero extra writes; tail-scan lookup bounded; record timing summary. Files: `run-cases.mjs`, report.
- [ ] 6.5 Run shared safety assertions across all cases: isolated env, no production path touch, no Secret/history canary in records/logs/errors/reports. Files: `run-cases.mjs`.

## 7. Report and Gate

- [ ] 7.1 Provide one reproducible command to run the full S4 matrix and print machine-readable per-point pass/fail summary. Files: `run-cases.mjs`, README.
- [ ] 7.2 Write `docs/1.2/spikes/s4-runtime-switch-transaction-report.md` per `docs/1.2/spikes/README.md`: environment, matrix point results, evidence, turn-guard conclusion, deviations for Phase 2, open issues, go/no-go.
- [ ] 7.3 Gate check against RFC §15 S4 acceptance 1–7; report marks S4 PASS/FAIL. Phase 2 production transaction implementation must not start unless S4 is PASS.

## Acceptance Gate (S4 Pass)

- [ ] S4-A1 Every matrix point in `throw` and `exit` modes recovers to a unique, expected effective Link/Binding/Driver; no half-switch.
- [ ] S4-A2 Source restore success → `rolled_back` and session usable; restore failure → `failed(recoveryRequired)` and all routing entry points reject; retry succeeds.
- [ ] S4-A3 Post-commit faults forward-complete only; idempotent; no duplicate/different target Link after repeated recovery; double fault recovers.
- [ ] S4-A4 Gating: concurrent turn/switch rejected; idle recheck/CAS effective; no double delivery; idempotency/cancel rules hold.
- [ ] S4-A5 1.1.0 reader sees old state or fail-closed in every crash window; completed state readable; D9 holds.
- [ ] S4-A6 D5 Native skip/write metadata valid with no fabricated runtimeId.
- [ ] S4-A7 Real DSH SessionData/AgentRegistry lifecycle used; non-transaction sessions show zero extra writes; safety assertions pass; report published with GO/NO-GO.
