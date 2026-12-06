# Windows Agent Orchestrator (WAO)

[![version](https://img.shields.io/badge/version-v0.15.2-2f2f2f?style=flat-square)](docs/changelog-2026-12-06-v0.15.2.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)

English · [简体中文](README.zh-CN.md)

**Rent judgment, buy labor, seat the council.**

Put your existing coding-agent subscriptions to work. WAO lets one Lead agent — or you,
from any MCP host — dispatch Claude Code, Codex, Kimi, GLM (ZCode) and DeepSeek workers
against real repositories. The token bill lands on each worker's own provider, every run
is captured as an auditable transcript, and the control plane never makes decisions for
you: WAO is an assisted execution control plane, not a gate and not a second semantic
supervisor. The authority boundary is stated once, in [`docs/01-prd.md`](docs/01-prd.md) §0.

**New to WAO?** Start with [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md). One worker is enough
to begin; you do not need every runtime or provider credential.

## How it works

A Lead agent (Claude Desktop, Codex CLI, OpenCode or any MCP host) drives WAO as a stdio MCP
server; every MCP tool has a CLI equivalent (`wao …`) that calls the same application service.

1. **Preflight** — `lead_preflight` shows the ready workers, the lanes and recent runs for the target repository.
2. **Dispatch** — `run_dispatch` sends a bounded task to a lane. The worker runs in its own
   isolated worktree on its own provider quota; it sees the task and its role, never the
   Lead's orchestration context.
3. **Watch** — every event lands in the run's transcript, the single source of truth;
   `run_await_result` and `run_activity` give the Lead a bounded view.
4. **Deliver** — WAO packages the worker's changes as a commit and runs the verification
   commands the Lead named; `run_delivery_review` shows a bounded, redacted review, never a raw diff.
5. **Review** — `run_consult` (the **Agent Union**) asks several cross-family seats the same
   question and lays their full answers side by side; advice is recorded, never auto-synthesized.
6. **Decide** — the Lead accepts or rejects; WAO records the decision and never makes it.

WAO exposes **17 MCP tools**; the generated table is
[`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md) and the Lead's operating rules are in
[`SKILL.md`](SKILL.md). For the human owner, `wao dashboard` opens a local, read-only page with
runs across projects, items that need attention and live worker activity, without pouring
any of it into the Lead's context.

## Lanes

A lane is a named worker configuration (runtime, model, effort, default wiring) from
[`config/lanes.json`](config/lanes.json); a machine enables the lanes it has credentials for.
`wao lanes` shows them on one screen: measured star ratings per kind of work with sample
sizes, the Owner's relative cost tier, shared quota pools, peak hours and the Owner's lane
rules; `--evidence` adds the sources and `--quota` reads the codex lanes' remaining quota.
The Lead picks the lane; WAO only lays out the facts.

Certification (`npm run reliability`) records each lane's tested reliability. By default it is
advisory evidence, not a dispatch gate; the Owner can switch on an MCP-boundary gate that
dispatches only certified lanes. Procedure: [`docs/certification-runbook.md`](docs/certification-runbook.md).

## Why WAO

- **Route the token bill** — workers spend their own provider quota; the Lead's context
  stays small and cheap.
- **First-party harnesses** — WAO drives each vendor's own CLI directly (no protocol
  re-implementation): ZCode for GLM, the Kimi desktop web channel, Codex CLI, DeepSeek
  over ACP. All 10 seats in the reference fleet run on first-party harnesses; 5 backend
  adapters are supported in total — per-axis facts in the generated
  [capability matrix](docs/surface/certification.md).
- **Rent judgment, buy labor** — seat your strongest model as advisor and auditor (plan
  review, delivery gating) and let cost-efficient models do the bulk of the work.
- **A council beats a genius — and costs less than one.** Model families err differently,
  so cross-family review covers blind spots. The pattern has independent backing —
  OpenRouter's Fusion council [reports](https://openrouter.ai/blog/announcements/fusion-beats-frontier)
  cheaper panels outscoring frontier flagships, and the Mixture-of-Agents paper
  ([arXiv:2406.04692](https://arxiv.org/abs/2406.04692)) topped GPT-4 Omni on AlpacaEval 2.0
  with open-source models only. Results depend on task and configuration.
- **Windows-native, minimal footprint** — plain Node ESM on Node 22 or 24; two direct
  production dependencies (`@modelcontextprotocol/sdk` + `zod`, confined to `src/mcp/**`);
  no Docker/WSL; worktree isolation and process-tree cleanup tuned for Windows.

## What's new in v0.15.2 (2026-12-06)

- **Lanes and quota** — `wao lanes --quota` reads the codex lanes' remaining quota and reset times
  on request; the shipped Owner rules drop the fixed fallback order and ask for a checkable reason
  when leaving the default lane.
- **Runs and diagnosis** — terminal state only counts this run's own events; diagnosis reads this
  run's last `run.error` and judges auth failures more strictly; over-long wait hints no longer drop results.
- **Certification** — the reliability gate can run up to 4 instances at once and skips held lanes in
  full-table runs; `certified` now requires every required check to pass with matching capability evidence.
- **Runtime** — Node 22 and Node 24 (≥24.23.0) are both supported.
- **Code structure** — `runs.js`, `src/mcp/server.js` and `runManager.js` are split by responsibility
  (`src/mcp/tools/`, `src/run/`); behavior and import paths are unchanged.
- Full changelog: [`docs/changelog-2026-12-06-v0.15.2.md`](docs/changelog-2026-12-06-v0.15.2.md).

## Quick start

Follow [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md):

- §3 Prerequisites — environment checks, including the supported Node version
- §4a Install WAO itself — one-command installer or manual steps; upgrade & rollback
- §4b Install the WAO skill into your agent runtime
- §4c Configure ONE lane — the lane table, `laneOverrides` and the per-runtime auth choice table
- §4d Validate the registry and self-check the environment
- §4e Connect an MCP host — `mcp bind` and per-host registration
- §4f First read-only canary

## Documentation map (single source of truth)

| You want to… | Read this |
|---|---|
| **Start from zero** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) — the single new-user setup path |
| **Operate WAO as a Lead agent** | [`SKILL.md`](SKILL.md) (operating rules) · [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md) (generated tool table) |
| **Deploy, configure or run it by hand** | [`docs/usage.md`](docs/usage.md) — the manual, one page per task |
| **Look up a tool parameter or CLI flag** | [`docs/surface/`](docs/surface/) — generated reference (regen: `npm run gen:surface`); repo index: [`llms.txt`](llms.txt) |
| **Compare backends / certify a lane** | [`docs/surface/certification.md`](docs/surface/certification.md) (generated) · [`docs/certification-runbook.md`](docs/certification-runbook.md) · live status: `npm run cli -- registry list` |
| **See what shipped in each release** | [`docs/releases.md`](docs/releases.md) — the changelog snapshots |
| **Understand the architecture** | [`docs/02-architecture.md`](docs/02-architecture.md) (layers, interfaces, state machine) · [`docs/01-prd.md`](docs/01-prd.md) (requirements, non-goals) |
| **Track milestones** | [`docs/roadmap.md`](docs/roadmap.md) |
| **Contribute to WAO** | [`AGENTS.md`](AGENTS.md) (repository contract) · [`docs/testing.md`](docs/testing.md) · [`docs/smoke-guide.md`](docs/smoke-guide.md) |

## License

Licensed under the [Apache License 2.0](LICENSE). Copyright © 2026 DrDexter6000.
