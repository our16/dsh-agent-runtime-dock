## Why

RFC §8 defines a two-phase `RuntimeSwitchTransaction` with a DSH Session Log WAL, a single commit point (the target `plugin:agent-driver/session-link` append), commit-point rollback vs. forward-completion rules, lazy crash recovery, per-session command gating, and fail-closed isolation when recovery fails. The architecture is only worth implementing in production if those invariants hold under real failures and process death against the real DSH `SessionData`/`AgentRegistry` lifecycle.

Existing session switching/rebind (`plugin.mjs` `rebindBlankSession`) is best-effort and does not cover multi-record writes, crashes, concurrent turns/switches, or 1.1.0 downgrade windows. S4 must exercise the full RFC §8 state machine with named fault injection points, both ordinary thrown failures and real child-process exits, and prove that recovery is deterministic, idempotent and fail-closed when required.

This change authorizes only experiment code under `experiments/1.2/s4-runtime-switch-transaction/`, the shared fault-injection matrix, tests and a report.

## What Changes

- Add experiment code under `dsh-agent-runtime-dock/experiments/1.2/s4-runtime-switch-transaction/` that:
  1. prototypes the transaction record, statuses (`preparing` memory-only, `prepared`, `committing`, `committed`, `rolling_back`, `rolled_back`, `failed`), allowed transitions, validation and append-only state store on the DSH Session Log using the shared transaction contract;
  2. prototypes the orchestrator prepare/commit/rollback pipeline and pure recovery decision helper per RFC §8.3–§8.6, on top of a real DSH host (isolated temp `DSH_HOME`, real `SessionData` write open/close and `AgentRegistry` lifecycle) with controllable fake source/target driver handles;
  3. defines and implements named fault-point hooks covering the full matrix in `docs/1.2/fault-injection-matrix.md`, in both `throw` and child-process `exit` modes via the shared crash runner;
  4. runs every fault point, then a fresh recovery process, and asserts effective Link/Binding/Driver uniqueness, transaction terminal state, route behavior, and idempotent re-recovery;
  5. verifies per-session gating: concurrent turns rejected, concurrent switches rejected/conflicted, second idle/CAS check, no turn delivered to both old and new agents;
  6. verifies fail-closed behavior: recovery failure → `failed(recoveryRequired)` and all routing/UI entry points reject until recovery succeeds; retry recovery can succeed;
  7. verifies 1.1.0 read behavior in crash windows: old state or fail-closed, never a silent wrong driver; normal completed 1.2 state reads in 1.1.0 without migration;
  8. verifies D5 Native binding skip/write metadata is represented in transaction records without fabricating a runtimeId (contract-level; S3 owns binding detail);
  9. verifies cancel semantics (allowed only while prepared, rejected/ignored after committing), requestId idempotency, and that old driver cleanup failure after commit does not fail the switch (diagnostic only).
- Publish `docs/1.2/fault-injection-matrix.md` and `docs/1.2/spikes/s4-runtime-switch-transaction-report.md`.

## Capabilities

### New Capabilities

- `runtime-migration-s4-switch-transaction`: validated two-phase switch transaction, commit point, recovery decision table, crash-window consistency, gating/concurrency, fail-closed isolation, and 1.1.0 downgrade-window behavior.

### Modified Capabilities

- None.

## Impact

- Future experiment files only:
  - `dsh-agent-runtime-dock/experiments/1.2/s4-runtime-switch-transaction/run-cases.mjs`
  - `.../transaction-spike.mjs` (record/state machine/store prototype)
  - `.../orchestrator-spike.mjs` (prepare/commit/rollback/recovery prototype)
  - `.../host-spike.mjs` (real DSH SessionData/AgentRegistry host with fake driver handles + fault points)
  - `.../recovery-cases.mjs`, `.../gating-cases.mjs`, `.../compat-cases.mjs`
  - `.../README.md`
- Matrices/reports: `docs/1.2/fault-injection-matrix.md`, `docs/1.2/spikes/s4-runtime-switch-transaction-report.md`.
- Consumes shared harness/contracts from `spike-common-contracts-and-harness` (transaction contract, crash runner, isolated home, fixtures, assertions).
- No production `src/` changes, no dependency installation, no production data/Secrets, no commit/push.
