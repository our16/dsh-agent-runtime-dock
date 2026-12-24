# dsh-agent-runtime-dock

> External Agent Driver infrastructure for **DeepSeek Harness (DSH) 0.3.x**: unified DSH model configuration handoff, isolated Runtime launching, and the `ExternalAgentFacade` + OpenCode Driver (v2 Server API).

## Repository layout

| Path | Description |
|---|---|
| [`dsh-agent-runtime-dock/`](./dsh-agent-runtime-dock/README.md) | The Cordis plugin package (`src/`, `test/`, `test-support/`, `ui/`, `experiments/`) |
| [`docs/`](./docs/01-agent-driver-contract.md) | Agent Driver Contract, architecture, M1/M2/M3 verification reports |
| [`docs/m3/README.md`](./docs/m3/README.md) | M3 progress index (M3-A → M3-B1) |
| [`LICENSE`](./LICENSE) | MIT License |

## Status

- **M1**: Factory Capture + Native Driver + single AgentFactory routing (140/140 profile assertions).
- **M2**: Runtime Management API, CLI Discovery, DSH Model Resolver / Adapters / Binding, Runtime Launcher, standalone console (73+ automated tests).
- **M3-A**: OpenCode CLI v2.6.7 real-machine verification (59/59; real DeepSeek + local mock + cleanup).
- **M3-B0**: OpenCode Runtime API selection spike (38/38; Server v2 API + SSE chosen, ACP备选, SDK embedded deferred).
- **M3-B1**: `ExternalAgentFacade` + `OpenCode Driver` (L1, one private `opencode serve` per DSH Session) — 79/79 automated tests, 12/12 real DSH CLI Profile end-to-end.

See [`docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](./docs/m3/m3-b1-external-agent-facade-opencode-driver.md) for the current implementation report and [`docs/m2/m3-roadmap.md`](./docs/m2/m3-roadmap.md) for the remaining roadmap.

## Requirements

- Node.js >= 24 (DSH bundled Node v24.22.3 verified)
- DeepSeek Harness 0.3.0-rc.5 (peer runtime)
- OpenCode 2.6.7 (for the OpenCode Driver; version-gated, fail-closed for other versions)

## Running tests

```powershell
$node = (Get-Command node).Source   # or use the DSH bundled node.exe
Set-Location dsh-agent-runtime-dock
& $node --test
```

Experiments under `experiments/` use isolated temporary `DSH_HOME` profiles and local mock LLM endpoints; they never touch a production DSH profile or persist credentials.

## License

MIT — see [LICENSE](./LICENSE).