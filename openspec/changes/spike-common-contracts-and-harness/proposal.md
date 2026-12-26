## Why

S1–S4 are four independent technical-validation spikes that all depend on the same 1.2 contracts and safety rules from `docs/09-1.2-session-runtime-migration-rfc.md`:

- `SessionHandoffSnapshot` v1 canonicalization, deterministic compaction, and `digest` (S1/S2).
- Runtime switch transaction record, statuses, and recovery decision rules (S4).
- Model-binding draft/plan shapes and D5 diagnostics (S3).
- Isolated temporary `DSH_HOME`, event fixtures, crash injection, log-immutability and secret/history canary assertions (all spikes).

Without shared experiment contracts and a reusable harness, each spike would invent its own schema/harness, results would not be comparable, and a spike could accidentally touch production DSH data or persist secrets. This change creates only the shared contracts/test-harness plan and tasks; it does not modify production code, install dependencies, or implement Phase 2–4.

## What Changes

- Define experiment-only, versioned contract modules under `dsh-agent-runtime-dock/experiments/1.2/shared/contracts/` for handoff snapshots/digest, runtime-switch transaction records/statuses/recovery decisions, and model-binding draft/plan results.
- Define a shared harness under `dsh-agent-runtime-dock/experiments/1.2/shared/harness/` providing isolated temporary `DSH_HOME`, deterministic DSH event fixtures, controllable fake drivers, child-process crash injection, and safety/immutability assertions.
- Define the standard evidence/report layout under `docs/1.2/spikes/` and a common run/cleanup procedure.
- Add shared acceptance tests (when implemented in the spike round) that all four spikes use before producing their final reports.

## Capabilities

### New Capabilities

- `runtime-migration-spike-harness`: experiment-only shared contracts, isolated `DSH_HOME` harness, fixtures, crash injection, and safety/evidence checks for S1–S4.

### Modified Capabilities

- None.

## Impact

- Future spike files (experiments only; no production `src/` changes):
  - `dsh-agent-runtime-dock/experiments/1.2/shared/contracts/handoff.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/shared/contracts/transaction.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/shared/contracts/model-binding.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/shared/harness/isolated-dsh-home.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/shared/harness/fixtures.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/shared/harness/fake-driver.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/shared/harness/crash-runner.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/shared/harness/assertions.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/shared/README.md`
- Reports: `docs/1.2/spikes/` (created by each spike).
- No new npm dependencies (use existing Node/DSH/Claude SDK/OpenCode already present in the workspace in later spike rounds).
- No production code, no production session data, no persisted secrets, no commits/pushes.
