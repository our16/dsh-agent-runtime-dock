## Context

RFC `docs/09-1.2-session-runtime-migration-rfc.md` is Approved (2026-12-26) with D1–D9 confirmed and S1–S4 approved. Spike execution order is S3 → S1 → S2 → S4 (S3/S1 can start independently; S2 can run SDK-seam experiments in parallel; S4 must fault-inject the full state machine).

The four spikes share invariants that must not drift:

- Handoff snapshot v1 fields, ordering, reasoning exclusion, historical tool status, canonical serialization, and `digest`.
- Transaction record type/status names and commit-point/recovery semantics from RFC §8.
- Model binding draft/commit boundary and D5 Native binding optional rule.
- Safety: isolated temporary `DSH_HOME`, no production DB/secret access, no Secret or full history text in records/logs/errors, and original DSH event log immutability (append-only).

Existing experiment style lives under `dsh-agent-runtime-dock/experiments/<milestone>/`; this change follows it under `experiments/1.2/`.

## Goals / Non-Goals

**Goals:**

- One shared, versioned, experiment-only contract definition for snapshot/digest, transaction state, and binding drafts.
- One shared harness that every spike uses: isolated temp `DSH_HOME`, fixtures, fake driver, crash injection, and assertions.
- Standard evidence format so S1–S4 results can be compared and used as Phase 2–4 gates.
- Safety assertions that mechanically fail if a run touches production paths, leaks canary secrets/history into logs/records/errors, or mutates historical surface events.

**Non-Goals:**

- No production `src/` modules under `src/migration/` yet (that is Phase 2 implementation).
- No real DSH/Claude/OpenCode run in this planning round; tasks are future work.
- No full runtime implementation of the transaction or handoff services in the shared harness; only experiment contracts/helpers sufficient for spikes.
- No new npm dependencies or installation.
- No production session migration, no changes to `~/.dsh` profiles or session DBs.

## Decisions

### D-1: Experiment contracts are copied/shared, not production imports

- Shared contract modules live under `experiments/1.2/shared/contracts/` and are imported by spikes; they model the RFC schemas with plain ESM/Node built-ins.
- Phase 2 may later promote them into `src/migration/` with production review; spikes must not import from future `src/migration/` paths.
- Version constants (`SNAPSHOT_VERSION = 1`, `TRANSACTION_VERSION = 1`, `BINDING_VERSION = 1`) are explicit in the contract modules.

### D-2: Handoff digest is canonical and deterministic

- Canonicalization: remove `metadata.digest`, sort object keys recursively, preserve array order, stable JSON stringify (same approach as `stableStringify` in `src/link.mjs`); `digest = "sha256:" + hex(sha256(canonical))`.
- Digest covers `version`, `sessionId`, `sourceDriver`, `targetDriver`, `baseSeq`, `model`, `history`, and `metadata` except `digest`.
- Compaction policy and budget are inputs to the serializer; the same input/baseSeq/budget MUST yield the same digest and packet content.
- Reasoning/thinking blocks are rejected or stripped before snapshot validation; snapshot validation fails if any history item has a `reasoning`/`thinking` field.

### D-3: Transaction contract mirrors RFC §8 exactly

- Record type: `plugin:agent-runtime-dock/runtime-switch`; statuses: `prepared`, `committing`, `committed`, `rolling_back`, `rolled_back`, `failed` (`preparing` is in-memory only).
- Commit point: appending the target `plugin:agent-driver/session-link` record. Recovery decision helper takes the latest transaction record plus whether a matching target Link/Binding exists after the transaction base sequence and returns one of: `noop`, `rollback`, `forward-complete`, `fail-closed`.
- The helper is pure and deterministic so S4 can test every row of the RFC §8.6 recovery table.

### D-4: Binding draft contract and D5

- `planForMigration` result shape: `{ ok: true, draftBinding, mapping? }` or `{ ok: false, code, details }`; planning never writes to a binding store.
- Native target binding check returns one of: `write` (valid Native runtime mapping exists), `skip` (no valid Native mapping; must record diagnostic `bindingSkipped:'native-mapping-unavailable'`). It MUST NOT fabricate a `runtimeId`.
- Existing Link v1/Binding v1 validators remain the compatibility oracle; add a fixture read-only 1.1.0-compatible check.

### D-5: Isolated DSH_HOME guard

- `createIsolatedDshHome()` creates a fresh directory under the OS temp directory (e.g., `os.tmpdir()/dsh-spike-<id>`), sets child-only environment (`DSH_HOME`, relevant temp/config paths), and returns a cleanup function.
- Refuses any path equal to or under the real user home `.dsh` or the active DSH profile directory; tests assert the guard rejects production paths before running a scenario.
- Every spike scenario gets a new home or an explicitly cloned fixture; no scenario writes outside its temp root. Canary files placed in a fake production path assert no reads/writes.

### D-6: Fixtures

- `fixtures.mjs` builds DSH Session event logs for native, Claude, OpenCode, and mixed histories: `turn/start`, `user/message`, `assistant/message` (text + tool-call blocks + optional reasoning), `tool/call`, `tool/result`, `step/*`, `turn/end`, `model/selection`, plugin audit records; external-origin fixtures deliberately omit `request/header`.
- Link/Binding fixtures include 1.1.0 records and subagent external-link cases.
- Fixtures are pure data factories; each call returns a deep clone so tests cannot share mutable state.

### D-7: Crash injection harness

- A scenario runs in a child Node process spawned by `crash-runner.mjs`. The child receives a named fault point id and a mode (`throw` or `exit`). Contract/driver hooks call `faultPoint(name)`; in `exit` mode the child terminates immediately at that point without cleanup, simulating process death.
- Parent collects exit status/partial logs; then spawns a fresh recovery process against the same temp `DSH_HOME` and inspects recovered records.
- In-process `throw` mode covers ordinary failures; `exit` mode covers crashes between durable writes. Both are required for S4.
- Fault points list is shared with `docs/1.2/fault-injection-matrix.md`.

### D-8: Safety and evidence assertions

- `assertLogAppendOnly(before, after)`: every pre-existing event is byte/structurally identical and in the same order; only appended events are allowed. Surface events from the original history must be unchanged.
- `assertNoSecretsOrHistory(value, canaries)`: scans serialized records/logs/error/UI state for canary tokens (fake Secrets, unique conversation markers, setup-closure marker) and fails on any hit.
- `assertNoProductionTouch(paths)`: asserts all touched paths are under the scenario temp root.
- Each spike writes `docs/1.2/spikes/s<N>-<name>-report.md` with: date, commit/working-tree status, environment/CLI versions (no secrets), case IDs, pass/fail, evidence paths/digests, open issues, and go/no-go conclusion. Reports never include full conversation content or Secret values.

### D-9: Shared harness run before spike reports

- Each spike task list starts with consuming the shared harness tasks. Until shared harness minimum (isolated home, snapshot contract, transaction contract, safety assertions) exists, spikes may build minimal local helpers but must migrate to the shared ones before reporting.

## Risks / Trade-offs

- **Experiment contracts can drift from production later**: mitigate by making Phase 2 tasks import/promote contract definitions and add conformance tests against fixtures produced here.
- **Crash injection fidelity**: child process exit is real process termination, but hooks are test-only code paths; S4 must also validate against real DSH `SessionData`/`AgentRegistry` lifecycle to ensure no hidden cleanup runs at exit.
- **Shared harness becomes a hidden production dependency**: keep it under `experiments/` and never export it from package `exports`; production code must not import it.
- **Temp files and cleanup**: always attempt cleanup in `finally`; failed scenarios keep temp paths only if a debug flag is set; never copy temp data into repo.
- **No dependency installation**: use Node built-ins (`node:fs`, `node:child_process`, `node:crypto`, `node:test`) and workspace packages only.

## File Scope and Tests (future implementation)

- Files under `dsh-agent-runtime-dock/experiments/1.2/shared/` as listed in proposal.
- Self-tests under `dsh-agent-runtime-dock/experiments/1.2/shared/test/` run via `node --test` with a temp `DSH_HOME` (not added to package `files`/production exports).
- No edits to `src/`, `client.js`, `package.json` exports, or production tests.
