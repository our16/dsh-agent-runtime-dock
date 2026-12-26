## 1. Shared Contract Modules (experiments only)

- [ ] 1.1 Create `experiments/1.2/shared/contracts/handoff.mjs`: `SessionHandoffSnapshot` v1 shape/validator (user/assistant/tool items, historical tool status/executedBy/historical flag, metadata), reasoning rejection, canonical stable serialization, deterministic `digest`. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/contracts/handoff.mjs`.
- [ ] 1.2 Create `experiments/1.2/shared/contracts/transaction.mjs`: record type, statuses, allowed transitions, commit-point predicate, pure recovery-decision helper covering RFC §8.6 rows (`noop`/`rollback`/`forward-complete`/`fail-closed`). Files: `dsh-agent-runtime-dock/experiments/1.2/shared/contracts/transaction.mjs`.
- [ ] 1.3 Create `experiments/1.2/shared/contracts/model-binding.mjs`: draft/plan result shapes, D5 Native mapping result (`write` or `skip` + diagnostic reason, no fabricated runtimeId), 1.1.0-compatible link/binding validation helpers. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/contracts/model-binding.mjs`.
- [ ] 1.4 Add self-tests for contracts: digest stability (same input → same digest; order-sensitive), reasoning rejection, state transitions, recovery table decisions, D5 skip/write outcomes. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/test/contracts.test.mjs`.

## 2. Isolated DSH_HOME Harness

- [ ] 2.1 Implement `createIsolatedDshHome()` under `experiments/1.2/shared/harness/isolated-dsh-home.mjs`: creates a unique temp directory, builds child-only env, refuses real `~/.dsh`/profile paths, provides cleanup. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/harness/isolated-dsh-home.mjs`.
- [ ] 2.2 Add guard tests: production-path rejection, env isolation, cleanup, no writes outside temp root. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/test/isolated-home.test.mjs`.
- [ ] 2.3 Document the rule that all spike commands must run through this harness (or set `DSH_HOME` to a temp path) and that production `~/.dsh` must never be read/written. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/README.md`, `docs/1.2/execution-plan.md`.

## 3. Fixtures

- [ ] 3.1 Implement pure fixture factories: native, Claude, OpenCode, mixed histories; external histories omit `request/header`; include `model/selection`, tool call/result, assistant tool-call blocks, plugin audit records, optional reasoning. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/harness/fixtures.mjs`.
- [ ] 3.2 Add 1.1.0 Link/Binding fixtures including legacy external-link subagent; each factory returns a deep clone. Files: same + `dsh-agent-runtime-dock/experiments/1.2/shared/test/fixtures.test.mjs`.
- [ ] 3.3 Ensure fixtures contain no real secrets or production session data (use synthetic canary values only). Files: fixture tests.

## 4. Fake Driver and Crash Runner

- [ ] 4.1 Implement `fake-driver.mjs` with scripted driver behaviors and hooks for prepare/create/attach/dispose/rollback outcomes, with named fault points. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/harness/fake-driver.mjs`.
- [ ] 4.2 Implement `crash-runner.mjs` + child scenario entry: spawn a child process, set `DSH_HOME` to isolated temp, terminate at named fault point (`exit` mode) or throw (`throw` mode), then run a fresh recovery process and collect evidence. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/harness/crash-runner.mjs`, `.../harness/fixture-child.mjs` (name can be adjusted).
- [ ] 4.3 Self-test the crash runner proves the child exits at the requested point and the recovery process sees only durable state (no in-memory state). Files: `dsh-agent-runtime-dock/experiments/1.2/shared/test/crash-runner.test.mjs`.

## 5. Safety and Evidence Assertions

- [ ] 5.1 Implement `assertLogAppendOnly(before, after)` (all prior events identical/order preserved; only appended records allowed), `assertNoSecretsOrHistory(value, canaries)` (scan records/logs/errors/UI state for canary secrets and unique history markers), and `assertNoProductionTouch(paths, tempRoot)`. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/harness/assertions.mjs`.
- [ ] 5.2 Self-tests prove each assertion fails on a planted violation and passes on valid output. Files: `dsh-agent-runtime-dock/experiments/1.2/shared/test/assertions.test.mjs`.
- [ ] 5.3 Publish report template and evidence rules (`docs/1.2/spikes/README.md`): required sections, no full history/secrets in reports, case ID mapping, go/no-go. Files: `docs/1.2/spikes/README.md`.

## 6. Spike Consumption and Review

- [ ] 6.1 Each spike (`spike-s3`, `spike-s1`, `spike-s2`, `spike-s4`) references shared contract/harness modules in its tasks and report; no divergent local schema/harness remains at report time.
- [ ] 6.2 Review shared contract assumptions against RFC §4, §6, §8, §9 and record any proposed RFC changes in the spike report (do not silently change the contract).
- [ ] 6.3 Ensure no production `src/` import or package export references `experiments/1.2/shared/`; verify `.gitignore` keeps `.tgz` ignored and no temp artifacts enter the repo.

## Acceptance Gate (Shared Harness Complete)

- [ ] H1 Snapshot v1/digest contract validated and deterministic; reasoning rejection tested.
- [ ] H2 Transaction record/state/recovery helper matches RFC §8.6 table.
- [ ] H3 Isolated DSH_HOME guard works and rejects production profile paths.
- [ ] H4 Fixtures for Claude/OpenCode/mixed/1.1.0 records exist and are pure/deep-cloned.
- [ ] H5 Crash runner can terminate a child at named points and recovery sees only durable state.
- [ ] H6 Safety/immutability/canary assertions self-tested.
- [ ] H7 Report template/evidence rules published; all spikes reference shared harness.
