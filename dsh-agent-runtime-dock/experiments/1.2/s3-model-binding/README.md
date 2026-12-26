# S3 Model Binding Isolation Spike (experiments only)

> RFC baseline: `docs/09-1.2-session-runtime-migration-rfc.md` §4.1, §9, §15 S3, D2, D5.
> OpenSpec: `openspec/changes/spike-s3-model-binding-isolation/`.
> This directory contains experiment code only. It does not modify `src/`, `client.js`, package exports or production data.

## Reproduce

From `dsh-agent-runtime-dock/`:

```powershell
& 'C:\Program Files\nodejs\node.exe' experiments/1.2/s3-model-binding/run-cases.mjs
```

The runner creates one fresh isolated temporary `DSH_HOME` under the OS temp directory and removes it in `finally`. It uses synthetic injected model/credential flags, no real credentials, no network/model API calls and no production `~/.dsh`/session DB access.

Machine-readable output (gitignored): `experiments/1.2/s3-model-binding/logs/s3-summary.json` + `logs/s3-summary.sha256`. Summary/evidence contains no real user paths, full history text or secret values.

## Shared modules consumed

- `../shared/contracts/model-binding.mjs`: plan/D5 result validators and 1.1.0-compatible Link/Binding validation helpers (real `assertModelBinding` + `assertDriverLink` re-exported, plus deep secret-field safety guard).
- `../shared/harness/isolated-dsh-home.mjs`: isolated temp `DSH_HOME`, child-only env, production `.dsh` path guard, cleanup.
- `../shared/harness/fixtures.mjs`: pure deep-cloned native/Claude/OpenCode/mixed history fixtures, 1.1.0 Link/Binding fixtures (including legacy external-link subagent), synthetic canaries.
- `../shared/harness/assertions.mjs`: `assertLogAppendOnly`, `assertNoSecretsOrHistory`, `assertNoProductionTouch`.

These shared modules are the only S3-required subset implemented in this round; other shared harness items (handoff/transaction contracts, fake driver/crash runner) remain out of scope.

## Exact experiment plan contract

Input (`planForMigration(input)`):

```js
{
  sessionId: string,
  targetDriverId: string,       // e.g. 'claude' | 'opencode' | 'pi'
  targetRuntimeId: string,      // e.g. 'claude-code' | 'opencode' | 'pi'
  intent: SessionModelIntent,   // output of resolveSessionModelIntent()
  mappingTable?: Array<{
    from: { providerId: string, modelId: string },
    to: { providerId: string, modelId: string },
    declared?: true
  }>,
  resolver: RuntimeModelResolver,     // real production class
  adapters: ModelAdapterRegistry,    // real production class
  runtimeRegistry?: RuntimeRegistry, // optional target-driver consistency check
  store?: { read(sessionId): Promise<Binding|undefined> }, // read-only in plan
  previousBinding?: Binding,
  credentialStatus?: (secretRef) => Promise<{ configured: boolean }>,
  now?: number | (() => number)
}
```

Output union:

```js
// Success
{ ok: true, draftBinding: ModelBindingV1, mapping?: { from, to, declared: true } }

// Failure (never carries draftBinding or mapping)
{ ok: false, code: 'MODEL_UNMAPPED' | 'MODEL_INCOMPATIBLE' | 'CREDENTIAL_MISSING', details: SafeDetails }
```

Rules:

- `planForMigration` reuses real `RuntimeModelResolver`, `ModelAdapterRegistry.checkCompatibility`, `RuntimeRegistry` and `buildModelBinding`. It never calls `store.write`, `ModelBindingService.resolveForSession`, `switchModel`, DSH append or any driver/factory method. A store write spy must remain at 0 for every outcome.
- Default `mappingTable` is empty (`DEFAULT_MAPPING_TABLE`). Without an explicit mapping entry, a compatible intent keeps its exact provider/model identity. No implicit alias/substitution is allowed (D2).
- With an explicit mapping entry, the mapped target model config is resolved from DSH (`resolver.resolveCurrent`), checked for compatibility/credential, and the result returns `mapping: { from: intentModelRef, to: mappedModelRef, declared: true }` for preview. The draft's `model` uses the mapped config; no mapping metadata is added to the Binding schema.
- Failure classification:
  - `MODEL_UNMAPPED`: target runtime has no adapter/provider route for the intent and no declared mapping (e.g. unregistered target, `MODEL_ADAPTER_UNKNOWN`, failed adapter `provider` check).
  - `CREDENTIAL_MISSING`: only failing adapter check is `credential` (secretRef missing or configured=false). No committable draft is returned.
  - `MODEL_INCOMPATIBLE`: target adapter rejects endpoint/model/parameters/tool/streaming capability.
- Draft Binding v1 is built in memory with `bindingMode: 'switched'`, target `driverId`/`runtimeId`, `createdAt` preserved from the previous effective Binding when present, and `updatedAt` from `now`. The old Binding is never modified/replaced by planning.

## Session Model Intent contract

`resolveSessionModelIntent(events, binding, currentDefault)` implements RFC §4.1 precedence over DSH fixture event logs:

1. latest `model/selection` event (`{provider, model, reasoningEffort?}`);
2. latest `request/header.header.config` (adapter-defaulted effort omitted, matching real DSH projection);
3. latest effective Binding's `model` snapshot (1.1.0 external sessions without `request/header`);
4. current DSH default model config.

Output:

```js
{
  version: 1,
  source: 'model-selection' | 'request-header' | 'binding' | 'dsh-default',
  providerId, modelId,
  reasoningEffort?,          // when explicit/present
  binding?,                  // clone of effective Binding for source==='binding'
  defaultConfig?             // full resolved default config for source==='dsh-default' when available
}
```

The resolver and planning/commit paths are pure with respect to DSH events: they never append/modify `model/selection` (verified by event-log before/after deep equality + `assertLogAppendOnly`). Switching does not write `model/selection`; if a user later changes selection, precedence 1 applies.

## Explicit commit contract

`commitBinding({ draftBinding, store, beforeWrite? })`:

- Only writes when explicitly called; validates the draft with real `assertModelBinding` + shared safety validator and requires `bindingMode: 'switched'`.
- Writes exactly the validated target draft once; append-only `createBindingLogStore` keeps every old record readable (`history(sessionId)`) while `read(sessionId)` returns the latest effective Binding. `writeCalls` counts attempted writes; `successfulWrites` counts durable appends.
- Pre-commit failures (plan failure, commit never called, simulated write failure before append) leave the latest Binding on the source driver/runtime and leave no partial target record. `beforeWrite` is an optional experiment fault hook called before `store.write`.
- `ModelBindingService` is unchanged; S3 only prototypes the future Plan/Commit boundary.

## D5 Native target contract

`planNativeBinding(input)` checks the configured runtime registry and model-adapter registry for a **legal** Native management mapping: a registered runtime definition whose `driverId === targetDriverId`, paired with a registered non-unverified adapter whose `id` matches `definition.adapterId` and `runtimeId` matches `definition.id`. No mapping is invented.

Output:

```js
// Legal mapping exists and model plan succeeds
{ kind: 'write', draftBinding: ModelBindingV1, mapping?: { from, to, declared: true } }

// No legal mapping exists
{
  kind: 'skip',
  bindingSkipped: 'native-mapping-unavailable',
  diagnostic: {
    code: 'NATIVE_BINDING_MAPPING_UNAVAILABLE',
    message: string,
    safeDetails: { targetDriverId, nativeMappingAvailable: false, registeredRuntimeIds, adapterRuntimeIds }
  }
}
```

- Default production registries contain only runtimes `claude-code`, `opencode`, `pi` and adapters `claude`, `opencode`, `pi`; there is no Native management runtimeId/adapter. Therefore the current codebase takes the **skip** branch by default. Skip writes no Binding, creates no runtimeId/adapter, and leaves the old external source Binding as historical data (not treated as Native's Binding).
- D5-A injects an experiment-only runtime definition/adapter (runtimeId `native`, test adapter `native-s3-test-adapter`) solely to exercise the write branch; it is never registered in production defaults and is not evidence that production supports a legal Native mapping.

## Cases and acceptance mapping

| Case ID | Acceptance |
|---|---|
| `S3-SEAM-DSH-MODEL-EVENTS` | Real DSH 0.3.0-rc.5 model/selection + request/header validation/projection seam |
| `S3-BASE-MODEL-BINDING-SERVICE` | Baseline production service create/resume/switch behavior |
| `S3-PLAN-COMPATIBLE`, `S3-PLAN-INCOMPATIBLE`, `S3-PLAN-UNMAPPED`, `S3-PLAN-CREDENTIAL-MISSING`, `S3-PLAN-EXPLICIT-MAPPING` | S3-A1/A3: five plan outcomes, zero writes, explicit mapping/no silent substitution |
| `S3-INTENT-SELECTION`, `S3-INTENT-REQUEST-HEADER`, `S3-INTENT-BINDING-LEGACY-1.1.0`, `S3-INTENT-DEFAULT`, `S3-INTENT-EVENT-LOG-IMMUTABLE` | S3-A2: four intent branches + no model/selection rewrite |
| `S3-COMMIT-SUCCESS`, `S3-COMMIT-PLAN-FAILURE`, `S3-COMMIT-NOT-CALLED`, `S3-COMMIT-WRITE-FAILURE`, `S3-NATIVE-FALLBACK` | S3-A4: explicit commit isolation/pre-commit failure/Native fallback |
| `S3-D5-REGISTRY`, `S3-D5-A-LEGAL-MAPPING`, `S3-D5-B-DEFAULT-SKIP` | S3-A5: D5 default skip + injected write path + no fabricated runtimeId |
| `S3-COMPAT-1.1.0-FIXTURES`, `S3-COMPAT-PRODUCED-RECORDS`, `S3-COMPAT-NEGATIVE` | S3-A6: 1.1.0 validator compatibility/no secret fields/negative tests |
| `S3-SAFETY-ISOLATION`, `S3-SAFETY-CANARY`, `S3-SAFETY-APPEND-ONLY`, `S3-SAFETY-NO-PRODUCTION-TOUCH` | S3-A6: isolation/canary/append-only/production untouched |

## Files

- `plan-spike.mjs`: `planForMigration`, `planNativeBinding`, `inspectNativeMapping`, mapping table normalization.
- `intent.mjs`: `resolveSessionModelIntent`, summary helper.
- `commit-spike.mjs`: `createBindingLogStore`, `commitBinding`.
- `model-source-fixture.mjs`: synthetic DSH model source (never reads env/real credentials/network).
- `production-guard.mjs`: read-only production file digest + experiment-import/export scan.
- `cases/*.mjs`: S3 cases; `run-cases.mjs`: single-command runner and safety gates.
- `logs/`: ignored machine-readable output.
