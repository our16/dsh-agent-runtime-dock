## Why

Across-runtime driver switching needs a model binding path that is isolated from the old runtime:

- `ModelBindingService.resolveForSession` writes the binding store during resolution (create/resume/credential refresh), and resume rejects a stored binding whose `runtimeId`/`driverId` differs from the requested target (`MODEL_SWITCH_FORBIDDEN`).
- `switchModel` explicitly forbids changing model and runtime/driver together.
- RFC D2 requires preserving the session model intent without silent substitution, and RFC D5 requires writing a Native target binding only when a legal mapping exists, otherwise skipping with a diagnostic and never fabricating a Native `management runtimeId`.

Before Phase 2 can build `ModelCompatibilityResolver` draft/commit on top of the existing model adapters/binding service, S3 must prove with reproducible experiments that planning is side-effect free, commit is explicit and 1.1.0-valid, pre-commit failures leave the source binding untouched, and the D5 Native rule is implementable.

## What Changes

- Add experiment-only S3 spike code under `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/` that:
  - prototypes `planForMigration` over the existing DSH `ModelResolver`/model adapters/credential status and an in-memory or temp-backed binding store, with a write spy to prove no writes during planning;
  - tests the five plan outcomes (compatible, incompatible, no mapping, credential missing, explicit declared mapping);
  - tests session model intent precedence (RFC §4.1) including 1.1.0 external sessions without `model/selection`;
  - tests explicit commit (`bindingMode:'switched'`, target driver/runtime, bindingMode v1) and pre-commit failure isolation;
  - tests the D5 Native rule: legal mapping → write valid Binding; no legal mapping → skip and record diagnostic `bindingSkipped` without fabricating a runtimeId;
  - tests 1.1.0 `assertModelBinding` / `assertDriverLink` compatibility of produced records.
- Publish evidence and a go/no-go report at `docs/1.2/spikes/s3-model-binding-report.md`.
- No production code changes and no change to `src/management/model-binding.mjs` in this round.

## Capabilities

### New Capabilities

- `runtime-migration-s3-model-binding`: validated model-binding planning/commit contract, intent preservation, D5 Native optional binding, and 1.1.0 compatibility evidence.

### Modified Capabilities

- None.

## Impact

- Future experiment files only:
  - `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/plan-spike.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/run-cases.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/*.mjs`
  - `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/README.md`
  - tests/evidence under the same experiment directory
- Report: `docs/1.2/spikes/s3-model-binding-report.md`.
- Consumes shared harness: `dsh-agent-runtime-dock/experiments/1.2/shared/` (isolated DSH_HOME, fixtures, assertions).
- Dependencies: RFC §4.1, §9, D2, D5; RCA of 1.1.0 binding store behavior.
- No production behavior changes; no new npm dependencies; no production session data or Secrets; no commit/push.
